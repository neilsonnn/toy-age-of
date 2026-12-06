"""Painting-frame analysis shared by pack.py.

- panels(): the three triptych frames (outer extents + transparent painting "hole") in view space

Standalone: python frame.py <UnityAssetsDir> <publicDir>  (patches public/a/world.json in place,
without re-running the whole pack)
"""
import json, os, sys
import numpy as np
from PIL import Image

FRAME = 'Art/Painting/FrameSeperated.png'
SLICE = 120   # frame border thickness in px of the full-res frame image (borders measure ~111-121 px)


def _bg(a):
    white = (a[:, :, 0] > 235) & (a[:, :, 1] > 235) & (a[:, :, 2] > 235)
    return white | (a[:, :, 3] < 20)


def panels(img, fq):
    a = np.asarray(img).astype(int)
    bg = _bg(a)
    clear = a[:, :, 3] < 20
    H, W = bg.shape
    colbg = bg.all(0)
    out = []
    x = 0
    while x < W:
        if colbg[x]:
            x += 1
            continue
        s = x
        while x < W and not colbg[x]:
            x += 1
        rows = np.nonzero((~bg[:, s:x]).any(1))[0]
        ys, xs = np.nonzero(clear[:, s:x])
        vx = lambda px: round(float(fq[0] + px / W * fq[2]), 4)
        vy = lambda py: round(float(fq[1] + (1 - py / H) * fq[5]), 4)
        out.append({
            'x0': vx(s), 'x1': vx(x), 'y0': vy(rows.max() + 1), 'y1': vy(rows.min()),
            'u0': round(s / W, 5), 'u1': round(x / W, 5),
            # the painting inside the frame
            'hx0': vx(s + xs.min()), 'hx1': vx(s + xs.max() + 1), 'hy0': vy(ys.max() + 1), 'hy1': vy(ys.min()),
            # frame border thickness in view units (for sizing the page-edge frame)
            'bw': round(float(SLICE / W * fq[2]), 4),
        })
    return out


if __name__ == '__main__':
    A, PUB = sys.argv[1], sys.argv[2]
    img = Image.open(os.path.join(A, FRAME)).convert('RGBA')
    wp = os.path.join(PUB, 'a', 'world.json')
    W = json.load(open(wp))
    W['panels'] = panels(img, W['frameOverlay'])
    with open(wp, 'w') as fh:
        json.dump(W, fh, separators=(',', ':'))
    print('panels', W['panels'])
