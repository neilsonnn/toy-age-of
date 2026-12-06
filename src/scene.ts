// Builds the per-frame sprite instance list: pre-sorted static scenery merged with
// sorted dynamic sprites (animals, villagers, corpses, arrows, smoke). Allocation-free per frame.

import { PAGE, STRIDE, packColor, type Renderer } from './gl'
import type { Game } from './game'
import type { Frame, WorldData } from './types'
import { SIN45, viewY } from './util'

const MAXD = 4096
const sortKey = (order: number, z: number) => (100000 + order + 50000) * 1e6 + (5000 - z) * 100

const WHITE = packColor(1, 1, 1, 1)
const SHADOW = packColor(0, 0, 0, 0.5019608)
const SMOKE_A = packColor(1, 1, 1, 0.749)
const SMOKE_B = packColor(1, 1, 1, 0.502)
const BLOOD = packColor(1, 0, 0, 1)

export class SpriteList {
  private W: WorldData
  private frames: Frame[]
  private sData: Float32Array
  private sU: Uint32Array
  private sKey: Float64Array
  private sBox: Float32Array
  private sPage: Int32Array
  private animated: number[] = []
  private tmpQ = [0, 0, 0, 0, 0, 0]
  private dData = new Float32Array(MAXD * STRIDE)
  private dU = new Uint32Array(this.dData.buffer)
  private dKey = new Float64Array(MAXD)
  private dOrder = new Int32Array(MAXD)
  private n = 0
  out = new Float32Array(8192 * STRIDE)
  /** integer view of `out`: instances are copied as raw 32-bit words. Copying through the float
   *  view corrupts the packed RGBA colour (opaque white is a NaN bit pattern, and JavaScriptCore —
   *  Safari / every iOS browser — canonicalises NaNs in optimised code → half-transparent black). */
  private outU = new Uint32Array(this.out.buffer)
  count = 0
  // camera rect
  private l = 0
  private r = 0
  private b = 0
  private t = 0

  constructor(W: WorldData) {
    this.W = W
    this.frames = W.frames
    const S = W.statics
    this.sData = new Float32Array(S.length * STRIDE)
    this.sU = new Uint32Array(this.sData.buffer)
    this.sKey = new Float64Array(S.length)
    this.sBox = new Float32Array(S.length * 4)
    this.sPage = new Int32Array(S.length)
    S.forEach((s, i) => {
      // statics are already sorted by (layer, order, -z) in pack.py
      this.sKey[i] = sortKey(s.o, s.z)
      const c = s.c ? packColor(s.c[0], s.c[1], s.c[2], s.c[3]) : WHITE
      this.sU[i * STRIDE + 12] = c
      this.writeStatic(i, s.f, s.q)
      if (s.seq && s.ax) this.animated.push(i)
    })
  }

  private writeStatic(i: number, f: number, q: ArrayLike<number>) {
    const s = this.W.statics[i]
    const F = this.frames[f]
    const o = i * STRIDE
    const d = this.sData
    d[o] = q[0]; d[o + 1] = q[1]; d[o + 2] = q[2]; d[o + 3] = q[3]; d[o + 4] = q[4]; d[o + 5] = q[5]
    d[o + 6] = F[0]; d[o + 7] = 0
    let u0 = F[1] / PAGE, u1 = (F[1] + F[3]) / PAGE
    let vb = (F[2] + F[4]) / PAGE, vt = F[2] / PAGE
    if (s.fx) { const t = u0; u0 = u1; u1 = t }
    if (s.fy) { const t = vb; vb = vt; vt = t }
    d[o + 8] = u0; d[o + 9] = vb; d[o + 10] = u1; d[o + 11] = vt
    this.sPage[i] = F[0]
    const b = this.sBox, k = i * 4
    b[k] = q[0] + Math.min(0, q[2]) + Math.min(0, q[4]); b[k + 1] = q[0] + Math.max(0, q[2]) + Math.max(0, q[4])
    b[k + 2] = q[1] + Math.min(0, q[3]) + Math.min(0, q[5]); b[k + 3] = q[1] + Math.max(0, q[3]) + Math.max(0, q[5])
  }

  private animateStatics(time: number) {
    for (const i of this.animated) {
      const s = this.W.statics[i]
      const seq = s.seq!
      const f = seq[Math.floor(time * (s.fps || 24)) % seq.length]
      if (f < 0) continue
      const F = this.frames[f]
      const ax = s.ax!
      let x0 = F[5], x1 = F[7], y0 = F[6], y1 = F[8]
      if (s.fx) { const t = x0; x0 = -x1; x1 = -t }
      if (s.fy) { const t = y0; y0 = -y1; y1 = -t }
      const q = this.tmpQ
      q[0] = ax[0] + ax[2] * x0 + ax[4] * y0; q[1] = ax[1] + ax[3] * x0 + ax[5] * y0
      q[2] = ax[2] * (x1 - x0); q[3] = ax[3] * (x1 - x0); q[4] = ax[4] * (y1 - y0); q[5] = ax[5] * (y1 - y0)
      this.writeStatic(i, f, q)
    }
  }

