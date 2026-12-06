"""Extract the Unity project into a compact runtime description.

Usage: python extract.py <UnityAssetsDir> <outDir>

Produces <outDir>/scene.json (layout, gameplay data) and <outDir>/frames.json
(every sprite frame referenced, as texture path + pixel rect + pivot).
The packer (pack.py) turns frames.json into WebP atlases.
"""
import sys, os, json, math, re, collections
import numpy as np
import yaml

sys.path.insert(0, os.path.dirname(__file__))
from unityyaml import UnityProject

ASSETS = sys.argv[1]
OUT = sys.argv[2]
os.makedirs(OUT, exist_ok=True)
P = UnityProject(ASSETS)

# ---------------------------------------------------------------- textures
_meta_cache = {}


def tex_meta(guid):
    if guid in _meta_cache:
        return _meta_cache[guid]
    rel = P.guid2path[guid]
    with open(os.path.join(ASSETS, rel + '.meta'), errors='ignore') as fh:
        m = yaml.load(fh, Loader=yaml.CSafeLoader)['TextureImporter']
    _meta_cache[guid] = (rel, m)
    return rel, m


ALIGN = {0: (.5, .5), 1: (0, 1), 2: (.5, 1), 3: (1, 1), 4: (0, .5), 5: (1, .5), 6: (0, 0), 7: (.5, 0), 8: (1, 0)}
_img_size = {}


def img_size(rel):
    if rel not in _img_size:
        from PIL import Image
        with Image.open(os.path.join(ASSETS, rel)) as im:
            _img_size[rel] = im.size
    return _img_size[rel]


frames = []          # list of dicts
frame_index = {}     # (guid, fileID) -> idx


def sprite_frame(ref):
    """Return frame index for a sprite reference, or -1."""
    if not ref or not ref.get('guid') or not ref.get('fileID'):
        return -1
    key = (ref['guid'], ref['fileID'])
    if key in frame_index:
        return frame_index[key]
    rel, m = tex_meta(ref['guid'])
    ppu = m.get('spritePixelsToUnits', 100)
    fid = ref['fileID']
    W, H = img_size(rel)
    rect = pivot = None
    name = os.path.basename(rel)
    if m.get('spriteMode') == 2:
        sheet = (m.get('spriteSheet') or {}).get('sprites') or []
        # map internal ids; older metas use fileIDToRecycleName 21300000 + 2n
        found = None
        for s in sheet:
            if s.get('internalID') == fid:
                found = s
                break
        if found is None:
            names = {}
            for e in m.get('fileIDToRecycleName') or {}:
                pass
            ftr = m.get('fileIDToRecycleName') or {}
            if fid in ftr:
                nm = ftr[fid]
                found = next((s for s in sheet if s['name'] == nm), None)
            itn = m.get('internalIDToNameTable') or []
            for e in itn:
                if list(e['first'].values())[0] == fid:
                    found = next((s for s in sheet if s['name'] == e['second']), None)
        if found is None:
            print('WARN sprite not found', rel, fid)
            frame_index[key] = -1
            return -1
        r = found['rect']
        rect = [r['x'], r['y'], r['width'], r['height']]
        al = found.get('alignment', 0)
        pivot = [found['pivot']['x'], found['pivot']['y']] if al == 9 else list(ALIGN.get(al, (.5, .5)))
        name = found['name']
    else:
        rect = [0, 0, W, H]
        al = m.get('alignment', 0)
        sp = m.get('spritePivot') or {'x': .5, 'y': .5}
        pivot = [sp['x'], sp['y']] if al == 9 else list(ALIGN.get(al, (.5, .5)))
    # unity rect origin bottom-left -> convert to top-left image coords
    x, y, w, h = rect
    frames.append({'tex': rel, 'x': int(round(x)), 'y': int(round(H - y - h)), 'w': int(round(w)), 'h': int(round(h)),
                   'px': pivot[0], 'py': pivot[1], 'ppu': ppu, 'name': name})
    frame_index[key] = len(frames) - 1
    return len(frames) - 1


