// Serverless multiplayer: WebRTC data channels with Nostr-relay signaling (trystero).
// Replaces Photon. Loaded lazily after the first frame so it never delays startup.
// Authority model mirrors Photon's master client: the earliest joiner simulates villagers,
// herds, kills and corpses; everyone simulates their own animal and NPC wandering.

import type { NetMsg } from './game'

const APP_ID = 'toy-age-of-garden-of-earthly-delights'

type Room = {
  leave: () => Promise<void>
  getSelf: () => Promise<{ peerId: string }>
  onPeerJoin: (h: (c: { peerId: string }) => unknown) => unknown
  onPeerLeave: (h: (c: { peerId: string }) => unknown) => unknown
  makeAction: (ns: string) => {
    send: (d: unknown, o?: { target?: string | string[] | null }) => Promise<void>
    onMessage: (h: (d: unknown, c: { peerId: string }) => unknown) => unknown
  }
}

export interface NetHandlers {
  onSelf(id: string): void
  onJoin(peer: string): void
  onLeave(peer: string): void
  onMessage(peer: string, m: NetMsg): void
  onStatus(online: boolean): void
}

export class Net {
  private room: Room | null = null
  private sendFn: ((d: unknown, o?: { target?: string | string[] | null }) => Promise<void>) | null = null
  online = false
  peers = new Set<string>()
  private h: NetHandlers
  private roomId: string

  constructor(h: NetHandlers, roomId = 'garden') {
    this.h = h
    this.roomId = roomId
  }

  async connect() {
    if (this.room) return
    try {
      const { joinRoom } = await import('trystero')
      const room = joinRoom({ appId: APP_ID }, this.roomId) as unknown as Room
      this.room = room
      const act = room.makeAction('m')
      this.sendFn = act.send
      act.onMessage((d, c) => {
        if (d && typeof d === 'object' && typeof (d as NetMsg).t === 'string') this.h.onMessage(c.peerId, d as NetMsg)
      })
      room.onPeerJoin(({ peerId }) => { this.peers.add(peerId); this.h.onJoin(peerId) })
      room.onPeerLeave(({ peerId }) => { this.peers.delete(peerId); this.h.onLeave(peerId) })
      this.online = true
      this.h.onStatus(true)
      try {
        const self = await room.getSelf()
        if (this.room === room) this.h.onSelf(self.peerId)
      } catch { /* older relays: keep local id */ }
    } catch (e) {
      console.warn('multiplayer unavailable', e)
      this.online = false
      this.h.onStatus(false)
    }
  }

  async disconnect() {
    const r = this.room
    this.room = null
    this.sendFn = null
    this.online = false
    for (const p of this.peers) this.h.onLeave(p)
    this.peers.clear()
    this.h.onStatus(false)
    if (r) await r.leave().catch(() => {})
  }

  send(m: NetMsg, to?: string) {
    if (!this.sendFn || this.peers.size === 0) return
    void this.sendFn(m, to ? { target: to } : undefined).catch(() => {})
  }
}
