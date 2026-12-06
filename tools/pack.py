"""Pack extracted Unity data into web-ready assets.

Usage: python pack.py <UnityAssetsDir> <extractOutDir> <publicDir>

Writes into <publicDir>/a/:
  world.json      runtime data (frames, static sprites, herds, colliders, ...)
  s<N>.webp       1024x1024 sprite atlas pages, ordered by load priority
  frame.webp      painting frame overlay
  t<N>.webp       terrain layer textures, c<N>.png terrain splat control maps
  *.mp3 / ost.m4a audio
"""
import sys, os, json, math, hashlib, subprocess, collections
import numpy as np
from PIL import Image
import UnityPy

A, EXT, PUB = sys.argv[1], sys.argv[2], sys.argv[3]
OUT = os.path.join(PUB, 'a')
os.makedirs(OUT, exist_ok=True)
scene = json.load(open(os.path.join(EXT, 'scene.json')))
frames = json.load(open(os.path.join(EXT, 'frames.json')))
RIGHT = np.array(scene['camera']['right'])
UP = np.array(scene['camera']['up'])
PAGE = 1024
PAD = 3

_imgs = {}


def img(rel):
    if rel not in _imgs:
        _imgs[rel] = np.asarray(Image.open(os.path.join(A, rel)).convert('RGBA'))
    return _imgs[rel]


SPECIAL = {'Art/Painting/FrameSeperated.png', 'Art/UI/SquareBorder.png'}

# ------------------------------------------------------------- priorities
START = np.array([5.0, -5.5])
prio = {}


def want(fs, p):
    for f in fs:
        if f is None or f < 0:
            continue
        prio[f] = min(prio.get(f, 1e9), p)


for s in scene['sprites']:
    want([s['f']] + s.get('seq', []), 0)
want(scene['smoke']['sprites'], 0)
want(scene['arrow']['sprites'] + scene['arrow']['shadows'], 1)
for v in scene['villagerStates']:
    want(v['sprites'], 1)
herd_dist = collections.defaultdict(lambda: 1e9)
for h in scene['herds']:
    d = float(np.linalg.norm(np.array([h['x'], h['z']]) - START))
    herd_dist[h['type']] = min(herd_dist[h['type']], d)
for i, a in enumerate(scene['animals']):
    base = 0.5 if a['name'] == 'Deer' else 2 + herd_dist[i] / 100.0
    want(a['sprites'], base)
    want(a['death'], 10 + herd_dist[i] / 100.0)
    want(a['decay'], 10 + herd_dist[i] / 100.0)

# ------------------------------------------------------------- trim + dedupe
crops = {}  # frame -> (array, tx, ty)
hash_to = {}
alias = {}
for f, F in enumerate(frames):
    if F['tex'] in SPECIAL or f not in prio:
        continue
    im = img(F['tex'])[F['y']:F['y'] + F['h'], F['x']:F['x'] + F['w']]
    al = im[:, :, 3]
    ys, xs = np.nonzero(al > 0)
    if len(xs) == 0:
        crops[f] = (np.zeros((1, 1, 4), np.uint8), 0, 0)
    else:
        x0, x1, y0, y1 = xs.min(), xs.max() + 1, ys.min(), ys.max() + 1
        crops[f] = (im[y0:y1, x0:x1].copy(), int(x0), int(y0))
    h = hashlib.md5(crops[f][0].tobytes() + bytes(str(crops[f][0].shape), 'ascii')).hexdigest()
    if h in hash_to:
        alias[f] = hash_to[h]
    else:
        hash_to[h] = f

