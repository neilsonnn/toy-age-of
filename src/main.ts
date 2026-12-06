import { Renderer, type Bitmap } from './gl'
import { Game, Kind, type NetMsg } from './game'
import { SpriteList } from './scene'
import { Audio } from './audio'
import { Input, attachJoystick, isTyping } from './input'
import { Hud } from './hud'
import { Net } from './net'
import type { WorldData } from './types'
import { VILLAGER_ANIMAL } from './types'
import { GUTTER, Panels } from './panels'

const params = new URLSearchParams(location.search)
const NAMES = ['Gentle', 'Curious', 'Wild', 'Quiet', 'Merry', 'Sleepy', 'Brave', 'Lost', 'Wandering', 'Earthly', 'Shy', 'Bold']
const NOUNS = ['Wanderer', 'Pilgrim', 'Dreamer', 'Beast', 'Soul', 'Stranger', 'Grazer', 'Visitor']
const name = (params.get('name') || `${pick(NAMES)} ${pick(NOUNS)}`).slice(0, 24)
function pick<T>(a: T[]): T { return a[Math.floor(Math.random() * a.length)] }

const canvas = document.getElementById('c') as HTMLCanvasElement

// the move joystick is touch-only (phones/tablets); buttons show everywhere
const isTouch = matchMedia('(hover: none) and (pointer: coarse)').matches
if (isTouch) document.body.classList.add('touch')
/** phone Map view: the panel shown first (0 = Eden, 1 = Earth, 2 = Hell) and how long paging to the
 *  next panel takes */
const MAP_PANEL = 0
const PAGE_SECONDS = 0.35
/** desktop Map view: white space around the painting, as a fraction of the window (min 64px) */
const DESK_PAD = 0.1

// no page overscroll / rubber-banding / pinch anywhere (the chat field still gets its own touches)
const allowTouch = (e: Event) => (e.target as HTMLElement | null)?.tagName === 'INPUT'
document.addEventListener('touchmove', (e) => { if (!allowTouch(e)) e.preventDefault() }, { passive: false })
document.addEventListener('gesturestart', (e) => e.preventDefault())
document.addEventListener('dblclick', (e) => e.preventDefault())
window.addEventListener('scroll', () => { if (window.scrollX || window.scrollY) window.scrollTo(0, 0) })

// keep the chat line above the on-screen keyboard (visual viewport shrinks, layout doesn't)
const vv = window.visualViewport
if (vv) {
  const kb = () => {
    const h = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
    document.documentElement.style.setProperty('--kb', `${Math.round(h)}px`)
  }
  vv.addEventListener('resize', kb)
  vv.addEventListener('scroll', kb)
}

async function loadBitmap(url: string, opts: ImageBitmapOptions = {}, size?: number): Promise<Bitmap> {
  const blob = await (await fetch(url)).blob()
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob, { colorSpaceConversion: 'none', ...opts })
      if (!size || bmp.width === size) return bmp
      const c = document.createElement('canvas')
      c.width = c.height = size
      const cx = c.getContext('2d')!
      cx.imageSmoothingEnabled = false
      cx.drawImage(bmp, 0, 0, size, size)
      return c
    } catch { /* fall through */ }
  }
  const img = new Image()
  img.src = URL.createObjectURL(blob)
  await img.decode()
  if (!size || img.width === size) return img
  const c = document.createElement('canvas')
  c.width = c.height = size
  const cx = c.getContext('2d')!
  cx.imageSmoothingEnabled = false
  cx.drawImage(img, 0, 0, size, size)
  return c
}

/** run async jobs with limited concurrency, in order */
function queue(jobs: (() => Promise<unknown>)[], n: number) {
  let i = 0
  const next = (): Promise<void> => (i < jobs.length ? jobs[i++]().catch((e) => console.warn(e)).then(next) : Promise.resolve())
  return Promise.all(Array.from({ length: n }, next))
}

