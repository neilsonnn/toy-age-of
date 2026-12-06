// Small helpers mirroring the UnityEngine API used by the original scripts.

/** UnityEngine.Random.Range(float, float) */
export const rangeF = (a: number, b: number) => a + Math.random() * (b - a)
/** UnityEngine.Random.Range(int, int) — max exclusive */
export const rangeI = (a: number, b: number) => a + Math.floor(Math.random() * (b - a))
export const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v)
export const clamp01 = (v: number) => clamp(v, 0, 1)
export const sign = (v: number) => (v >= 0 ? 1 : -1) // Mathf.Sign(0) == 1
/** Mathf.Round — banker's rounding at .5 */
export function round(v: number): number {
  const f = Math.floor(v)
  const d = v - f
  if (d > 0.5) return f + 1
  if (d < 0.5) return f
  return f % 2 === 0 ? f : f + 1
}
export function moveTowards(cur: number, target: number, maxDelta: number) {
  if (Math.abs(target - cur) <= maxDelta) return target
  return cur + Math.sign(target - cur) * maxDelta
}

// Classic 2D Perlin noise remapped to ~[0,1] like Mathf.PerlinNoise.
const perm = new Uint8Array(512)
{
  const p = new Uint8Array(256)
  for (let i = 0; i < 256; i++) p[i] = i
  let s = 1337
  for (let i = 255; i > 0; i--) {
    s = (s * 16807) % 2147483647
    const j = s % (i + 1)
    const t = p[i]; p[i] = p[j]; p[j] = t
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255]
}
const fade = (t: number) => t * t * t * (t * (t * 6 - 15) + 10)
function grad(h: number, x: number, y: number) {
  switch (h & 7) {
    case 0: return x + y
    case 1: return -x + y
    case 2: return x - y
    case 3: return -x - y
    case 4: return x
    case 5: return -x
    case 6: return y
    default: return -y
  }
}
export function perlin(x: number, y: number): number {
  const xi = Math.floor(x), yi = Math.floor(y)
  const xf = x - xi, yf = y - yi
  const X = xi & 255, Y = yi & 255
  const u = fade(xf), v = fade(yf)
  const aa = perm[perm[X] + Y], ab = perm[perm[X] + Y + 1]
  const ba = perm[perm[X + 1] + Y], bb = perm[perm[X + 1] + Y + 1]
  const x1 = grad(aa, xf, yf) + u * (grad(ba, xf - 1, yf) - grad(aa, xf, yf))
  const x2 = grad(ab, xf, yf - 1) + u * (grad(bb, xf - 1, yf - 1) - grad(ab, xf, yf - 1))
  return clamp01((x1 + v * (x2 - x1)) * 0.5 + 0.5)
}

export const SIN45 = Math.SQRT1_2
/** project a world point onto the camera's view plane (camera rotated 45° about X) */
export const viewY = (y: number, z: number) => (y + z) * SIN45