# ------------------------------------------------------------- maxrects packer
class MaxRects:
    def __init__(self, w, h):
        self.w, self.h = w, h
        self.free = [(0, 0, w, h)]

    def insert(self, w, h):
        best = None
        for (fx, fy, fw, fh) in self.free:
            if w <= fw and h <= fh:
                score = (min(fw - w, fh - h), max(fw - w, fh - h))
                if best is None or score < best[0]:
                    best = (score, fx, fy)
        if best is None:
            return None
        _, x, y = best
        self._split(x, y, w, h)
        return x, y

    def _split(self, x, y, w, h):
        nf = []
        for (fx, fy, fw, fh) in self.free:
            if x >= fx + fw or x + w <= fx or y >= fy + fh or y + h <= fy:
                nf.append((fx, fy, fw, fh))
                continue
            if x > fx:
                nf.append((fx, fy, x - fx, fh))
            if x + w < fx + fw:
                nf.append((x + w, fy, fx + fw - x - w, fh))
            if y > fy:
                nf.append((fx, fy, fw, y - fy))
            if y + h < fy + fh:
                nf.append((fx, y + h, fw, fy + fh - y - h))
        # prune contained
        nf.sort(key=lambda r: -r[2] * r[3])
        out = []
        for r in nf:
            if not any(r[0] >= o[0] and r[1] >= o[1] and r[0] + r[2] <= o[0] + o[2] and r[1] + r[3] <= o[1] + o[3] for o in out):
                out.append(r)
        self.free = out


uniq = [f for f in crops if f not in alias]
# pack in priority bands; within a band, big first
bands = collections.defaultdict(list)
for f in uniq:
    p = prio[f]
    band = 0 if p < 1.5 else (1 if p < 10 else 2)
    bands[band].append(f)
pages = []
place = {}
for band in sorted(bands):
    items = sorted(bands[band], key=lambda f: (round(prio[f], 2), -crops[f][0].shape[0] * crops[f][0].shape[1]))
    # group by priority value so each animal tends to share pages
    for f in items:
        arr = crops[f][0]
        w, h = arr.shape[1] + PAD * 2, arr.shape[0] + PAD * 2
        pos = None
        # only try the last two pages of the current band to keep load order meaningful
        for pi in range(max(0, len(pages) - 2), len(pages)):
            if pages[pi]['band'] != band:
                continue
            r = pages[pi]['mr'].insert(w, h)
            if r:
                pos = (pi, r)
                break
        if pos is None:
            pages.append({'mr': MaxRects(PAGE, PAGE), 'band': band, 'img': np.zeros((PAGE, PAGE, 4), np.uint8)})
            r = pages[-1]['mr'].insert(w, h)
            pos = (len(pages) - 1, r)
        pi, (x, y) = pos
        pages[pi]['img'][y + PAD:y + PAD + arr.shape[0], x + PAD:x + PAD + arr.shape[1]] = arr
        place[f] = (pi, x + PAD, y + PAD, arr.shape[1], arr.shape[0])