# ---------------------------------------------------------------- transforms
def quat_mat(q):
    x, y, z, w = q['x'], q['y'], q['z'], q['w']
    n = math.sqrt(x * x + y * y + z * z + w * w) or 1
    x, y, z, w = x / n, y / n, z / n, w / n
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]])


def v3(d, default=0.0):
    d = d or {}
    return np.array([float(d.get('x', default)), float(d.get('y', default)), float(d.get('z', default))])


def local_mat(t):
    M = np.eye(4)
    R = quat_mat(t.get('m_LocalRotation') or {'x': 0, 'y': 0, 'z': 0, 'w': 1})
    S = v3(t.get('m_LocalScale'), 1.0)
    M[:3, :3] = R * S[None, :]
    M[:3, 3] = v3(t.get('m_LocalPosition'))
    return M


class Scene:
    def __init__(self, rel):
        self.objs = P.resolve(rel)
        self.comps = collections.defaultdict(list)
        self.tr_of_go = {}
        for fid, o in self.objs.items():
            if o['cls'] in (4, 224):
                self.tr_of_go[o['data']['m_GameObject']['fileID']] = fid
            g = (o['data'].get('m_GameObject') or {}).get('fileID')
            if g is not None and o['cls'] != 1:
                self.comps[g].append(fid)
        self._world = {}
        self.children = collections.defaultdict(list)
        for fid, o in self.objs.items():
            if o['cls'] in (4, 224):
                self.children[o['data'].get('m_Father', {}).get('fileID', 0)].append(fid)

    def world(self, tr):
        if tr in self._world:
            return self._world[tr]
        t = self.objs[tr]['data']
        f = (t.get('m_Father') or {}).get('fileID', 0)
        M = local_mat(t)
        if f and f in self.objs:
            M = self.world(f) @ M
        self._world[tr] = M
        return M

    def go(self, tr):
        return self.objs[tr]['data']['m_GameObject']['fileID']

    def name(self, tr):
        g = self.objs.get(self.go(tr))
        return g['data'].get('m_Name', '') if g else ''

    def layer(self, tr):
        g = self.objs.get(self.go(tr))
        return g['data'].get('m_Layer', 0) if g else 0

    def active(self, tr):
        while tr:
            g = self.objs.get(self.go(tr))
            if g and not g['data'].get('m_IsActive', 1):
                return False
            tr = (self.objs[tr]['data'].get('m_Father') or {}).get('fileID', 0)
        return True

    def path(self, tr):
        out = []
        while tr:
            out.append(self.name(tr))
            tr = (self.objs[tr]['data'].get('m_Father') or {}).get('fileID', 0)
        return '/'.join(reversed(out))

    def components(self, tr):
        return [(c, self.objs[c]) for c in self.comps[self.go(tr)]]

    def script(self, tr, name):
        for c, o in self.components(tr):
            if o['cls'] == 114 and P.script_names.get(o['data']['m_Script']['guid']) == name:
                return o['data']
        return None

    def ancestors_have_script(self, tr, names):
        while tr:
            for c, o in self.components(tr):
                if o['cls'] == 114 and P.script_names.get(o['data']['m_Script']['guid']) in names:
                    return True
            tr = (self.objs[tr]['data'].get('m_Father') or {}).get('fileID', 0)
        return False


S = Scene('Scenes/World.unity')

# camera ------------------------------------------------------------------
cam = None
for fid, o in S.objs.items():
    if o['type'] == 'Camera':
        tr = S.tr_of_go[o['data']['m_GameObject']['fileID']]
        if S.name(tr) == 'Main Camera':
            cam = (tr, o['data'])
camW = S.world(cam[0])
R = camW[:3, :3] / np.linalg.norm(camW[:3, :3], axis=0)
RIGHT, UP, FWD = R[:, 0], R[:, 1], R[:, 2]
print('camera right', RIGHT, 'up', UP, 'fwd', FWD, 'ortho', cam[1].get('orthographic size'))


def to_view(p):
    return [float(np.dot(p, RIGHT)), float(np.dot(p, UP))]


camRigTr = None
aocam = None
for fid, o in S.objs.items():
    if o['cls'] == 114 and P.script_names.get(o['data']['m_Script']['guid']) == 'AOCamera':
        aocam = o['data']
        camRigTr = S.tr_of_go[o['data']['m_GameObject']['fileID']]

