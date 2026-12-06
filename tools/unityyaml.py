"""Minimal Unity text-YAML prefab/scene resolver (nested prefabs + overrides)."""
import re, os, json, copy
import yaml
try:
    Loader = yaml.CSafeLoader
except AttributeError:
    Loader = yaml.SafeLoader

MASK = 0x7fffffffffffffff
HDR = re.compile(r'^--- !u!(\d+) &(-?\d+)( stripped)?\s*$')

class UnityProject:
    def __init__(self, root):
        self.root = root
        self.guid2path = {}
        for dp, dn, fn in os.walk(root):
            for f in fn:
                if f.endswith('.meta'):
                    p = os.path.join(dp, f)
                    with open(p, errors='ignore') as fh:
                        for line in fh:
                            m = re.match(r'guid: ([0-9a-f]{32})', line)
                            if m:
                                self.guid2path[m.group(1)] = os.path.relpath(p[:-5], root)
                                break
        self.path2guid = {v: k for k, v in self.guid2path.items()}
        self._raw = {}
        self._resolved = {}
        self.script_names = {}
        for g, p in self.guid2path.items():
            if p.endswith('.cs'):
                self.script_names[g] = os.path.basename(p)[:-3]

    def load_raw(self, rel):
        if rel in self._raw:
            return self._raw[rel]
        path = os.path.join(self.root, rel)
        objs = {}
        with open(path, errors='ignore') as fh:
            text = fh.read()
        parts = re.split(r'^(--- !u!\d+ &-?\d+(?: stripped)?)\s*$', text, flags=re.M)
        for i in range(1, len(parts), 2):
            m = HDR.match(parts[i])
            cls, fid, stripped = int(m.group(1)), int(m.group(2)), bool(m.group(3))
            body = yaml.load(parts[i + 1], Loader=Loader) or {}
            tname = next(iter(body)) if body else ''
            data = body.get(tname) or {}
            objs[fid] = {'cls': cls, 'type': tname, 'stripped': stripped, 'data': data, 'src': rel}
        self._raw[rel] = objs
        return objs

    def resolve(self, rel):
        if rel in self._resolved:
            return self._resolved[rel]
        raw = self.load_raw(rel)
        out = {}
        for fid, o in raw.items():
            if o['stripped'] or o['cls'] == 1001:
                continue
            out[fid] = copy.deepcopy(o)
        for fid, o in raw.items():
            if o['cls'] != 1001:
                continue
            inst = o['data']
            sguid = inst['m_SourcePrefab']['guid']
            srel = self.guid2path.get(sguid)
            if not srel:
                print('missing prefab', sguid)
                continue
            src = self.resolve(srel)
            mod = inst.get('m_Modification', {})
            removed = set()
            for r in mod.get('m_RemovedComponents') or []:
                removed.add(r['fileID'])
            sub = {}
            for sid, so in src.items():
                if sid in removed:
                    continue
                nid = (fid ^ sid) & MASK
                no = copy.deepcopy(so)
                remap_local(no['data'], fid)
                no['inst'] = fid
                sub[nid] = no
            # attach root transform to parent
            tp = (mod.get('m_TransformParent') or {}).get('fileID', 0)
            for nid, no in sub.items():
                if no['cls'] in (4, 224) and (no['data'].get('m_Father') or {}).get('fileID', 0) == 0:
                    no['data']['m_Father'] = {'fileID': tp}
            for m in mod.get('m_Modifications') or []:
                tgt = (fid ^ m['target']['fileID']) & MASK
                if tgt in sub:
                    set_prop(sub[tgt]['data'], m['propertyPath'], m.get('value'), m.get('objectReference'))
            out.update(sub)
        self._resolved[rel] = out
        return out


def remap_local(d, fid):
    if isinstance(d, dict):
        if 'fileID' in d and 'guid' not in d and len(d) <= 2:
            if d['fileID']:
                d['fileID'] = (fid ^ d['fileID']) & MASK
            return
        for v in d.values():
            remap_local(v, fid)
    elif isinstance(d, list):
        for v in d:
            remap_local(v, fid)


def _num(v):
    if isinstance(v, str):
        try:
            if re.fullmatch(r'-?\d+', v):
                return int(v)
            return float(v)
        except ValueError:
            return v
    return v


def set_prop(data, path, value, objref):
    toks = path.split('.')
    cur = data
    i = 0
    while i < len(toks):
        t = toks[i]
        last = i == len(toks) - 1
        if t == 'Array' and i + 1 < len(toks):
            nt = toks[i + 1]
            if not isinstance(cur, list):
                return
            if nt == 'size':
                n = int(value)
                while len(cur) < n:
                    cur.append(None)
                del cur[n:]
                return
            m = re.match(r'data\[(\d+)\]', nt)
            idx = int(m.group(1))
            while len(cur) <= idx:
                cur.append(None)
            if i + 1 == len(toks) - 1:
                if objref and (objref.get('fileID') or objref.get('guid')):
                    cur[idx] = objref
                else:
                    cur[idx] = _num(value)
                return
            if cur[idx] is None:
                cur[idx] = {}
            cur = cur[idx]
            i += 2
            continue
        if last:
            if objref and (objref.get('fileID') or objref.get('guid')):
                cur[t] = objref
            elif isinstance(cur.get(t), dict) and 'fileID' in cur.get(t):
                cur[t] = objref or {'fileID': 0}
            else:
                cur[t] = _num(value)
            return
        if t not in cur or cur[t] is None:
            cur[t] = [] if (i + 1 < len(toks) and toks[i + 1] == 'Array') else {}
        cur = cur[t]
        i += 1
