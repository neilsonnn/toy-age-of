// Keyboard (Unity "Horizontal"/"Vertical" axis emulation) + touch joystick.

import { round } from './util'

export class Input {
  private keys = new Set<string>()
  private ax = 0
  private az = 0
  joyActive = false
  private jx = 0
  private jz = 0
  /** last time any input happened (for hint visibility) */
  lastInput = 0
  anyPressed = false

  constructor() {
    window.addEventListener('keydown', (e) => {
      if (isTyping(e)) return
      this.keys.add(e.code)
      this.lastInput = performance.now()
      this.anyPressed = true
    })
    window.addEventListener('keyup', (e) => this.keys.delete(e.code))
    window.addEventListener('blur', () => this.keys.clear())
  }

  clear() {
    this.keys.clear()
    this.ax = this.az = 0
  }

  /** GetAxis with sensitivity/gravity 3 and snap, as configured in the original InputManager */
  update(dt: number) {
    const tx = (this.keys.has('KeyD') ? 1 : 0) - (this.keys.has('KeyA') ? 1 : 0)
    const tz = (this.keys.has('KeyW') ? 1 : 0) - (this.keys.has('KeyS') ? 1 : 0)
    this.ax = axis(this.ax, tx, dt)
    this.az = axis(this.az, tz, dt)
  }

  setJoystick(x: number, z: number, active: boolean) {
    this.jx = x
    this.jz = z
    this.joyActive = active
    if (active) {
      this.lastInput = performance.now()
      this.anyPressed = true
    }
  }

  /** discrete 8-way input in {-1,0,1} like the original's rounded axes */
  dir(): { x: number; z: number } {
    if (this.joyActive) {
      const m = Math.hypot(this.jx, this.jz)
      if (m < 0.25) return { x: 0, z: 0 }
      const a = Math.round(Math.atan2(this.jz, this.jx) / (Math.PI / 4))
      const ang = (a * Math.PI) / 4
      return { x: Math.round(Math.cos(ang)), z: Math.round(Math.sin(ang)) }
    }
    return { x: round(this.ax), z: round(this.az) }
  }
}

function axis(v: number, target: number, dt: number) {
  const k = 3 * dt
  if (target !== 0) {
    if (v !== 0 && Math.sign(v) !== Math.sign(target)) v = 0 // snap
    return Math.max(-1, Math.min(1, v + target * k))
  }
  return Math.abs(v) <= k ? 0 : v - Math.sign(v) * k
}

export function isTyping(e: Event) {
  const t = e.target as HTMLElement | null
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA')
}

/** floating joystick on the left half of the screen */
export function attachJoystick(zone: HTMLElement, ring: HTMLElement, knob: HTMLElement, input: Input, onTouch: () => void) {
  const R = 46
  let id = -1
  let bx = 0, by = 0
  const rest = () => {
    ring.classList.remove('on')
    knob.classList.remove('on')
    ring.style.transform = ''
    knob.style.transform = ''
  }
  rest()
  const set = (x: number, y: number) => {
    let dx = x - bx, dy = y - by
    const m = Math.hypot(dx, dy)
    if (m > R) { dx = (dx / m) * R; dy = (dy / m) * R }
    const rot = m > 4 ? Math.atan2(dy, dx) * 57.2958 + 135 : 0
    knob.style.transform = `translate3d(${bx + dx}px, ${by + dy}px, 0) translate(-50%, -50%) rotate(${rot}deg)`
    input.setJoystick(dx / R, -dy / R, true)
  }
  zone.addEventListener('pointerdown', (e) => {
    if (id !== -1) return
    id = e.pointerId
    zone.setPointerCapture(e.pointerId)
    bx = e.clientX
    by = e.clientY
    ring.classList.add('on')
    knob.classList.add('on')
    ring.style.transform = `translate3d(${bx}px, ${by}px, 0) translate(-50%, -50%)`
    set(bx, by)
    onTouch()
    e.preventDefault()
  })
  zone.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return
    set(e.clientX, e.clientY)
  })
  const end = (e: PointerEvent) => {
    if (e.pointerId !== id) return
    id = -1
    input.setJoystick(0, 0, false)
    rest()
  }
  zone.addEventListener('pointerup', end)
  zone.addEventListener('pointercancel', end)
}
