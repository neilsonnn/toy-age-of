"""Painting-frame analysis shared by pack.py.

- panels(): the three triptych frames (outer extents + transparent painting "hole") in view space
- nine_slice(): a compact 9-slice texture (corners + edge strips) cut from one panel's frame, for a
  CSS border-image that hugs the page edges at any screen size

Standalone: python frame.py <UnityAssetsDir> <publicDir>  (patches public/a/world.json in place and
writes public/ui/frame9.webp, without re-running the whole pack)
"""
import json, os, sys
import numpy as np
from PIL import Image

FRAME = 'Art/Painting/FrameSeperated.png'
SLICE = 120   # px of the full-res frame image taken as border (frame borders measure ~111-121 px)
MID = 64      # px of edge kept between corners (stretched by CSS)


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


def nine_slice(img, panel=0):
    a = np.asarray(img)
    bg = _bg(a.astype(int))
    colbg = bg.all(0)
    segs, x = [], 0
    while x < len(colbg):
        if colbg[x]:
            x += 1
            continue
        s = x
        while x < len(colbg) and not colbg[x]:
            x += 1
        segs.append((s, x))
    s, e = segs[panel]
    rows = np.nonzero((~bg[:, s:e]).any(1))[0]
    r0, r1 = rows.min(), rows.max() + 1
    f = a[r0:r1, s:e].copy()
    f[bg[r0:r1, s:e]] = 0  # photo's white surround → transparent (the game shows through at the corners)
    h, w = f.shape[:2]
    S, M = SLICE, MID
    out = np.zeros((S * 2 + M, S * 2 + M, 4), np.uint8)
    out[:S, :S] = f[:S, :S]
    out[:S, -S:] = f[:S, -S:]
    out[-S:, :S] = f[-S:, :S]
    out[-S:, -S:] = f[-S:, -S:]
    my, mx = h // 2 - M // 2, w // 2 - M // 2
    out[:S, S:S + M] = f[:S, mx:mx + M]          # top edge
    out[-S:, S:S + M] = f[-S:, mx:mx + M]        # bottom edge
    out[S:S + M, :S] = f[my:my + M, :S]          # left edge
    out[S:S + M, -S:] = f[my:my + M, -S:]        # right edge
    return Image.fromarray(out, 'RGBA')


def write_nine_slice(img, pub):
    os.makedirs(os.path.join(pub, 'ui'), exist_ok=True)
    path = os.path.join(pub, 'ui', 'frame9.webp')
    nine_slice(img).save(path, 'WEBP', quality=90, alpha_quality=95, method=6)
    return path


if __name__ == '__main__':
    A, PUB = sys.argv[1], sys.argv[2]
    img = Image.open(os.path.join(A, FRAME)).convert('RGBA')
    wp = os.path.join(PUB, 'a', 'world.json')
    W = json.load(open(wp))
    W['panels'] = panels(img, W['frameOverlay'])
    with open(wp, 'w') as fh:
        json.dump(W, fh, separators=(',', ':'))
    p = write_nine_slice(img, PUB)
    print('panels', W['panels'])
    print(p, os.path.getsize(p) // 1024, 'KB')