async function boot() {
  const W: WorldData = await (await fetch('a/world.json')).json()

  // ------------------------------------------------------------------ animal button (portrait + name)
  // portraits are cut from the atlas pages as they stream in (south-west facing first frame)
  const ICON = 26
  const iconDpr = Math.min(3, Math.max(1, Math.round(window.devicePixelRatio || 1)))
  const iconCache = new Map<number, HTMLCanvasElement>()
  const iconFrame = (i: number) => { const sp = W.animals[i].sprites; return sp[Math.floor(sp.length / 5)] ?? sp[0] }
  const iconCur = document.getElementById('iconCur') as HTMLCanvasElement
  iconCur.width = iconCur.height = ICON * iconDpr
  const unitName = document.getElementById('unitName')!
  let curAnimal = 13
  let curSpectating = false
  const refreshButton = () => {
    const n = W.animals[curAnimal].name
    unitName.textContent = curSpectating ? 'Map' : n[0].toUpperCase() + n.slice(1)
    iconCur.parentElement!.classList.toggle('is-map', curSpectating)
    const cx = iconCur.getContext('2d')!
    cx.clearRect(0, 0, iconCur.width, iconCur.height)
    const src = curSpectating ? undefined : iconCache.get(curAnimal)
    if (src) cx.drawImage(src, 0, 0)
  }
  const cacheIcons = (page: number, bmp: Bitmap) => {
    W.animals.forEach((_, i) => {
      const F = W.frames[iconFrame(i)]
      if (!F || F[0] !== page) return
      const c = document.createElement('canvas')
      c.width = c.height = ICON * iconDpr
      const cx = c.getContext('2d')!
      const k = Math.min(1, (ICON - 2) / Math.max(F[3], F[4])) * iconDpr
      cx.imageSmoothingEnabled = k < iconDpr // smooth only when shrinking big sprites
      const dw = F[3] * k, dh = F[4] * k
      cx.drawImage(bmp as CanvasImageSource, F[1], F[2], F[3], F[4], (c.width - dw) / 2, (c.height - dh) / 2, dw, dh)
      iconCache.set(i, c)
    })
    refreshButton()
  }

  const R = new Renderer(canvas, W)
  // mute only for this page load: ?mute or the M key (an older build remembered it — clear that)
  try { localStorage.removeItem('ageof.muted') } catch { /* private mode */ }
  const audio = new Audio(W.audio.ost, params.has('mute'))
  let booted = false
  /** a random bird song (the original's menu birds, pitch 0.95–1.1) */
  const birdSong = () => { const b = W.audio.birds; audio.playUi(b[Math.floor(Math.random() * b.length)], 1, 0.95, 1.1) }
  /** a random arrow sound (the original's UI/typing sound, pitch 0.9–1.1) */
  const arrowSound = () => { const a = W.audio.arrows; audio.playUi(a[Math.floor(Math.random() * a.length)]) }
  // a bird song as the page opens (as soon as the browser allows sound: on load, or the first tap)
  audio.whenReady(birdSong)
  const input = new Input()
  let net: Net | null = null
  // default: transform in place; T (or ?teleport=1) switches to travelling to the animal's herd
  let teleportMode = params.get('teleport') === '1'

  const hud = new Hud(
    (msg) => G.sendChat(msg),
    (open) => { if (open) input.clear() },
    arrowSound,
  )

  const G: Game = new Game(W, {
    sfx: (n, x, z, vol, minDist, pitch) => audio.play(n, x, z, vol, minDist, pitch),
    send: (m: NetMsg, to?: string) => net?.send(m, to),
    onChat: (a) => hud.setChat(a),
    onAnimalChanged: (a) => {
      if (a.kind !== Kind.Local) return
      // entering the Map view: a random bird song (the original's menu birds, pitch 0.95–1.1)
      // (not for the game's own start-on-Map step — the page-load bird covers that)
      if (booted && a.spectating && !curSpectating) birdSong()
      curAnimal = a.animal
      curSpectating = a.spectating
      refreshButton()
    },
    toast: (m) => hud.log(m),
  }, name)
  booted = true
  G.debug = params.has('debug')
  G.autoplay = params.has('autoplay')
  const sprites = new SpriteList(W)
  // triptych panels slid together: ?gutter=<world units> overrides GUTTER (original painting ≈ 1.15)
  const gutterParam = Number(params.get('gutter'))
  const panelDefs = W.panels?.length ? W.panels : [{ x0: -1e4, x1: 1e4, y0: -1e4, y1: 1e4, u0: 0, u1: 1 }]
  const panels = new Panels(panelDefs, W.frameOverlay, params.has('gutter') && Number.isFinite(gutterParam) ? gutterParam : GUTTER)

  // ------------------------------------------------------------------ asset streaming
  const used = W.layers.map((L, i) => ({ L, i })).filter((x) => x.L.used)
  const pagesBy = (b: number) => W.pageBand.map((band, i) => ({ band, i })).filter((p) => p.band === b).map((p) => p.i)
  const page = (i: number) => () => loadBitmap(`a/s${i}.webp`, { premultiplyAlpha: 'premultiply' }).then((b) => { R.setPage(i, b); cacheIcons(i, b) })
  // everything visible on the opening Map view loads before the first frame is shown…
  const firstView: (() => Promise<unknown>)[] = [
    () => loadBitmap('a/ctrl.webp', { premultiplyAlpha: 'none' }).then((b) => R.setCtrl(b)),
    () => loadBitmap('a/frame.webp', { premultiplyAlpha: 'premultiply' }).then((b) => R.setFrame(b)),
    ...used.map(({ L, i }) => () => loadBitmap(`a/${L.small}`, { resizeWidth: 512, resizeHeight: 512, resizeQuality: 'pixelated' }, 512).then((b) => { if (!R.layerLoaded[i]) R.setLayer(i, b) })),
    ...pagesBy(0).map(page),
    ...pagesBy(1).map(page),
  ]
  // …the rest streams in afterwards
  const later: (() => Promise<unknown>)[] = [
    // buffer the music so it starts instantly on the first tap
    async () => audio.preloadMusic(),
    ...used.map(({ L, i }) => () => loadBitmap(`a/${L.file}`, {}, 512).then((b) => R.setLayer(i, b))),
    ...pagesBy(2).map(page),
  ]
  let sceneReady = false
  let fadeIn = 0
  const reveal = () => {
    if (sceneReady) return
    sceneReady = true
    fadeIn = 1
    document.body.classList.add('loaded')
  }
  void queue(firstView, 6).then(reveal).then(() => queue(later, 4))
  setTimeout(reveal, 8000) // very slow connections: show what we have

  // ------------------------------------------------------------------ resolution
  let scale = Math.min(window.devicePixelRatio || 1, 2)
  let cssW = 0, cssH = 0
  const resize = () => {
    cssW = canvas.clientWidth || window.innerWidth
    cssH = canvas.clientHeight || window.innerHeight
    R.resize(Math.max(1, Math.round(cssW * scale)), Math.max(1, Math.round(cssH * scale)))
  }
  window.addEventListener('resize', resize)
  if (typeof ResizeObserver === 'function') new ResizeObserver(resize).observe(canvas)
  resize()

  // ------------------------------------------------------------------ keys
  window.addEventListener('keydown', (e) => {
    if (isTyping(e)) return
    const alt = e.altKey
    if (alt && e.code === 'KeyC') { G.cam.locked = !G.cam.locked; hud.toast(G.cam.locked ? 'Camera locked' : 'Camera unlocked'); e.preventDefault(); return }
    if (alt && e.code === 'KeyO') { e.preventDefault(); void toggleOnline(); return }
    if (alt && e.code === 'KeyB') { e.preventDefault(); toggleBackground(); return }
    if (alt && e.code === 'Minus') { G.cam.fovMultiple += 0.05; e.preventDefault(); return }
    if (alt && e.code === 'Equal') { G.cam.fovMultiple -= 0.05; e.preventDefault(); return }
    if (e.metaKey || e.ctrlKey || alt) return
    switch (e.code) {
      case 'Enter': case 'NumpadEnter': case 'Space':
        e.preventDefault(); hud.openChat(); return
      case 'ArrowRight': e.preventDefault(); G.pressChange(1, teleportMode); return
      case 'ArrowLeft': e.preventDefault(); G.pressChange(-1, teleportMode); return
      case 'ArrowUp': e.preventDefault(); G.pressChange(1, !teleportMode); return
      case 'ArrowDown': e.preventDefault(); G.pressChange(-1, !teleportMode); return
      case 'KeyT': teleportMode = !teleportMode; hud.toast(teleportMode ? 'Transform → travel to herd' : 'Transform in place'); return
      case 'KeyM': hud.toast(audio.toggleMute() ? 'Muted' : 'Sound on'); return
      case 'KeyF': toggleFullscreen(); return
      case 'KeyQ': G.debugKillSelf(); return
      case 'KeyW': case 'KeyA': case 'KeyS': case 'KeyD': G.pressAny(); return
    }
  })
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen?.()
    else void document.documentElement.requestFullscreen?.().catch(() => {})
  }
  let black = false
  const toggleBackground = () => {
    black = !black
    R.bg = black ? [0, 0, 0] : [1, 1, 1]
    R.borderColor = R.bg
    document.body.classList.toggle('black', black)
  }

  // ------------------------------------------------------------------ touch controls
  attachJoystick(document.getElementById('joyZone')!, document.getElementById('joyRing')!, document.getElementById('joyKnob')!, input, () => G.pressAny())
  const tap = (id: string, fn: () => void) => {
    const el = document.getElementById(id)!
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); el.classList.add('down'); fn() })
    const up = () => el.classList.remove('down')
    el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', up)
    el.addEventListener('pointerleave', up)
  }
  tap('btnNext', () => G.pressChange(1, teleportMode))
  tap('btnChat', () => { arrowSound(); hud.toggleChat() })
  tap('btnMap', () => G.goToMap())

  // ------------------------------------------------------------------ multiplayer
  const toggleOnline = async () => {
    if (net?.online) { await net.disconnect(); hud.toast('Offline') }
    else { await connect(); hud.toast('Online') }
  }
  const connect = async () => {
    if (!net) {
      net = new Net({
        onSelf: (id) => G.setSelfId(id),
        onJoin: (p) => G.onPeerJoin(p),
        onLeave: (p) => G.onPeerLeave(p),
        onMessage: (p, m) => G.onNet(p, m),
        onStatus: (on) => { if (!on) { G.isMaster = true } },
      }, params.get('room') || 'garden')
    }
    await net.connect()
  }
  if (!params.has('offline')) setTimeout(() => void connect(), 600)

  // ------------------------------------------------------------------ loop
  let paintingBlend = G.local.spectating ? 1 : 0 // start already framing the painting
  // phone Map view state: which panel, and a linear tween of (centre, px-per-unit) between panels
  let mapPanel = Math.min(MAP_PANEL, panels.list.length - 1)
  const mapTarget = (i: number) => {
    const p = panels.list[i]
    const hx0 = (p.hx0 ?? p.x0) + p.off, hx1 = (p.hx1 ?? p.x1) + p.off
    const hy0 = p.hy0 ?? p.y0, hy1 = p.hy1 ?? p.y1
    // cover: the panel's painting fills the screen edge to edge
    const s = Math.max(Math.max(1, cssW) / (hx1 - hx0), Math.max(1, cssH) / (hy1 - hy0))
    return { x: (hx0 + hx1) / 2, y: (hy0 + hy1) / 2, s }
  }
  const mapCur = { ...mapTarget(mapPanel) }
  const mapFrom = { ...mapCur }
  let mapT = PAGE_SECONDS
  const pager = { prev: document.getElementById('mapPrev')!, next: document.getElementById('mapNext')! }
  const syncPager = () => {
    ;(pager.prev as HTMLButtonElement).disabled = mapPanel <= 0
    ;(pager.next as HTMLButtonElement).disabled = mapPanel >= panels.list.length - 1
  }
  const pagePanel = (d: number) => {
    const n = Math.max(0, Math.min(panels.list.length - 1, mapPanel + d))
    if (n === mapPanel) return
    Object.assign(mapFrom, mapCur)
    mapPanel = n
    mapT = 0
    syncPager()
    birdSong()
  }
  syncPager()
  tap('mapPrev', () => pagePanel(-1))
  tap('mapNext', () => pagePanel(1))
  // horizontal swipe pages too (Map view on phones only)
  let swipe: { x: number; y: number; id: number } | null = null
  window.addEventListener('pointerdown', (e) => {
    if (!isTouch || !G.local.spectating || (e.target as HTMLElement).closest('button, input')) return
    swipe = { x: e.clientX, y: e.clientY, id: e.pointerId }
  })
  window.addEventListener('pointerup', (e) => {
    if (!swipe || e.pointerId !== swipe.id) return
    const dx = e.clientX - swipe.x, dy = e.clientY - swipe.y
    swipe = null
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.2) pagePanel(dx < 0 ? 1 : -1)
  })
  window.addEventListener('pointercancel', () => { swipe = null })
  let last = performance.now()
  const samples = new Float32Array(120)
  let ns = 0
  let warmed = false
  const frame = (now: number) => {
    const raw = Math.max(0, (now - last) / 1000)
    last = now
    const dt = Math.min(0.1, raw)
    // adaptive resolution: every 120 frames compare the typical frame interval with the
    // display's refresh period (low percentile); if we're consistently missing it, render fewer pixels
    if (raw > 0 && raw < 0.2 && !document.hidden) {
      samples[ns++] = raw
      if (ns === samples.length) {
        ns = 0
        const s = Array.from(samples).sort((a, b) => a - b)
        const refresh = s[Math.floor(s.length * 0.2)]
        const typical = s[Math.floor(s.length * 0.6)]
        if (typical > refresh * 1.3 && scale > 1) { scale = Math.max(1, scale * 0.85); resize() }
      }
    }

    if (!hud.chatting) input.update(dt)
    G.input = hud.chatting ? { x: 0, z: 0 } : input.dir()
    G.update(dt)
    const me = G.local
    audio.listenerX = me.x
    audio.listenerZ = me.z
    // pre-decode the animal sounds only once the music is playing, so they never delay it
    if (!warmed && audio.unlocked && audio.musicSettled) {
      warmed = true
      audio.warm([W.audio.spawn, ...W.audio.arrows, ...W.animals.map((a) => a.respawnSound)])
    }

    // camera → view rect (short screen side spans 2 * ortho)
    // "no animal" slot (or Alt+C) frames the whole painting; blend linearly, as fast as a herd jump
    const aspect = cssW / cssH
    const fit = G.cam.locked || G.local.spectating
    paintingBlend = fit ? Math.min(1, paintingBlend + dt / G.travelDuration) : Math.max(0, paintingBlend - dt / G.travelDuration)
    const o = G.cam.ortho
    let fcx = panels.camX(G.cam.x), fcy = G.cam.z * Math.SQRT1_2, fhw: number, fhh: number
    if (aspect >= 1) { fhh = o; fhw = o * aspect } else { fhw = o; fhh = o / aspect }
    // phone Map view: page between panels with a fast linear camera move
    if (mapT < PAGE_SECONDS) mapT = Math.min(PAGE_SECONDS, mapT + dt)
    const mt = mapTarget(mapPanel)
    const mk = mapT / PAGE_SECONDS
    mapCur.x = mapFrom.x + (mt.x - mapFrom.x) * mk
    mapCur.y = mapFrom.y + (mt.y - mapFrom.y) * mk
    mapCur.s = mapFrom.s + (mt.s - mapFrom.s) * mk
    if (paintingBlend > 0) {
      // Map view — phones: the current panel's painting cover-fitted edge to edge;
      // desktop: the whole triptych fitted to the screen width
      let pcx: number, pcy: number, phw: number, phh: number
      if (isTouch) {
        pcx = mapCur.x; pcy = mapCur.y
        phw = cssW / 2 / mapCur.s; phh = cssH / 2 / mapCur.s
      } else {
        // whole triptych centred with generous white space around it (sides and top/bottom)
        const pb = panels.bounds
        pcx = (pb.x0 + pb.x1) / 2; pcy = (pb.y0 + pb.y1) / 2
        const padX = Math.max(64, cssW * DESK_PAD), padY = Math.max(64, cssH * DESK_PAD)
        const s = Math.min(Math.max(1, cssW - 2 * padX) / (pb.x1 - pb.x0), Math.max(1, cssH - 2 * padY) / (pb.y1 - pb.y0))
        phw = cssW / 2 / s
        phh = cssH / 2 / s
      }
      const k = paintingBlend
      fcx += (pcx - fcx) * k; fcy += (pcy - fcy) * k; fhw += (phw - fhw) * k; fhh += (phh - fhh) * k
    }
    R.cx = fcx; R.cy = fcy; R.hw = fhw; R.hh = fhh
    R.begin()
    if (!sceneReady) { hud.update(dt, G, R, cssW, cssH, (x) => panels.offAt(x)); requestAnimationFrame(frame); return }
    // each triptych panel: shift the camera by the panel's offset and clip to its frame
    const cw = R.canvas.width, ch = R.canvas.height
    let first = true
    for (const p of panels.list) {
      const dx0 = p.x0 + p.off, dx1 = p.x1 + p.off
      if (dx1 < fcx - fhw || dx0 > fcx + fhw || p.y1 < fcy - fhh || p.y0 > fcy + fhh) continue
      const sx0 = Math.floor(((dx0 - fcx) / fhw * 0.5 + 0.5) * cw), sx1 = Math.ceil(((dx1 - fcx) / fhw * 0.5 + 0.5) * cw)
      const sy0 = Math.floor(((p.y0 - fcy) / fhh * 0.5 + 0.5) * ch), sy1 = Math.ceil(((p.y1 - fcy) / fhh * 0.5 + 0.5) * ch)
      R.clip(sx0, sy0, sx1 - sx0, sy1 - sy0)
      R.cx = fcx - p.off
      sprites.build(R, G, p.x0, p.x1, first)
      first = false
      R.drawTerrains(W.terrains)
      R.drawSprites(sprites.out, sprites.count)
    }
    R.noClip()
    R.cx = fcx
    R.drawOverlay(panels.borders, panels.pieces)
    if (fadeIn > 0) {
      // fade the first frame in from the white loading page
      fadeIn = Math.max(0, fadeIn - dt / 0.35)
      R.drawSolid([[R.cx - R.hw, R.cy - R.hh, 2 * R.hw, 0, 0, 2 * R.hh]], 1, 1, 1, fadeIn)
    }
    const mm = G.local.spectating
    if (mm !== document.body.classList.contains('mapmode')) document.body.classList.toggle('mapmode', mm)
    hud.update(dt, G, R, cssW, cssH, (x) => panels.offAt(x))
    requestAnimationFrame(frame)
  }
  requestAnimationFrame(frame)
  document.body.classList.add('ready')

  // dev hooks
  ;(window as unknown as Record<string, unknown>).__game = { G, R, W, sprites, Kind, VILLAGER_ANIMAL, audio, get net() { return net } }
}

boot().catch((e) => {
  console.error(e)
  document.body.insertAdjacentHTML('beforeend', `<div class="err">${String(e?.message || e)}</div>`)
})
