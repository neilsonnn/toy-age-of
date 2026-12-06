// The triptych's three panels can be slid together at render time. Each panel is a walled-off
// region of the world, so gameplay coordinates never change: we only offset what's drawn inside
// each frame, cut the frame image into its three pieces, and regenerate the white gutters.

/** Width of the white gutter between panels, in world units (the original painting has ~1.15).
 *  Override with ?gutter=0.6 */
export const GUTTER = 0

export interface PanelDef {
  x0: number; x1: number; y0: number; y1: number; u0: number; u1: number
  /** the painting inside the frame (view units) */
  hx0?: number; hx1?: number; hy0?: number; hy1?: number
}
export interface Panel extends PanelDef {
  /** horizontal display offset for everything inside this panel */
  off: number
  /** world-x range of content belonging to this panel (split at the original gutter centres) */
  from: number
  to: number
}

export class Panels {
  list: Panel[]
  /** frame image pieces: view quad (origin, edge x, edge y) + u range */
  pieces: { q: number[]; u0: number; u1: number; vt: number; vb: number }[] = []
  borders: number[][] = []
  bounds = { x0: 0, x1: 0, y0: 0, y1: 0 }

  constructor(defs: PanelDef[], frameQuad: number[], gutter: number) {
    const sorted = [...defs].sort((a, b) => a.x0 - b.x0)
    // keep the widest (centre) panel still; neighbours slide toward it
    let mid = 0
    sorted.forEach((p, i) => { if (p.x1 - p.x0 > sorted[mid].x1 - sorted[mid].x0) mid = i })
    const offs = sorted.map(() => 0)
    for (let i = mid - 1; i >= 0; i--) {
      const gap = sorted[i + 1].x0 - sorted[i].x1
      offs[i] = offs[i + 1] + (gap - gutter)
    }
    for (let i = mid + 1; i < sorted.length; i++) {
      const gap = sorted[i].x0 - sorted[i - 1].x1
      offs[i] = offs[i - 1] - (gap - gutter)
    }
    this.list = sorted.map((p, i) => ({
      ...p,
      off: offs[i],
      from: i === 0 ? -Infinity : (sorted[i - 1].x1 + p.x0) / 2,
      to: i === sorted.length - 1 ? Infinity : (p.x1 + sorted[i + 1].x0) / 2,
    }))
    const fy0 = frameQuad[1], fh = frameQuad[5]
    for (const p of this.list) {
      // only the frame's own rows (the image's white margins are replaced by border quads)
      const vt = (fy0 + fh - p.y1) / fh, vb = (fy0 + fh - p.y0) / fh
      this.pieces.push({ q: [p.x0 + p.off, p.y0, p.x1 - p.x0, 0, 0, p.y1 - p.y0], u0: p.u0, u1: p.u1, vt, vb })
    }
    // white everywhere outside the (shifted) frames
    const B = 2000
    const L = this.list
    const quad = (x0: number, y0: number, x1: number, y1: number) => { if (x1 > x0 && y1 > y0) this.borders.push([x0, y0, x1 - x0, 0, 0, y1 - y0]) }
    quad(-B, -B, L[0].x0 + L[0].off, B)
    quad(L[L.length - 1].x1 + L[L.length - 1].off, -B, B, B)
    for (let i = 0; i < L.length; i++) {
      const p = L[i]
      const a = p.x0 + p.off, b = p.x1 + p.off
      quad(a, p.y1, b, B)
      quad(a, -B, b, p.y0)
      if (i + 1 < L.length) quad(b, -B, L[i + 1].x0 + L[i + 1].off, B)
    }
    this.bounds = {
      x0: L[0].x0 + L[0].off, x1: L[L.length - 1].x1 + L[L.length - 1].off,
      y0: Math.min(...L.map((p) => p.y0)), y1: Math.max(...L.map((p) => p.y1)),
    }
  }

  /** display offset for an entity standing at world x */
  offAt(x: number): number {
    for (const p of this.list) if (x >= p.from && x < p.to) return p.off
    return 0
  }

  /** continuous world-x → display-x for the camera (eases across gutters so pans never jump) */
  camX(x: number): number {
    const L = this.list
    for (let i = 0; i < L.length; i++) {
      const p = L[i]
      if (x <= p.x1 || i === L.length - 1) {
        if (i > 0 && x < p.x0) {
          const q = L[i - 1]
          const t = (x - q.x1) / Math.max(1e-6, p.x0 - q.x1)
          return x + q.off + (p.off - q.off) * Math.max(0, Math.min(1, t))
        }
        return x + p.off
      }
    }
    return x
  }
}
