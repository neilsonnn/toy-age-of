// WebAudio SFX with Unity-like logarithmic distance rolloff, plus a streamed OST.

const BASE = 'a/'

export class Audio {
  ctx: AudioContext | null = null
  private master: GainNode | null = null
  private cache = new Map<string, Promise<AudioBuffer | null>>()
  private ost: HTMLAudioElement | null = null
  listenerX = 0
  listenerZ = 0
  unlocked = false
  muted = false
  private ostName: string

  constructor(ostName: string, muted = false) {
    this.ostName = ostName
    this.muted = muted
    const unlock = () => this.unlock()
    for (const ev of ['pointerdown', 'keydown', 'touchend']) window.addEventListener(ev, unlock, { capture: true, passive: true })
  }

  unlock() {
    if (this.unlocked) {
      if (this.ctx?.state === 'suspended') void this.ctx.resume()
      return
    }
    this.unlocked = true
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    this.ctx = new AC({ latencyHint: 'interactive' })
    this.master = this.ctx.createGain()
    this.master.gain.value = this.muted ? 0 : 1
    this.master.connect(this.ctx.destination)
    void this.ctx.resume()
    if (!this.muted) this.startOst()
    document.addEventListener('visibilitychange', () => {
      if (!this.ctx) return
      if (document.hidden) { this.ost?.pause(); void this.ctx.suspend() }
      else { if (this.ost && !this.muted) void this.ost.play().catch(() => {}); void this.ctx.resume() }
    })
  }

  /** music streams in (never blocks loading); only fetched once sound is on */
  private startOst() {
    if (!this.ost) {
      this.ost = new window.Audio(BASE + this.ostName)
      this.ost.loop = true
      this.ost.volume = 0.7
      this.ost.preload = 'auto'
    }
    void this.ost.play().catch(() => {})
  }

  toggleMute() {
    this.muted = !this.muted
    if (this.master) this.master.gain.value = this.muted ? 0 : 1
    if (this.muted) this.ost?.pause()
    else if (this.unlocked) this.startOst()
    return this.muted
  }

  private load(name: string): Promise<AudioBuffer | null> {
    let p = this.cache.get(name)
    if (!p) {
      const ctx = this.ctx!
      p = fetch(BASE + name)
        .then((r) => r.arrayBuffer())
        .then((b) => new Promise<AudioBuffer>((res, rej) => ctx.decodeAudioData(b, res, rej)))
        .catch(() => null)
      this.cache.set(name, p)
    }
    return p
  }

  /** prefetch + decode the given clips (after first gesture) */
  warm(names: (string | null)[]) {
    if (!this.ctx) return
    for (const n of names) if (n) void this.load(n)
  }

  /** non-positional UI sound with a random pitch in [lo, hi] */
  playUi(name: string | null, vol = 1, lo = 0.9, hi = 1.1) {
    if (!name || !this.ctx || !this.master || this.muted) return
    const ctx = this.ctx, master = this.master
    void this.load(name).then((buf) => {
      if (!buf) return
      const src = ctx.createBufferSource()
      src.buffer = buf
      src.playbackRate.value = lo + Math.random() * (hi - lo)
      const g = ctx.createGain()
      g.gain.value = vol
      src.connect(g).connect(master)
      src.start()
    })
  }

  play(name: string | null, x: number, z: number, vol = 1, minDist = 0.25, pitch = true) {
    if (!name || !this.ctx || !this.master || this.muted) return
    const dx = x - this.listenerX, dz = z - this.listenerZ
    const d = Math.sqrt(dx * dx + dz * dz + 0.01)
    const gain = vol * Math.min(1, minDist / d)
    if (gain < 0.008) return
    const ctx = this.ctx
    const master = this.master
    void this.load(name).then((buf) => {
      if (!buf) return
      const src = ctx.createBufferSource()
      src.buffer = buf
      if (pitch) src.playbackRate.value = 0.925 + Math.random() * 0.15
      const g = ctx.createGain()
      g.gain.value = gain
      let node: AudioNode = g
      if (ctx.createStereoPanner) {
        const p = ctx.createStereoPanner()
        p.pan.value = Math.max(-1, Math.min(1, dx / Math.max(d, 1)))
        g.connect(p)
        node = p
      }
      node.connect(master)
      src.connect(g)
      src.start()
    })
  }
}
