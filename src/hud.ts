// DOM overlay: speech bubbles + names above players, system log, toasts, chat input, key hints.

import type { Animal, Game } from './game'
import { Kind } from './game'
import type { Renderer } from './gl'
import { viewY } from './util'

export class Hud {
  private labels = new Map<Animal, { el: HTMLDivElement; chat: HTMLDivElement; name: HTMLDivElement }>()
  private layer = document.getElementById('labels')!
  private logEl = document.getElementById('log')!
  private toastEl = document.getElementById('toast')!
  private hints = document.getElementById('hints')!
  private chatForm = document.getElementById('chat') as HTMLFormElement
  chatIn = document.getElementById('chatIn') as HTMLInputElement
  chatting = false
  private toastT = 0
  private logT = 0
  private hintShown = true
  private keyTime = 0
  private idleT = 0

  constructor(private onSend: (msg: string) => void, private onChatToggle: (open: boolean) => void) {
    this.chatForm.addEventListener('submit', (e) => {
      e.preventDefault()
      this.closeChat(true)
    })
    this.chatIn.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); this.closeChat(false) }
      e.stopPropagation()
    })
    this.chatIn.addEventListener('blur', () => { if (this.chatting) this.closeChat(false) })
  }

  openChat() {
    if (this.chatting) return
    this.chatting = true
    document.body.classList.add('chatting')
    this.chatForm.classList.add('on')
    this.chatIn.value = ''
    this.chatIn.focus({ preventScroll: true })
    this.onChatToggle(true)
  }

  closeChat(send: boolean) {
    if (!this.chatting) return
    this.chatting = false
    document.body.classList.remove('chatting')
    const v = this.chatIn.value
    this.chatIn.value = ''
    this.chatForm.classList.remove('on')
    this.chatIn.blur()
    if (send && v.trim()) this.onSend(v)
    this.onChatToggle(false)
  }

  toggleChat() {
    if (this.chatting) this.closeChat(true)
    else this.openChat()
  }

  log(msg: string) {
    const d = document.createElement('div')
    d.textContent = msg
    this.logEl.appendChild(d)
    while (this.logEl.childElementCount > 6) this.logEl.firstChild!.remove()
    this.logEl.classList.add('on')
    this.logT = 5
  }

  toast(msg: string) {
    this.toastEl.textContent = msg
    this.toastEl.classList.add('on')
    this.toastT = 1.2
  }

  private ensure(a: Animal) {
    let l = this.labels.get(a)
    if (!l) {
      const el = document.createElement('div')
      el.className = 'lbl'
      const chat = document.createElement('div')
      chat.className = 'say'
      const name = document.createElement('div')
      name.className = 'nm'
      el.append(chat, name)
      this.layer.appendChild(el)
      l = { el, chat, name }
      this.labels.set(a, l)
    }
    return l
  }

  setChat(a: Animal) {
    const l = this.ensure(a)
    l.chat.textContent = a.messages.join('\n')
    l.chat.style.display = a.messages.length ? '' : 'none'
  }

  /** desktop key hints: fade once the player has been moving around, return after 20s idle */
  updateHints(dt: number, anyKeyDown: boolean, touch: boolean) {
    if (touch) { this.hints.classList.remove('on'); return }
    if (anyKeyDown) { this.keyTime += dt; this.idleT = 0 } else this.idleT += dt
    if (this.hintShown && this.keyTime > 9.5) { this.hintShown = false; this.hints.classList.remove('on') }
    if (!this.hintShown && this.idleT > 20) { this.hintShown = true; this.keyTime = 0; this.hints.classList.add('on') }
  }

  update(dt: number, G: Game, R: Renderer, cssW: number, cssH: number) {
    if (this.toastT > 0) { this.toastT -= dt; if (this.toastT <= 0) this.toastEl.classList.remove('on') }
    if (this.logT > 0) { this.logT -= dt; if (this.logT <= 0) this.logEl.classList.remove('on') }
    // labels
    for (const [a, l] of this.labels) {
      if (a.removed) { l.el.remove(); this.labels.delete(a); continue }
    }
    for (const a of G.players.values()) {
      const showName = a.kind === Kind.Remote && !!a.name
      if (!showName && a.messages.length === 0) {
        const l = this.labels.get(a)
        if (l) l.el.style.display = 'none'
        continue
      }
      const l = this.ensure(a)
      if (l.name.textContent !== (showName ? a.name : '')) {
        l.name.textContent = showName ? a.name : ''
        l.el.classList.toggle('hasname', showName)
      }
      const F = a.anim.frame >= 0 ? G.W.frames[a.anim.frame] : null
      const top = F ? F[8] : 0.4
      const vx = a.x + a.ox
      const vy = viewY(a.oy, a.z + a.oz) + top
      const sx = ((vx - R.cx) / R.hw) * 0.5 * cssW + cssW * 0.5
      const sy = cssH * 0.5 - ((vy - R.cy) / R.hh) * 0.5 * cssH
      const vis = sx > -200 && sx < cssW + 200 && sy > -200 && sy < cssH + 200 && (a.alive || a.anim.playing || a.messages.length > 0)
      l.el.style.display = vis ? '' : 'none'
      if (vis) l.el.style.transform = `translate3d(${sx | 0}px, ${sy | 0}px, 0)`
    }
  }
}