  /** push a screen-aligned frame at view position (vx, vy) */
  push(R: Renderer, f: number, vx: number, vy: number, flip: boolean, scale: number, color: number, key: number) {
    if (f < 0 || this.n >= MAXD) return
    const F = this.frames[f]
    if (!R.pageLoaded[F[0]]) return
    let x0 = F[5], x1 = F[7]
    if (flip) { const t = x0; x0 = -x1; x1 = -t }
    const ox = vx + x0 * scale, oy = vy + F[6] * scale
    const ex = (x1 - x0) * scale, ey = (F[8] - F[6]) * scale
    if (ox > this.r || ox + ex < this.l || oy > this.t || oy + ey < this.b) return
    const o = this.n * STRIDE
    const d = this.dData
    d[o] = ox; d[o + 1] = oy; d[o + 2] = ex; d[o + 3] = 0; d[o + 4] = 0; d[o + 5] = ey
    d[o + 6] = F[0]; d[o + 7] = 0
    let u0 = F[1] / PAGE, u1 = (F[1] + F[3]) / PAGE
    if (flip) { const t = u0; u0 = u1; u1 = t }
    d[o + 8] = u0; d[o + 9] = (F[2] + F[4]) / PAGE; d[o + 10] = u1; d[o + 11] = F[2] / PAGE
    this.dU[o + 12] = color
    this.dKey[this.n] = key
    this.n++
  }

  /** sprite center height (local units) for Unity's "Center" sort point */
  private cy(f: number) {
    const F = this.frames[f]
    return F ? (F[6] + F[8]) * 0.5 : 0
  }

  /** clipX0/clipX1: optional world-x window (one triptych panel); animate once per frame */
  build(R: Renderer, G: Game, clipX0 = -Infinity, clipX1 = Infinity, animate = true) {
    this.l = Math.max(R.cx - R.hw, clipX0) - 0.5
    this.r = Math.min(R.cx + R.hw, clipX1) + 0.5
    this.b = R.cy - R.hh - 0.5
    this.t = R.cy + R.hh + 0.5
    this.n = 0
    if (animate) this.animateStatics(G.time)
    // corpses (order -10000)
    for (const c of G.corpses.values()) {
      if (c.frame < 0) continue
      this.push(R, c.frame, c.x, viewY(0, c.z), c.flip, 1, WHITE, sortKey(-10000, c.z + this.cy(c.frame) * SIN45))
    }
    // animals
    for (const a of G.animals) {
      const f = a.anim.frame
      if (f < 0 || a.spectating) continue
      const sx = a.x + a.ox, sz = a.z + a.oz
      const vy = viewY(a.oy, sz)
      this.push(R, f, sx, vy, a.anim.flip, 1, WHITE, sortKey(0, sz + this.cy(f) * SIN45))
      if (a.anim.isBird) this.push(R, f, a.x, vy - a.oy, a.anim.flip, 1, SHADOW, sortKey(-5, sz - a.oy * SIN45))
    }
    // villagers
    for (const v of G.villagers) {
      const f = v.anim.frame
      if (f < 0) continue
      this.push(R, f, v.x, viewY(0, v.z), v.anim.flip, 1, WHITE, sortKey(0, v.z + this.cy(f) * SIN45))
    }
    // arrows
    for (const ar of G.arrows) {
      if (ar.frame >= 0) {
        const a = Math.max(0, Math.min(1, ar.fade))
        this.push(R, ar.frame, ar.x, viewY(ar.h, ar.z + ar.h), ar.flip, 1, packColor(1, 1, 1, a), sortKey(0, ar.z + ar.h))
      }
      if (ar.shadowOn && ar.shadow >= 0) this.push(R, ar.shadow, ar.x - 0.0125, viewY(-0.1, ar.z - 0.1), ar.flip, 1, SHADOW, sortKey(-15, ar.z - 0.1))
    }
    // smoke
    const sm = this.W.smoke.sprites
    for (const s of G.smokes) {
      const f = sm[s.index]
      if (f === undefined || f < 0) continue
      const k = s.blood ? 0.5 : 1
      this.push(R, f, s.x, viewY(s.y, s.z - 0.1 * k), false, k, s.blood ? BLOOD : SMOKE_A, sortKey(0, s.z - 0.1 * k))
      this.push(R, f, s.x + 0.019 * k, viewY(s.y + 0.1 * k, s.z + 0.1 * k), false, 2 * k, SMOKE_B, sortKey(0, s.z + 0.1 * k))
    }
    // sort dynamics
    const n = this.n
    const ord = this.dOrder
    for (let i = 0; i < n; i++) ord[i] = i
    const keys = this.dKey
    ord.subarray(0, n).sort((a, b) => keys[a] - keys[b])
    // merge with visible statics
    const S = this.sKey.length
    if (this.out.length < (S + n) * STRIDE) {
      this.out = new Float32Array((S + n) * STRIDE * 2)
      this.outU = new Uint32Array(this.out.buffer)
    }
    const out = this.outU
    let si = 0, di = 0, c = 0
    const box = this.sBox
    while (si < S || di < n) {
      // advance to next visible static
      while (si < S) {
        const bo = si * 4
        if (R.pageLoaded[this.sPage[si]] && box[bo] <= this.r && box[bo + 1] >= this.l && box[bo + 2] <= this.t && box[bo + 3] >= this.b) break
        si++
      }
      let useStatic: boolean
      if (si >= S) { if (di >= n) break; useStatic = false }
      else if (di >= n) useStatic = true
      else useStatic = this.sKey[si] <= keys[ord[di]]
      const src = useStatic ? this.sU : this.dU
      let so = (useStatic ? si++ : ord[di++]) * STRIDE
      let oo = c * STRIDE
      for (let j = 0; j < STRIDE; j++) out[oo++] = src[so++]
      c++
    }
    this.count = c
  }
}