# sorting layers -----------------------------------------------------------
with open(os.path.join(ASSETS, '../ProjectSettings/TagManager.asset')) as fh:
    tm = fh.read()
sl_ids = [int(x) for x in re.findall(r'uniqueID: (\d+)', tm)]
SORT_LAYER = {uid: i for i, uid in enumerate(sl_ids)}

# ---------------------------------------------------------------- static sprites
static_sprites = []
anim_sprites = []
skip_scripts = {'AOPlayer', 'AOVillager', 'AOArrow', 'Corpse', 'Smoke'}
sr_count = 0
for fid, o in S.objs.items():
    if o['type'] != 'SpriteRenderer':
        continue
    d = o['data']
    tr = S.tr_of_go.get(d['m_GameObject']['fileID'])
    if tr is None or not S.active(tr) or not d.get('m_Enabled', 1):
        continue
    if S.ancestors_have_script(tr, skip_scripts):
        continue
    if S.layer(tr) == 5:  # UI
        continue
    sr_count += 1
    W = S.world(tr)
    osa = None
    for c, co in S.components(tr):
        if co['cls'] == 114 and P.script_names.get(co['data']['m_Script']['guid']) == 'OneShotAnimation':
            osa = co['data']
    fr = sprite_frame(d.get('m_Sprite'))
    seq = []
    if osa and osa.get('sprites'):
        seq = [sprite_frame(s) for s in osa['sprites']]
        seq = [s for s in seq if s >= 0]
        if fr < 0 and seq:
            fr = seq[0]
    if fr < 0:
        continue
    col = d.get('m_Color') or {}
    entry = {
        'f': fr,
        # world matrix 3x4 (columns: x axis, y axis, z axis, position)
        'm': [round(float(v), 5) for v in W[:3, :4].T.flatten()],
        'fx': int(d.get('m_FlipX', 0)), 'fy': int(d.get('m_FlipY', 0)),
        'c': [round(float(col.get(k, 1)), 4) for k in 'rgba'],
        'so': int(d.get('m_SortingOrder', 0)),
        'sl': SORT_LAYER.get(int(d.get('m_SortingLayerID', 0)), 1),
        'sp': int(d.get('m_SpriteSortPoint', 0)),
        'dm': int(d.get('m_DrawMode', 0)),
        'sz': [float((d.get('m_Size') or {}).get('x', 1)), float((d.get('m_Size') or {}).get('y', 1))],
        'mask': int(d.get('m_MaskInteraction', 0)),
        'path': S.path(tr),
        'layer': S.layer(tr),
    }
    if seq:
        entry['seq'] = seq
        entry['fps'] = osa.get('frameRate', 24)
    static_sprites.append(entry)
print('static sprites', len(static_sprites), 'of', sr_count)

# ---------------------------------------------------------------- colliders
colliders = []
for fid, o in S.objs.items():
    t = o['type']
    if t not in ('BoxCollider', 'CapsuleCollider', 'SphereCollider'):
        continue
    d = o['data']
    tr = S.tr_of_go.get(d['m_GameObject']['fileID'])
    if tr is None or not S.active(tr) or not d.get('m_Enabled', 1):
        continue
    if S.ancestors_have_script(tr, skip_scripts):
        continue
    W = S.world(tr)
    c = {'t': t[0], 'trig': int(d.get('m_IsTrigger', 0)), 'layer': S.layer(tr), 'path': S.path(tr),
         'm': [round(float(v), 5) for v in W[:3, :4].T.flatten()],
         'center': v3(d.get('m_Center')).tolist()}
    if t == 'BoxCollider':
        c['size'] = v3(d.get('m_Size'), 1).tolist()
    elif t == 'SphereCollider':
        c['r'] = float(d.get('m_Radius', .5))
    else:
        c['r'] = float(d.get('m_Radius', .5))
        c['h'] = float(d.get('m_Height', 1))
        c['dir'] = int(d.get('m_Direction', 1))
    colliders.append(c)
print('colliders', len(colliders), collections.Counter((c['t'], c['layer'], c['trig']) for c in colliders))