total = 0
for pi, p in enumerate(pages):
    im = Image.fromarray(p['img'], 'RGBA')
    path = os.path.join(OUT, f's{pi}.webp')
    im.save(path, 'WEBP', lossless=True, quality=100, method=6)
    sz = os.path.getsize(path)
    total += sz
    print('page', pi, 'band', p['band'], sz // 1024, 'KB')
print('sprite pages total', total // 1024, 'KB')

# ------------------------------------------------------------- frame table
# runtime frame: [page, u0, v0, w, h (px in page), x0, y0, x1, y1 (local units, y up)]
out_frames = []
fmap = {}
for f, F in enumerate(frames):
    src = alias.get(f, f)
    if src not in place:
        continue
    pi, px, py, w, h = place[src]
    _, tx, ty = crops[f]
    ppu = F['ppu']
    W, H = F['w'], F['h']
    x0 = (tx - F['px'] * W) / ppu
    x1 = (tx + w - F['px'] * W) / ppu
    y1 = ((H - ty) - F['py'] * H) / ppu
    y0 = ((H - ty - h) - F['py'] * H) / ppu
    fmap[f] = len(out_frames)
    out_frames.append([pi, px, py, w, h, round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)])


def FR(f):
    return fmap.get(f, -1) if f is not None and f >= 0 else -1


# ------------------------------------------------------------- static sprites
def view(p):
    return np.array([np.dot(p, RIGHT), np.dot(p, UP)])


statics = []
borders = []
frame_overlay = None
for s in scene['sprites']:
    M = np.array(s['m']).reshape(4, 3).T  # 3x4
    F = frames[s['f']]
    col = s['c']
    if F['tex'] == 'Art/UI/SquareBorder.png' or F['tex'] == 'Art/Painting/FrameSeperated.png':
        W, H, ppu = F['w'], F['h'], F['ppu']
        x0, x1 = -F['px'] * W / ppu, (1 - F['px']) * W / ppu
        y0, y1 = -F['py'] * H / ppu, (1 - F['py']) * H / ppu
        if s['fx']:
            x0, x1 = -x1, -x0
        corners = [M[:, :3] @ np.array([x, y, 0]) + M[:, 3] for x, y in ((x0, y0), (x1, y0), (x0, y1))]
        o, ex, ey = view(corners[0]), view(corners[1]) - view(corners[0]), view(corners[2]) - view(corners[0])
        quad = [round(float(v), 4) for v in (*o, *ex, *ey)]
        if F['tex'].endswith('SquareBorder.png'):
            borders.append(quad)
        else:
            frame_overlay = quad
        continue
    fi = FR(s['f'])
    if fi < 0:
        continue
    pi, px, py, w, h, x0, y0, x1, y1 = out_frames[fi]
    # quad uses the full sprite rect so animated sequences line up; flip around pivot
    def quad_for(fr):
        _, _, _, _, _, a0, b0, a1, b1 = out_frames[fr]
        if s['fx']:
            a0, a1 = -a1, -a0
        if s['fy']:
            b0, b1 = -b1, -b0
        c0 = M[:, :3] @ np.array([a0, b0, 0]) + M[:, 3]
        cx = M[:, :3] @ np.array([a1, b0, 0]) + M[:, 3]
        cy = M[:, :3] @ np.array([a0, b1, 0]) + M[:, 3]
        return c0, cx, cy
    c0, cx, cy = quad_for(fi)
    o = view(c0)
    ex = view(cx) - o
    ey = view(cy) - o
    if s['sp'] == 1:
        z = float(M[2, 3])
    else:
        allc = [c0, cx, cy, cx + (cy - c0)]
        zs = [c[2] for c in allc]
        z = float((min(zs) + max(zs)) / 2)
    ent = {'f': fi, 'q': [round(float(v), 4) for v in (*o, *ex, *ey)], 'z': round(z, 4), 'o': s['so'], 'l': s['sl']}
    if s['fx']:
        ent['fx'] = 1
    if s['fy']:
        ent['fy'] = 1
    if col != [1, 1, 1, 1]:
        ent['c'] = col
    if s.get('seq'):
        ent['seq'] = [FR(q) for q in s['seq']]
        ent['fps'] = s['fps']
        # anchor for re-deriving quads of other frames: pivot (local origin) in view space + axes per unit
        ent['ax'] = [round(float(v), 4) for v in (*view(M[:, 3]), *(view(M[:, 0] + M[:, 3]) - view(M[:, 3])),
                                                    *(view(M[:, 1] + M[:, 3]) - view(M[:, 3])))]
    statics.append(ent)
statics.sort(key=lambda e: (e['l'], e['o'], -e['z']))
print('statics', len(statics), 'borders', len(borders))

# frame overlay texture (downscaled)
fr_img = Image.open(os.path.join(A, 'Art/Painting/FrameSeperated.png')).convert('RGBA')
# the three panel frames: column ranges that aren't pure white/transparent gutter, in view space
_fa = np.asarray(fr_img).astype(int)
_bg = ((_fa[:, :, 0] > 235) & (_fa[:, :, 1] > 235) & (_fa[:, :, 2] > 235)) | (_fa[:, :, 3] < 20)
_colbg = _bg.all(0)
_FH, _FW = _bg.shape
panels = []
_x = 0
while _x < _FW:
    if not _colbg[_x]:
        _s = _x
        while _x < _FW and not _colbg[_x]:
            _x += 1
        _rows = np.nonzero((~_bg[:, _s:_x]).any(1))[0]
        fq = frame_overlay
        panels.append({
            'x0': round(fq[0] + _s / _FW * fq[2], 4), 'x1': round(fq[0] + _x / _FW * fq[2], 4),
            'y0': round(fq[1] + (1 - (_rows.max() + 1) / _FH) * fq[5], 4), 'y1': round(fq[1] + (1 - _rows.min() / _FH) * fq[5], 4),
            'u0': round(_s / _FW, 5), 'u1': round(_x / _FW, 5),
        })
    _x += 1
print('panels', panels)
fr_img = fr_img.resize((2048, 1024), Image.LANCZOS)
fr_img.save(os.path.join(OUT, 'frame.webp'), 'WEBP', quality=82, alpha_quality=90, method=6)
print('frame.webp', os.path.getsize(os.path.join(OUT, 'frame.webp')) // 1024, 'KB')

# ------------------------------------------------------------- colliders (2D, XZ plane)
cols = []
for c in scene['colliders']:
    if c['trig']:
        continue
    M = np.array(c['m']).reshape(4, 3).T
    ctr = M[:, :3] @ np.array(c['center']) + M[:, 3]
    scales = np.linalg.norm(M[:, :3], axis=0)
    mask = 1 << c['layer']
    if c['t'] == 'S':
        r = c['r'] * scales.max()
        if ctr[1] - r > 0.5 or ctr[1] + r < -0.5:
            continue
        cols.append({'k': 'c', 'x': ctr[0], 'z': ctr[2], 'r': r, 'm': mask})
    elif c['t'] == 'C':
        d = c['dir']
        axis = M[:, d] / scales[d]
        other = [i for i in range(3) if i != d]
        r = c['r'] * max(scales[other[0]], scales[other[1]])
        half = max(0.0, c['h'] * scales[d] / 2 - r)
        a = ctr - axis * half
        b = ctr + axis * half
        if min(a[1], b[1]) - r > 0.5 or max(a[1], b[1]) + r < -0.5:
            continue
        if abs(axis[1]) > 0.9:
            cols.append({'k': 'c', 'x': ctr[0], 'z': ctr[2], 'r': r, 'm': mask})
        else:
            cols.append({'k': 's', 'ax': a[0], 'az': a[2], 'bx': b[0], 'bz': b[2], 'r': r, 'm': mask})
    else:
        hx = M[:, 0] * c['size'][0] / 2
        hy = M[:, 1] * c['size'][1] / 2
        hz = M[:, 2] * c['size'][2] / 2
        ylo = ctr[1] - abs(hx[1]) - abs(hy[1]) - abs(hz[1])
        yhi = ctr[1] + abs(hx[1]) + abs(hy[1]) + abs(hz[1])
        if ylo > 0.5 or yhi < -0.5:
            continue
        # choose the two axes with the largest horizontal extent
        axes = sorted([hx, hy, hz], key=lambda v: -(v[0] ** 2 + v[2] ** 2))[:2]
        cols.append({'k': 'b', 'x': ctr[0], 'z': ctr[2], 'ux': axes[0][0], 'uz': axes[0][2], 'vx': axes[1][0], 'vz': axes[1][2], 'm': mask})
for c in cols:
    for k, v in list(c.items()):
        if isinstance(v, float) or isinstance(v, np.floating):
            c[k] = round(float(v), 4)
print('colliders', len(cols), collections.Counter((c['k'], c['m']) for c in cols))

# ------------------------------------------------------------- terrains
def swap_guid(g):
    return ''.join(g[i + 1] + g[i] for i in range(0, 32, 2))


guid2path = {}
for dp, dn, fn in os.walk(A):
    for f in fn:
        if f.endswith('.meta'):
            with open(os.path.join(dp, f), errors='ignore') as fh:
                for line in fh:
                    if line.startswith('guid: '):
                        guid2path[line[6:38]] = os.path.relpath(os.path.join(dp, f[:-5]), A)
                        break


def read_yaml_field(path, field):
    with open(os.path.join(A, path)) as fh:
        for line in fh:
            if line.strip().startswith(field + ':'):
                return line.split(':', 1)[1].strip()


layer_table = []   # global layers
layer_idx = {}
terr_out = []
ctrl_slices = []
for t in scene['terrains']:
    env = UnityPy.load(os.path.join(A, t['data']))
    sf = list(env.files.values())[0]
    exts = [e for e in sf.externals]
    td = None
    texs = {}
    for obj in env.objects:
        if obj.type.name == 'TerrainData':
            td = obj.read_typetree()
        elif obj.type.name == 'Texture2D':
            tx = obj.read()
            texs[obj.path_id] = tx
    sd = td['m_SplatDatabase']
    layers = []
    for lref in sd['m_TerrainLayers']:
        g = exts[lref['m_FileID'] - 1].guid
        g = g.hex() if hasattr(g, 'hex') else str(g)
        lpath = guid2path.get(swap_guid(g)) or guid2path.get(g)
        if lpath not in layer_idx:
            diff = read_yaml_field(lpath, 'm_DiffuseTexture')
            dguid = diff.split('guid: ')[1].split(',')[0]
            tile = read_yaml_field(lpath, 'm_TileSize')
            tsx = float(tile.split('x: ')[1].split(',')[0])
            tsy = float(tile.split('y: ')[1].split('}')[0])
            layer_idx[lpath] = len(layer_table)
            layer_table.append({'path': lpath, 'tex': guid2path[dguid], 'tile': [tsx, tsy]})
        layers.append(layer_idx[lpath])
    alphas = [texs[a['m_PathID']] for a in sd['m_AlphaTextures']]
    chans = np.concatenate([np.asarray(a.image.convert('RGBA')) for a in alphas], axis=2)[:, :, :len(layers)]
    base = len(ctrl_slices)
    nsl = (len(layers) + 2) // 3
    for k in range(nsl):
        sl = np.zeros(chans.shape[:2] + (3,), np.uint8)
        part = chans[:, :, k * 3:k * 3 + 3]
        sl[:, :, :part.shape[2]] = part
        ctrl_slices.append(sl)
    hm = td['m_Heightmap']
    size = [(hm['m_Resolution'] - 1) * hm['m_Scale']['x'], (hm['m_Resolution'] - 1) * hm['m_Scale']['z']]
    # view-space quad of the terrain rectangle at its height
    p0 = np.array(t['pos'])
    o = view(p0)
    ex = view(p0 + np.array([size[0], 0, 0])) - o
    ey = view(p0 + np.array([0, 0, size[1]])) - o
    lay = layers + [-1] * (12 - len(layers))
    terr_out.append({'name': t['name'], 'pos': [p0[0], p0[1], p0[2]], 'size': size, 'q': [float(v) for v in (*o, *ex, *ey)],
                     'ctrl': base, 'nctrl': nsl, 'layers': lay, 'y': p0[1]})
    print('terrain', t['name'], size, layers)
# draw order: lower terrains first (further from camera)
terr_out.sort(key=lambda t: t['y'])
# control slices -> one tall PNG (each 256x256)
cs = ctrl_slices[0].shape[0]
assert all(c.shape[0] == cs for c in ctrl_slices)
Image.fromarray(np.concatenate(ctrl_slices, axis=0), 'RGB').save(os.path.join(OUT, 'ctrl.webp'), 'WEBP', lossless=True, quality=100, method=6, exact=True)
print('ctrl.webp', os.path.getsize(os.path.join(OUT, 'ctrl.webp')) // 1024, 'KB')
# usage weight per layer -> only ship used layers
usage = np.zeros(len(layer_table))
for t in terr_out:
    for ci in range(t['nctrl']):
        sl = ctrl_slices[t['ctrl'] + ci].reshape(-1, 3).astype(np.float64).sum(0)
        for ch in range(3):
            k = ci * 3 + ch
            li = t['layers'][k] if k < 12 else -1
            if li >= 0:
                usage[li] += sl[ch]
for li, L in enumerate(layer_table):
    im = Image.open(os.path.join(A, L['tex'])).convert('RGB')
    if im.size != (512, 512):
        im = im.resize((512, 512), Image.LANCZOS)
    L['mean'] = [round(float(v) / 255, 4) for v in np.asarray(im).reshape(-1, 3).mean(0)]
    L['used'] = bool(usage[li] > 0)
    if L['used']:
        im.save(os.path.join(OUT, f't{li}.webp'), 'WEBP', quality=90, method=6)
        im.resize((256, 256), Image.NEAREST).save(os.path.join(OUT, f't{li}s.webp'), 'WEBP', quality=70, method=6)
        L['file'] = f't{li}.webp'
        L['small'] = f't{li}s.webp'
        print('layer', li, L['path'], 'usage', int(usage[li]), os.path.getsize(os.path.join(OUT, f't{li}.webp')) // 1024, 'KB',
              os.path.getsize(os.path.join(OUT, f't{li}s.webp')) // 1024, 'KB')
    del L['path']
    del L['tex']

# ------------------------------------------------------------- audio
audio_map = {}


def conv_sfx(rel):
    if not rel:
        return None
    if rel in audio_map:
        return audio_map[rel]
    name = os.path.splitext(os.path.basename(rel))[0].replace(' ', '_') + '.mp3'
    dst = os.path.join(OUT, name)
    if not os.path.exists(dst):
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', os.path.join(A, rel), '-ac', '1', '-ar', '44100',
                        '-b:a', '64k', dst], check=True)
    audio_map[rel] = name
    return name


ost_rel = next(s['clip'] for s in scene['audio']['sources'] if s['clip'] and 'OST' in s['clip'])
ost_dst = os.path.join(OUT, 'ost.m4a')
if not os.path.exists(ost_dst):
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', os.path.join(A, ost_rel), '-vn', '-c:a', 'aac_at', '-b:a', '96k',
                    '-movflags', '+faststart', ost_dst], check=True)
