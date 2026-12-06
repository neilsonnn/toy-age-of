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

  private pending: (() => void)[] = []

  constructor(ostName: string, muted = false) {
    this.ostName = ostName
    this.muted = muted
    // try right away (some browsers allow sound on load); otherwise the first tap/click/key
    this.ensureCtx()
    if (this.ctx!.state === 'running') this.ready()
    else this.ctx!.addEventListener('statechange', () => { if (this.ctx?.state === 'running') this.ready() })
    const unlock = () => this.unlock()
    for (const ev of ['pointerdown', 'keydown', 'touchend']) window.addEventListener(ev, unlock, { capture: true, passive: true })
  }

  private ensureCtx() {
    if (this.ctx) return
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    this.ctx = new AC({ latencyHint: 'interactive' })
    this.master = this.ctx.createGain()
    this.master.gain.value = this.muted ? 0 : 1
    this.master.connect(this.ctx.destination)
    document.addEventListener('visibilitychange', () => {
      if (!this.ctx || !this.unlocked) return
      if (document.hidden) { this.ost?.pause(); void this.ctx.suspend() }
      else { if (this.ost && !this.muted) void this.ost.play().catch(() => {}); void this.ctx.resume() }
    })
  }

  unlock() {
    this.ensureCtx()
    if (this.ctx!.state !== 'running') void this.ctx!.resume().then(() => this.ready()).catch(() => {})
    else this.ready()
    // the music element has its own autoplay rule (it can be refused even when WebAudio is allowed):
    // retry it inside every gesture until it's playing
    if (this.unlocked && !this.muted && this.ost?.paused && !document.hidden) void this.ost.play().catch(() => {})
  }

  /** sound is allowed: start the music and run anything waiting for it */
  private ready() {
    if (this.unlocked) return
    this.unlocked = true
    if (!this.muted) this.startOst()
    const p = this.pending
    this.pending = []
    for (const fn of p) fn()
  }

  /** run once sound is allowed (immediately if it already is) */
  whenReady(fn: () => void) {
    if (this.unlocked) fn()
    else this.pending.push(fn)
  }

  /** music streams in (never blocks loading); only fetched once sound is on */
  private musicEl() {
    if (!this.ost) {
      this.ost = new window.Audio(BASE + this.ostName)
      this.ost.loop = true
      this.ost.volume = 0.7
      this.ost.preload = 'auto'
    }
    return this.ost
  }

  /** start buffering the music before the first tap, so it plays the moment sound is allowed */
  preloadMusic() {
    if (this.muted) return
    this.musicEl().load()
  }

  /** true once the music has actually started (or will never start because we're muted) */
  get musicSettled() {
    return this.muted || (!!this.ost && !this.ost.paused && this.ost.currentTime > 0.1)
  }

  private startOst() {
    void this.musicEl().play().catch(() => {})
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
    if (!this.ctx || !this.unlocked) return
    for (const n of names) if (n) void this.load(n)
  }

  /** non-positional UI sound with a random pitch in [lo, hi] */
  playUi(name: string | null, vol = 1, lo = 0.9, hi = 1.1) {
    if (!name || !this.ctx || !this.master || this.muted || !this.unlocked) return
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
    if (!name || !this.ctx || !this.master || this.muted || !this.unlocked) return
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