# ---------------------------------------------------------------- herds / villagers
herds = []
herd_trs = []
for fid, o in S.objs.items():
    if o['cls'] == 114 and P.script_names.get(o['data']['m_Script']['guid']) == 'AOHerd':
        tr = S.tr_of_go[o['data']['m_GameObject']['fileID']]
        if not S.active(tr):
            continue
        herd_trs.append((tr, o['data']))
# keep hierarchy order (GetComponentsInChildren order = transform child order)
def child_order(tr):
    order = []
    while tr:
        t = S.objs[tr]['data']
        order.append(t.get('m_RootOrder', 0))
        tr = (t.get('m_Father') or {}).get('fileID', 0)
    return list(reversed(order))
herd_trs.sort(key=lambda x: child_order(x[0]))
for tr, d in herd_trs:
    W = S.world(tr)
    animals = []
    stack = list(S.children[tr])
    for ctr in sorted(S.children[tr], key=lambda t: S.objs[t]['data'].get('m_RootOrder', 0)):
        pd = S.script(ctr, 'AOPlayer')
        if pd is None or not S.active(ctr):
            continue
        pw = S.world(ctr)[:3, 3]
        animals.append({'a': int(pd.get('animal', 0)), 'x': round(float(pw[0]), 4), 'z': round(float(pw[2]), 4)})
    herds.append({'name': S.name(tr), 'type': int(d.get('herdType', 0)), 'moveSpeed': float(d.get('moveSpeed', .1)),
                  'distance': float(d.get('distance', 10)), 'radius': float(d.get('radius', 2)),
                  'x': round(float(W[0, 3]), 4), 'z': round(float(W[2, 3]), 4), 'animals': animals})
print('herds', len(herds), 'animals', sum(len(h['animals']) for h in herds))

villagers = []
for fid, o in S.objs.items():
    if o['cls'] == 114 and P.script_names.get(o['data']['m_Script']['guid']) == 'AOVillager':
        tr = S.tr_of_go[o['data']['m_GameObject']['fileID']]
        if not S.active(tr):
            continue
        p = S.world(tr)[:3, 3]
        villagers.append({'x': round(float(p[0]), 4), 'z': round(float(p[2]), 4)})
print('villagers', len(villagers))

# ---------------------------------------------------------------- terrains
terrains = []
for fid, o in S.objs.items():
    if o['type'] != 'Terrain':
        continue
    tr = S.tr_of_go[o['data']['m_GameObject']['fileID']]
    if not S.active(tr):
        continue
    p = S.world(tr)[:3, 3]
    terrains.append({'name': S.name(tr), 'data': P.guid2path[o['data']['m_TerrainData']['guid']], 'pos': p.tolist()})
print('terrains', terrains)

# ---------------------------------------------------------------- sprite assets
def load_asset(guid):
    rel = P.guid2path[guid]
    objs = P.resolve(rel)
    for o in objs.values():
        if o['cls'] == 114:
            return rel, o['data']
    return rel, None


def sprite_asset(guid):
    rel, d = load_asset(guid)
    out = {k: d.get(k) for k in ('animal', 'villagerState', 'moveSpeed', 'moveLength', 'turnChance', 'moveChance', 'idle',
                                 'isBird', 'bigBody', 'frameRate', 'fieldOfView', 'audioScale') if k in d}
    out['shadowOffset'] = v3(d.get('shadowOffset')).tolist()
    out['name'] = os.path.basename(rel)[:-6]
    for k in ('sprites', 'death', 'decay'):
        out[k] = [sprite_frame(s) for s in (d.get(k) or [])]
    for k in ('deathSound', 'respawnSound'):
        ref = d.get(k) or {}
        out[k] = P.guid2path.get(ref.get('guid', ''), None)
    return out


_, ap = load_asset(P.path2guid['Prefabs/AnimalPrefabs.asset'])
animals = [sprite_asset(r['guid']) for r in ap['animalPrefabs']]
_, vp = load_asset(P.path2guid['Prefabs/VillagerPrefabs.asset'])
villager_states = [sprite_asset(r['guid']) for r in vp['villagerPrefabs']]
for a in animals:
    print(' animal', a['name'], 'spr', len(a['sprites']), 'death', len(a['death']), 'decay', len(a['decay']),
          'speed', a.get('moveSpeed'), 'fov', a.get('fieldOfView'), 'bird', a.get('isBird'), a['deathSound'], a['respawnSound'])