print('ost', os.path.getsize(ost_dst) // 1024, 'KB')

animals = []
for a in scene['animals']:
    animals.append({
        'name': a['name'], 'speed': a.get('moveSpeed', 1), 'moveLength': a.get('moveLength', 1),
        'turnChance': a.get('turnChance', 50), 'moveChance': a.get('moveChance', 0), 'idle': a.get('idle', 0),
        'bird': int(a.get('isBird', 0)), 'big': int(a.get('bigBody', 0)), 'shadowOffset': a['shadowOffset'],
        'fps': a.get('frameRate', 24), 'fov': a.get('fieldOfView', 2), 'audioScale': a.get('audioScale', 1),
        'sprites': [FR(f) for f in a['sprites']], 'death': [FR(f) for f in a['death']], 'decay': [FR(f) for f in a['decay']],
        'deathSound': conv_sfx(a['deathSound']), 'respawnSound': conv_sfx(a['respawnSound']),
    })
vstates = [{'name': v['name'], 'sprites': [FR(f) for f in v['sprites']], 'fps': v.get('frameRate', 24),
            'shadowOffset': v['shadowOffset'], 'bird': int(v.get('isBird', 0))} for v in scene['villagerStates']]
chat_clip = next((s['clip'] for s in scene['audio']['sources'] if s['clip'] and 'chat' in s['clip']), None)
audio = {
    'spawn': conv_sfx(scene['audio']['spawn']),
    'arrows': [conv_sfx(c) for c in scene['audio']['villagerArrow']],
    'birds': [conv_sfx(c) for c in scene['audio']['birds']],
    'chat': conv_sfx(chat_clip),
    'ost': 'ost.m4a',
}

world = {
    'v': 1,
    'camera': scene['camera'],
    'pages': len(pages),
    'pageBand': [p['band'] for p in pages],
    'frames': out_frames,
    'statics': statics,
    'borders': borders,
    'frameOverlay': frame_overlay,
    'panels': panels,
    'colliders': cols,
    'herds': scene['herds'],
    'villagers': scene['villagers'],
    'terrains': terr_out,
    'ctrlSize': cs,
    'ctrlSlices': len(ctrl_slices),
    'layers': layer_table,
    'animals': animals,
    'villagerStates': vstates,
    'arrow': {**{k: v for k, v in scene['arrow'].items() if k not in ('sprites', 'shadows')},
              'sprites': [FR(f) for f in scene['arrow']['sprites']], 'shadows': [FR(f) for f in scene['arrow']['shadows']]},
    'smoke': {'sprites': [FR(f) for f in scene['smoke']['sprites']], 'fps': scene['smoke']['frameRate']},
    'corpse': scene['corpse'],
    'villager': scene['villager'],
    'player': scene['player'],
    'audio': audio,
}
with open(os.path.join(OUT, 'world.json'), 'w') as fh:
    json.dump(world, fh, separators=(',', ':'))
print('world.json', os.path.getsize(os.path.join(OUT, 'world.json')) // 1024, 'KB')