# prefab-level data ---------------------------------------------------------
def prefab_mb(rel, script):
    for o in P.resolve(rel).values():
        if o['cls'] == 114 and P.script_names.get(o['data']['m_Script']['guid']) == script:
            return o['data']


arrow = prefab_mb('Resources/Game/Arrow.prefab', 'AOArrow')
arrow_data = {k: arrow[k] for k in ('frameSkip', 'arrowSpeed', 'spriteHeight', 'distanceHeightIncrease', 'spriteTotal',
                                    'spriteLength', 'shadowTotal')}
arrow_data['sprites'] = [sprite_frame(s) for s in arrow['sprites']]
arrow_data['shadows'] = [sprite_frame(s) for s in arrow['shadows']]
smoke = prefab_mb('Art/AoE/Textures/FX/Smoke.prefab', 'Smoke')
smoke_data = {'sprites': [sprite_frame(s) for s in smoke['sprites']], 'frameRate': smoke['frameRate']}
corpse = prefab_mb('Resources/Game/Corpse.prefab', 'Corpse')
villager_mb = prefab_mb('Resources/Game/Villager.prefab', 'AOVillager')
player_mb = prefab_mb('Resources/Player/Player.prefab', 'AOPlayer')
herd_defaults = None


def clip(ref):
    return P.guid2path.get((ref or {}).get('guid', ''), None)


network_mb = prefab_mb('Prefabs/Network.prefab', 'AONetwork')
ui_mb = prefab_mb('Prefabs/Network.prefab', 'AOUI')
audio = {
    'spawn': clip(player_mb.get('spawnSFX')),
    'villagerArrow': [clip(c) for c in villager_mb.get('arrowSounds') or []],
    'uiArrow': [clip(c) for c in (ui_mb or {}).get('arrowSounds') or []],
    'birds': [clip(c) for c in (network_mb or {}).get('birdSounds') or []],
}
# audio sources inside the Network prefab (OST, UI click)
srcs = []
for o in P.resolve('Prefabs/Network.prefab').values():
    if o['type'] == 'AudioSource':
        srcs.append({'clip': clip(o['data'].get('m_audioClip')), 'vol': o['data'].get('m_Volume'),
                     'loop': o['data'].get('Loop'), 'playOnAwake': o['data'].get('m_PlayOnAwake')})
audio['sources'] = srcs
print('audio', json.dumps(audio, indent=1))

scene = {
    'camera': {'right': RIGHT.tolist(), 'up': UP.tolist(), 'fwd': FWD.tolist(),
               'ortho': cam[1].get('orthographic size'),
               'rig': S.world(camRigTr)[:3, 3].tolist(),
               'moveSpeed': aocam.get('moveSpeed'), 'fov': aocam.get('fov'), 'fovMultiple': aocam.get('fovMultiple'),
               'fovMoveSpeed': aocam.get('fovMoveSpeed'),
               'bg': cam[1].get('m_BackGroundColor')},
    'sprites': static_sprites,
    'colliders': colliders,
    'herds': herds,
    'villagers': villagers,
    'terrains': terrains,
    'animals': animals,
    'villagerStates': villager_states,
    'arrow': arrow_data,
    'smoke': smoke_data,
    'corpse': {'frameRate': corpse['frameRate']},
    'villager': {k: villager_mb[k] for k in ('arrowRange', 'arrowMinRange', 'arrowAnticipation', 'moveSpeed')},
    'player': {k: player_mb.get(k) for k in ('moveSpeed', 'minSound', 'maxSound')},
    'audio': audio,
    'sortLayers': sl_ids,
}
json.dump(scene, open(os.path.join(OUT, 'scene.json'), 'w'))
json.dump(frames, open(os.path.join(OUT, 'frames.json'), 'w'))
print('frames', len(frames), 'textures', len(set(f['tex'] for f in frames)))
