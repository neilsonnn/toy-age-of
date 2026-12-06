// Port of the Unity gameplay scripts (AOPlayer, AnimationBase, AOHerd, AOVillager, AOArrow,
// Corpse, Smoke, AOCamera, SPNetwork spawn logic). Rendering-agnostic: entities expose their
// current frame + world position and the SpriteList composes them.

import type { AnimalDef, Collider, HerdDef, VillagerStateDef, WorldData } from './types'
import { Dir, ANIMAL_COUNT, VILLAGER_ANIMAL, DEER, SPECTATE } from './types'
import { clamp, clamp01, perlin, rangeF, rangeI, round, sign } from './util'

// ----------------------------------------------------------------------------- hooks
export interface GameHooks {
  sfx(name: string | null, x: number, z: number, vol?: number, minDist?: number, pitch?: boolean): void
  send(msg: NetMsg, to?: string): void
  onChat(a: Animal): void
  onAnimalChanged(a: Animal): void
  toast(msg: string): void
}

export type NetMsg = { t: string; [k: string]: unknown }

// ----------------------------------------------------------------------------- layers
const L_DEFAULT = 1 << 0
const L_STRUCTURE = 1 << 14
const L_BORDER = 1 << 15
const MASK_PLAYER = L_DEFAULT | L_STRUCTURE | L_BORDER
const MASK_BIRD = L_BORDER
const MASK_VILLAGER = L_DEFAULT | L_STRUCTURE | L_BORDER

const enum State { Idle, Walk, Melee, Arrow, Paunch, Flee }

// ----------------------------------------------------------------------------- AnimationBase
export class Anim {
  dir: Dir = Dir.N
  fps = 24
  isBird = false
  index = 0
  length = 0
  offset = 0
  timer = 0
  alive = true
  playing = true
  sprites: number[] = []
  death: number[] = []
  flip = false
  frame = -1

  private setOffset(d: Dir, setFlip: boolean) {
    const L = this.length
    if (d === Dir.N) { this.offset = L * 4; if (setFlip) this.flip = false }
    else if (d === Dir.S) { this.offset = 0; if (setFlip) this.flip = false }
    else if (d === Dir.E || d === Dir.W) { this.offset = L * 2; if (setFlip) this.flip = d === Dir.E }
    else if (d === Dir.NW || d === Dir.NE) { this.offset = L * 3; if (setFlip) this.flip = d === Dir.NE }
    else { this.offset = L; if (setFlip) this.flip = d === Dir.SE }
  }

  step(dt: number, onDeathEnd?: () => void) {
    if (this.length === 0 || !this.playing) return
    this.timer -= dt
    if (this.timer <= 0) {
      this.index++
      if (this.index >= this.length) {
        if (this.alive) this.index = 0
        else {
          this.playing = false
          this.frame = -1
          onDeathEnd?.()
        }
      }
      if (!this.playing) return
      this.timer = Math.abs(this.timer) + 1 / this.fps
      const i = this.index % this.length
      this.frame = (this.alive ? this.sprites[i + this.offset] : this.death[i + this.offset]) ?? -1
    }
  }

  changeSprite() {
    this.length = Math.floor(this.sprites.length / 5)
    this.setOffset(this.dir, false)
    this.timer = 0
  }

  die() {
    const sl = this.sprites.length || 1
    this.length = Math.floor(this.death.length / 5)
    this.offset = Math.floor((this.offset / sl) * this.death.length)
    this.index = 0
    this.timer = 1 / this.fps
    this.frame = this.death[this.offset] ?? -1
    this.alive = false
  }

  beStill() {
    this.index = 0
    this.frame = this.sprites[this.offset] ?? -1
  }

  changeDir(d: Dir) {
    this.dir = d
    this.length = Math.floor(this.sprites.length / 5)
    this.setOffset(d, true)
    this.index = 0
  }
}

function dirFrom(xs: number, zs: number): [Dir, number, number] {
  const x = Math.abs(xs), y = Math.abs(zs)
  const R = Math.SQRT1_2
  if (x > 0) {
    if (y > 0) {
      if (xs < 0) return zs > 0 ? [Dir.NW, -R, R] : [Dir.SW, -R, -R]
      return zs > 0 ? [Dir.NE, R, R] : [Dir.SE, R, -R]
    }
    return xs < 0 ? [Dir.W, -1, 0] : [Dir.E, 1, 0]
  } else if (y > 0) {
    return zs > 0 ? [Dir.N, 0, 1] : [Dir.S, 0, -1]
  }
  return [Dir.N, NaN, NaN]
}

// ----------------------------------------------------------------------------- Herd
export class Herd {
  cx: number
  cz: number
  members = new Set<Animal>()
  size = 0
  offX = rangeI(-100, 100)
  offY = rangeI(-100, 100)
  constructor(public idx: number, public def: HerdDef) {
    this.cx = def.x
    this.cz = def.z
  }
  update(t: number) {
    const ms = this.def.moveSpeed
    const x = perlin(t * ms + this.offX, t * ms + this.offY) * 2 - 1
    const y = perlin(t * ms + this.offY, -t * ms + this.offX) * 2 - 1
    this.cx = this.def.x + x * this.def.distance
    this.cz = this.def.z + y * this.def.distance
  }
  toggle(add: boolean, a: Animal) {
    if (add) {
      this.members.add(a)
      if (this.members.size > this.size) this.size = this.members.size
    } else this.members.delete(a)
  }
}

// ----------------------------------------------------------------------------- Animal (AOPlayer)
export enum Kind { NPC, Local, Remote }

export class Animal {
  animal = 0
  def!: AnimalDef
  x = 0
  z = 0
  oldX = 0
  oldZ = 0
  xInput = 0
  zInput = 0
  xSpeed = 0
  zSpeed = 0
  moveSpeed = 1
  radius = 0.1
  alive = true
  anim = new Anim()
  herd: Herd | null = null
  fx = 0
  fz = 1
  invincible = false
  updateSound = 0
  didTeleport = false
  removed = false
  // npc ai
  aiTimer = 0
  aiActive = false
  desX = 0
  desZ = 0
  // chat
  messages: string[] = []
  hideChat = 0
  name = ''
  // remote interpolation
  tx = 0
  tz = 0
  // sprite offset (shadowOffset)
  ox = 0
  oy = 0
  oz = 0
  joinedAt = 0
  /** "no animal" slot: hidden, untargetable, camera frames the whole painting */
  spectating = false
  /** first herd action is a move (so a fresh spawn never stands frozen) */
  forceMove = false
  constructor(public id: number | string, public kind: Kind) {}
  get isBird() { return this.anim.isBird }
}

// ----------------------------------------------------------------------------- Villager (AOVillager)
export class Villager {
  x: number
  z: number
  state = -1
  anim = new Anim()
  targetAnimal: Animal | null = null
  targetCorpse: Corpse | null = null
  targetIsCorpse = false
  xSpeed = 0
  zSpeed = 0
  dirX = 0
  dirZ = 0
  distance = 0
  hasSpawnedArrow = false
  targetCount = 1
  // network interpolation
  tx: number
  tz: number
  constructor(public idx: number, x: number, z: number) {
    this.x = this.tx = x
    this.z = this.tz = z
  }
}

// ----------------------------------------------------------------------------- Arrow / Corpse / Smoke
export class Arrow {
  x = 0
  z = 0
  h = 0
  traveled = 0
  lerp = 0
  dist = 1
  frames: number[] = []
  flip = false
  fps = 24
  index = 0
  timer = 0
  playing = true
  frame = -1
  shadow = -1
  shadowOn = true
  finished = false
  fade = 1
  dead = false
  constructor(public sx: number, public sz: number, public ex: number, public ez: number) {}
}

export class Corpse {
  frames: number[] = []
  flip = false
  index = 0
  fps: number
  timer = 0
  frame = -1
  dead = false
  constructor(public id: number, public x: number, public z: number, public animal: number, public dir: Dir, fps: number) {
    this.fps = fps
  }
}

export class Smoke {
  index = 0
  timer = 0
  dead = false
  constructor(public x: number, public y: number, public z: number, public blood: boolean) {}
}

// ----------------------------------------------------------------------------- Game
export class Game {
  W: WorldData
  hooks: GameHooks
  time = 0
  herds: Herd[]
  shuffled: number[]
  spawnIndex = 0
  animals: Animal[] = []
  npcs = new Map<number, Animal>()
  players = new Map<string, Animal>()
  local!: Animal
  selfId = 'me'
  villagers: Villager[]
  arrows: Arrow[] = []
  corpses = new Map<number, Corpse>()
  smokes: Smoke[] = []
  isMaster = true
  nextNpcId = 0
  nextCorpseId = 0
  joinedAt = Date.now() + Math.random()
  cam = { x: 5, z: -5, ortho: 2.6, locked: false, fovMultiple: 1.75, fov: 2.5, travelT: 0, fromX: 0, fromZ: 0, fromO: 0, zoomT: 0, zoomFrom: 0 }
  /** seconds for the linear camera/zoom snap when switching animal or travelling to a herd */
  travelDuration = 0.14
  /** seconds without input before the local animal starts following its herd */
  followDelay = 1
  following = false
  private idleT = Infinity // follow the herd from the very first frame
  startRig: [number, number]
  invincibleAll = false
  debug = false
  autoplay = false
  // char spatial hash
  private grid = new Map<number, Animal[]>()
  private cols: Collider[]
  private sendHerdT = 1
  private sendStateT = 0
  private sendVillT = 0
  private villagerAnim: VillagerStateDef[]

  constructor(W: WorldData, hooks: GameHooks, name: string) {
    this.W = W
    this.hooks = hooks
    this.cols = W.colliders
    this.cam.fovMultiple = W.camera.fovMultiple
    this.startRig = [W.camera.rig[0], W.camera.rig[2]]
    this.cam.x = this.startRig[0]
    this.cam.z = this.startRig[1]
    this.villagerAnim = W.villagerStates
    this.herds = W.herds.map((h, i) => new Herd(i, h))
    this.shuffled = this.herds.map((_, i) => i)
    for (let i = 0; i < this.shuffled.length; i++) {
      const r = rangeI(0, this.shuffled.length)
      const t = this.shuffled[r]; this.shuffled[r] = this.shuffled[i]; this.shuffled[i] = t
    }
    // AOMap.Populate: children are spawned in reverse order per herd
    this.herds.forEach((h, hi) => {
      for (let j = h.def.animals.length - 1; j >= 0; j--) {
        const a = h.def.animals[j]
        this.spawnNpc(this.nextNpcId++, a.a, hi, a.x, a.z, false)
      }
    })
    this.villagers = W.villagers.map((v, i) => new Villager(i, v.x, v.z))
    for (const v of this.villagers) this.villagerSetState(v, State.Walk)
    this.spawnLocal(name)
  }

  // ------------------------------------------------------------------ spawning
  private addAnimal(a: Animal) {
    this.animals.push(a)
  }

  spawnNpc(id: number, type: number, herdIdx: number, x: number, z: number, fx: boolean): Animal {
    const a = new Animal(id, Kind.NPC)
    a.x = a.oldX = a.tx = x
    a.z = a.oldZ = a.tz = z
    a.xSpeed = rangeI(-1, 2)
    a.zSpeed = rangeI(-1, 2)
    a.herd = this.herds[herdIdx] ?? null
    a.herd?.toggle(true, a)
    this.npcs.set(id, a)
    this.addAnimal(a)
    this.changeAnimal(a, type, fx, false)
    a.updateSound = rangeF(this.W.player.minSound, this.W.player.maxSound)
    return a
  }

  private spawnLocal(name: string) {
    const a = new Animal(this.selfId, Kind.Local)
    a.name = name
    a.joinedAt = this.joinedAt
    this.local = a
    this.players.set(this.selfId, a)
    this.addAnimal(a)
    // RespawnLocal → then Init teleports the newcomer to the clearing as a deer
    this.giveNextSpawn()
    const [type, x, z] = this.spawnTarget()
    this.respawn(a, type, x, z, false)
    a.invincible = true
    this.teleport(a, 5, -5.5)
    this.changeAnimal(a, DEER, false, false)
    this.spawnSmoke(a, false)
    this.cam.x = a.x
    this.cam.z = a.z
    this.cam.ortho = this.fovOf(a)
    this.cam.zoomT = 0
    a.forceMove = true
    setTimeout(() => this.setInvincible(false), 3000)
    // start on the Map slot: no animal, the whole painting framed; the animal button brings in a wolf
    this.setSpectating(a, true)
  }

  setInvincible(v: boolean) {
    this.local.invincible = v
    this.hooks.send({ t: 'I', v })
  }

  giveNextSpawn() {
    this.spawnIndex = this.spawnIndex + 1 >= this.shuffled.length ? 0 : this.spawnIndex + 1
  }
  spawnTarget(): [number, number, number] {
    const h = this.herds[this.shuffled[this.spawnIndex]]
    return [h.def.type, h.cx, h.cz]
  }
  firstHerdOf(type: number) {
    return this.herds.findIndex((h) => h.def.type === type)
  }
  nearestHerdOf(type: number, x: number, z: number): Herd | null {
    let best: Herd | null = null
    let bd = Infinity
    for (const h of this.herds) {
      if (h.def.type !== type) continue
      const d = (h.cx - x) ** 2 + (h.cz - z) ** 2
      if (d < bd) { bd = d; best = h }
    }
    return best
  }
  /** each animal's field of view, pulled halfway toward the default camera view */
  fovScale = 0.5
  fovOf(a: Animal) {
    const base = this.W.camera.fov
    return (base + (a.def.fov - base) * this.fovScale) * this.cam.fovMultiple
  }
  /** fast, linear zoom to the local animal's field of view */
  startZoom() {
    this.cam.zoomT = this.travelDuration
    this.cam.zoomFrom = this.cam.ortho
  }
  /** fast, linear camera move + zoom toward the local animal (used after travelling to a herd) */
  startCamTravel() {
    const c = this.cam
    c.travelT = this.travelDuration
    c.fromX = c.x
    c.fromZ = c.z
    c.fromO = c.ortho
  }

  // ------------------------------------------------------------------ AOPlayer port
  teleport(a: Animal, x: number, z: number) {
    a.didTeleport = true
    a.oldX = a.x = a.tx = x
    a.oldZ = a.z = a.tz = z
  }

  changeAnimal(a: Animal, next: number, useFX: boolean, teleportToHerd: boolean) {
    const def = this.W.animals[next]
    if (!def) return
    if (a.anim.isBird && !def.bird) {
      // can't land on top of a solid default-layer collider
      if (this.overlapsStatic(a.x, a.z, 0.2, L_DEFAULT)) return
    }
    a.animal = next
    a.def = def
    a.updateSound = rangeF(this.W.player.minSound, this.W.player.maxSound)
    a.moveSpeed = def.speed
    a.radius = def.big ? 0.2 : 0.1
    a.anim.sprites = def.sprites
    a.anim.death = def.death
    a.anim.fps = def.fps
    a.anim.isBird = !!def.bird
    a.ox = def.shadowOffset[0]
    a.oy = def.shadowOffset[1]
    a.oz = def.shadowOffset[2]
    a.anim.changeSprite()
    if (a.kind !== Kind.NPC && teleportToHerd && useFX) {
      this.spawnSmoke(a, false)
      const hi = this.firstHerdOf(a.animal)
      if (hi !== -1) {
        a.herd = this.herds[hi]
        this.teleport(a, this.herds[hi].cx, this.herds[hi].cz)
        if (a.kind === Kind.Local) this.startCamTravel()
      }
    } else if (a.kind === Kind.Local) {
      // transformed in place: belong to the closest herd of our new kind
      a.herd = this.nearestHerdOf(a.animal, a.x, a.z)
      a.aiActive = false
    }
    if (useFX) {
      this.sfxAt(a, def.respawnSound, def.audioScale)
      this.spawnSmoke(a, false)
    }
    a.anim.step(0)
    if (a.kind === Kind.Local) this.startZoom()
    if (a.kind !== Kind.NPC) this.hooks.onAnimalChanged(a)
  }

  setSpectating(a: Animal, v: boolean) {
    if (a.spectating === v) return
    a.spectating = v
    a.xInput = a.zInput = 0
    a.xSpeed = a.zSpeed = 0
    a.aiActive = false
    this.hooks.onAnimalChanged(a)
  }

  /** local player cycles animal; teleport = jump to that animal's herd */
  /** animal to come back as after the Map button (-1: cycle on as usual) */
  private mapReturn = -1

  /** Map button: jump straight to the Map view; the animal button then brings this animal back */
  goToMap() {
    const a = this.local
    if (!a.alive || a.spectating) return
    this.mapReturn = a.animal
    this.spawnSmoke(a, false)
    this.setSpectating(a, true)
    this.hooks.send({ t: 'c', a: SPECTATE, tp: 0, x: a.x, z: a.z })
  }

  localChangeAnimal(delta: number, teleport: boolean) {
    const a = this.local
    if (!a.alive) return
    const slots = ANIMAL_COUNT + 1 // last slot = no animal, watch the painting
    const cur = a.spectating ? SPECTATE : a.animal
    let next = (cur + delta + slots) % slots
    if (a.spectating && this.mapReturn >= 0) next = this.mapReturn
    this.mapReturn = -1
    if (next === SPECTATE) {
      this.spawnSmoke(a, false)
      this.setSpectating(a, true)
      this.hooks.send({ t: 'c', a: SPECTATE, tp: 0, x: a.x, z: a.z })
      return
    }
    if (a.spectating) this.setSpectating(a, false)
    this.changeAnimal(a, next, true, teleport)
    this.hooks.send({ t: 'c', a: next, tp: teleport ? 1 : 0, x: a.x, z: a.z })
  }

  kill(a: Animal) {
    if (a.kind === Kind.NPC) a.herd?.toggle(false, a)
    a.alive = false
    a.anim.die()
    a.xInput = a.zInput = 0
    this.sfxAt(a, a.def.deathSound, a.def.audioScale)
    this.spawnSmoke(a, true)
  }

  /** CallKillRPC */
  callKill(a: Animal) {
    if (a.anim.isBird || a.animal === VILLAGER_ANIMAL || !a.alive) return
    const msg: NetMsg = a.kind === Kind.NPC ? { t: 'k', id: a.id, x: a.x, z: a.z } : { t: 'k', p: a.id, x: a.x, z: a.z }
    this.hooks.send(msg)
    this.applyKill(a, a.x, a.z)
  }

  private applyKill(a: Animal, x: number, z: number) {
    if (!a.alive) return
    this.teleport(a, x, z)
    this.kill(a)
    if (this.isMaster) this.respawnHerdAnimal(a.herd)
  }

  private respawnHerdAnimal(h: Herd | null) {
    if (!h || !this.isMaster) return
    if (h.members.size < h.size - 3) {
      const id = this.nextNpcId++
      const x = h.cx + rangeF(-1, 1)
      const z = h.cz + rangeF(-1, 1)
      this.spawnNpc(id, h.def.type, h.idx, x, z, false)
      this.hooks.send({ t: 'n', id, a: h.def.type, h: h.idx, x, z })
    }
  }

  /** death animation finished (SpawnCorpse) */
  private onDeathEnd(a: Animal) {
    if (this.isMaster) {
      this.spawnCorpse(this.nextCorpseId++, a.x + a.ox + 0.02, a.z + a.oz - 0.075, a.animal, a.anim.dir, 0, true)
      if (a.kind === Kind.NPC) {
        this.removeNpc(a)
        this.hooks.send({ t: 'd', id: a.id })
      }
    }
  }

  removeNpc(a: Animal) {
    a.removed = true
    a.herd?.toggle(false, a)
    this.npcs.delete(a.id as number)
    const i = this.animals.indexOf(a)
    if (i >= 0) this.animals.splice(i, 1)
  }

  respawn(a: Animal, type: number, x: number, z: number, fx = true) {
    a.anim.alive = true
    a.alive = true
    a.anim.playing = true
    a.animal = type
    const hi = this.firstHerdOf(type)
    a.herd = hi >= 0 ? this.herds[hi] : null
    this.teleport(a, x, z)
    if (a.kind === Kind.Local) {
      a.xSpeed = rangeI(-1, 2)
      a.zSpeed = rangeI(-1, 2)
    }
    this.changeAnimal(a, type, fx, fx)
    a.anim.changeDir(rangeI(0, 8) as Dir)
  }

  callRespawn() {
    this.giveNextSpawn()
    const [type, x, z] = this.spawnTarget()
    this.respawn(this.local, type, x, z)
    this.hooks.send({ t: 'r', a: this.local.animal, x: this.local.x, z: this.local.z })
  }

  // ------------------------------------------------------------------ chat
  addChat(a: Animal, msg: string) {
    if (a.spectating) { this.hooks.toast(`${a.name || 'Someone'}: ${msg}`); return }
    this.sfxAt(a, a.def.respawnSound, a.def.audioScale)
    if (a.messages.length === 0) a.hideChat = clamp(msg.length * 0.3, 1, 5)
    else if (a.messages.length > 4) this.hideChat(a)
    a.messages.push(msg)
    this.hooks.onChat(a)
  }
  private hideChat(a: Animal) {
    a.messages.shift()
    if (a.messages.length > 0) a.hideChat = clamp(a.messages[0].length * 0.3, 1, 5)
    this.hooks.onChat(a)
  }
  sendChat(msg: string) {
    msg = msg.trim().slice(0, 140)
    if (!msg || msg[0] === '/') return
    this.hooks.send({ t: 'm', m: msg })
    this.addChat(this.local, msg)
  }

  // ------------------------------------------------------------------ input (UpdateInput)
  input = { x: 0, z: 0 }
  private minChange = 0
  /** called by the input layer on discrete key presses */
  pressAny() {
    const a = this.local
    if (!a.alive && !a.anim.playing) this.callRespawn()
  }
  pressChange(delta: number, teleport: boolean) {
    const a = this.local
    if (a.alive && this.minChange < 0) {
      this.minChange = 0.1
      this.localChangeAnimal(delta, teleport)
    } else this.pressAny()
  }

  // ------------------------------------------------------------------ NPC AI (DoAction)
  private updateNpcAI(a: Animal, dt: number) {
    if (!a.alive || !a.herd) return
    if (!a.aiActive) {
      a.aiActive = true
      const h = a.herd
      const r = rangeF(0, 100)
      const dx = a.x - h.cx, dz = a.z - h.cz
      if (!a.forceMove && r > a.def.moveChance && Math.sqrt(dx * dx + dz * dz) < h.def.radius) {
        a.aiTimer = a.def.idle
      } else {
        const [x, z] = this.getNewDirection(a)
        a.desX = x
        a.desZ = z
        a.xInput = x
        a.zInput = z
        a.aiTimer = rangeF(a.def.moveLength * 1.5, a.def.moveLength * 3)
      }
      a.forceMove = false
      return
    }
    a.aiTimer -= dt
    if (a.aiTimer <= 0) {
      a.xInput = 0
      a.zInput = 0
      a.aiActive = false
    }
  }

  private getNewDirection(a: Animal): [number, number] {
    let vx = a.desX, vy = a.desZ
    const h = a.herd!
    const tx = h.cx - a.x, tz = h.cz - a.z
    let moveOnX = Math.abs(tx) > h.def.radius
    let moveOnY = Math.abs(tz) > h.def.radius
    if (moveOnX && moveOnY) {
      if (Math.abs(tx) > Math.abs(tz)) moveOnY = false
      else moveOnX = false
    }
    if (Math.abs(vx) === 1 || Math.abs(vy) === 1) {
      if (Math.abs(vy) === 1) {
        vy = vy / 2
        if (moveOnX) vx = tx > 0 ? 0.5 : -0.5
        else vx += rangeI(-1, 2) / 2
      } else {
        vx = vx / 2
        if (moveOnY) vy = tz > 0 ? 0.5 : -0.5
        else vy += rangeI(-1, 2) / 2
      }
    } else {
      const diff = rangeI(-1, 2) / 2
      if (rangeI(0, 100) < 50 || moveOnX) {
        if (moveOnX) vx = tx > 0 ? 0.5 : -0.5
        else {
          vx += diff
          if (Math.abs(vx) === 1) vy = 0
          else vy = 1 * sign(vy)
        }
      } else {
        if (moveOnY) vy = tz > 0 ? 0.5 : -0.5
        else {
          vy += diff
          if (Math.abs(vy) === 1) vx = 0
          else vx = 1 * sign(vx)
        }
      }
    }
    if (!moveOnX && !moveOnY && rangeI(0, 100) < 33) return [a.desX, a.desZ]
    return [vx, vy]
  }

  // ------------------------------------------------------------------ movement / collision
  overlapsStatic(x: number, z: number, r: number, mask: number) {
    for (const c of this.cols) {
      if (!(c.m & mask)) continue
      if (this.penetration(c, x, z, r)) return true
    }
    return false
  }

  private pen = { nx: 0, nz: 0, d: 0 }
  private penetration(c: Collider, x: number, z: number, r: number): boolean {
    const p = this.pen
    if (c.k === 'c' || c.k === 's') {
      let cx: number, cz: number
      if (c.k === 'c') { cx = c.x; cz = c.z } else {
        const sx = c.bx - c.ax, sz = c.bz - c.az
        const l2 = sx * sx + sz * sz
        const t = l2 > 0 ? clamp01(((x - c.ax) * sx + (z - c.az) * sz) / l2) : 0
        cx = c.ax + sx * t
        cz = c.az + sz * t
      }
      const dx = x - cx, dz = z - cz
      const rr = r + c.r
      const d2 = dx * dx + dz * dz
      if (d2 >= rr * rr) return false
      const d = Math.sqrt(d2) || 1e-6
      p.nx = dx / d; p.nz = dz / d; p.d = rr - d
      return true
    }
    // oriented box
    const ul = Math.hypot(c.ux, c.uz) || 1e-6
    const vl = Math.hypot(c.vx, c.vz) || 1e-6
    const ux = c.ux / ul, uz = c.uz / ul, vx = c.vx / vl, vz = c.vz / vl
    const dx = x - c.x, dz = z - c.z
    if (Math.abs(dx) > ul + vl + r && Math.abs(dz) > ul + vl + r) return false
    const lu = dx * ux + dz * uz
    const lv = dx * vx + dz * vz
    const cu = clamp(lu, -ul, ul), cv = clamp(lv, -vl, vl)
    if (cu !== lu || cv !== lv) {
      const ex = lu - cu, ev = lv - cv
      const d2 = ex * ex + ev * ev
      if (d2 >= r * r) return false
      const d = Math.sqrt(d2) || 1e-6
      const nu = ex / d, nv = ev / d
      p.nx = nu * ux + nv * vx
      p.nz = nu * uz + nv * vz
      p.d = r - d
      return true
    }
    // inside: push out along shortest axis
    const pu = ul - Math.abs(lu), pv = vl - Math.abs(lv)
    if (pu < pv) { const s = lu >= 0 ? 1 : -1; p.nx = ux * s; p.nz = uz * s; p.d = pu + r }
    else { const s = lv >= 0 ? 1 : -1; p.nx = vx * s; p.nz = vz * s; p.d = pv + r }
    return true
  }

  private move(e: { x: number; z: number }, dx: number, dz: number, r: number, mask: number, self: Animal | null) {
    e.x += dx
    e.z += dz
    for (let iter = 0; iter < 2; iter++) {
      for (const c of this.cols) {
        if (!(c.m & mask)) continue
        if (this.penetration(c, e.x, e.z, r)) {
          e.x += this.pen.nx * this.pen.d
          e.z += this.pen.nz * this.pen.d
        }
      }
      if (self) {
        // CharacterControllers on the Player layer block each other
        const gx = Math.floor(e.x), gz = Math.floor(e.z)
        for (let ix = gx - 1; ix <= gx + 1; ix++) for (let iz = gz - 1; iz <= gz + 1; iz++) {
          const cell = this.grid.get(ix * 4096 + iz)
          if (!cell) continue
          for (const o of cell) {
            if (o === self || !o.alive || o.anim.isBird) continue
            const ddx = e.x - o.x, ddz = e.z - o.z
            const rr = r + o.radius
            const d2 = ddx * ddx + ddz * ddz
            if (d2 < rr * rr && d2 > 1e-10) {
              const d = Math.sqrt(d2)
              e.x += (ddx / d) * (rr - d)
              e.z += (ddz / d) * (rr - d)
            }
          }
        }
      }
    }
  }

  private buildGrid() {
    this.grid.clear()
    for (const a of this.animals) {
      if (!a.alive || a.anim.isBird || a.spectating) continue
      const k = Math.floor(a.x) * 4096 + Math.floor(a.z)
      let c = this.grid.get(k)
      if (!c) this.grid.set(k, (c = []))
      c.push(a)
    }
  }

  private tryChangeDir(a: Animal) {
    if (a.def.speed === 0) {
      a.xSpeed = a.xInput
      a.zSpeed = a.zInput
    }
    const [d, fx, fz] = dirFrom(a.xSpeed, a.zSpeed)
    if (!Number.isNaN(fx)) { a.fx = fx; a.fz = fz }
    if (d !== a.anim.dir) a.anim.changeDir(d)
  }

  private updateAnimal(a: Animal, dt: number) {
    if (a.spectating) {
      if (a.kind === Kind.Remote) { a.x = a.tx; a.z = a.tz }
      return
    }
    // UpdateInput (local)
    if (a.kind === Kind.Local) {
      // no input for a moment → wander with our herd using the NPC herd logic
      const has = this.input.x !== 0 || this.input.z !== 0
      if (has) this.idleT = 0
      else this.idleT += dt
      const follow = a.alive && !!a.herd && (this.autoplay || this.idleT > this.followDelay)
      if (follow !== this.following) {
        this.following = follow
        a.aiActive = false
        if (!follow) a.xInput = a.zInput = 0
      }
      if (!a.alive) a.xInput = a.zInput = 0
      else if (!follow) {
        a.xInput = this.input.x
        a.zInput = this.input.z
      }
    }
    const ai = a.kind === Kind.NPC || (a.kind === Kind.Local && this.following)
    if (ai) this.updateNpcAI(a, dt)
    // UpdatePlayer
    if (a.kind === Kind.Remote) {
      // PhotonTransformView-style smoothing toward the last network position
      const k = Math.min(1, dt * 12)
      const dx = a.tx - a.x, dz = a.tz - a.z
      if (dx * dx + dz * dz > 16) { a.x = a.tx; a.z = a.tz } else { a.x += dx * k; a.z += dz * k }
    }
    if (a.alive && Math.abs(a.xInput) + Math.abs(a.zInput) > 0) {
      if ((ai || a.kind === Kind.Local) && !a.didTeleport) {
        const l = Math.hypot(a.xInput, a.zInput)
        const s = (dt * a.moveSpeed) / l
        this.move(a, a.xInput * s, a.zInput * s, a.radius, a.anim.isBird ? MASK_BIRD : MASK_PLAYER, a.anim.isBird ? null : a)
        a.xSpeed = a.x - a.oldX
        a.zSpeed = a.z - a.oldZ
      }
      a.oldX = a.x
      a.oldZ = a.z
      this.tryChangeDir(a)
    } else if (a.kind !== Kind.Remote) {
      a.xSpeed = 0
      a.zSpeed = 0
    } else {
      a.xSpeed = a.xInput
      a.zSpeed = a.zInput
    }
    // UpdateAnimation
    if (Math.abs(a.xSpeed) + Math.abs(a.zSpeed) > 0 || !a.alive) a.anim.step(dt, () => this.onDeathEnd(a))
    else a.anim.beStill()
    a.didTeleport = false
    a.updateSound -= dt
    if (a.alive && a.updateSound < 0) {
      a.updateSound = rangeF(this.W.player.minSound, this.W.player.maxSound)
      this.sfxAt(a, a.def.respawnSound, a.def.audioScale)
    }
    if (a.messages.length > 0) {
      a.hideChat -= dt
      if (a.hideChat < 0) this.hideChat(a)
    }
  }

  // ------------------------------------------------------------------ villagers
  private validTarget(p: Animal | null): p is Animal {
    return !!p && !p.removed && p.alive && !p.spectating && !p.anim.isBird && p.animal !== VILLAGER_ANIMAL
  }
  private targetPos(v: Villager): [number, number] {
    if (v.targetIsCorpse) return v.targetCorpse && !v.targetCorpse.dead ? [v.targetCorpse.x, v.targetCorpse.z] : [0, 0]
    return v.targetAnimal && !v.targetAnimal.removed ? [v.targetAnimal.x, v.targetAnimal.z] : [0, 0]
  }

  private villagerSetState(v: Villager, next: State) {
    if (next === v.state) return
    v.state = next
    const def = this.villagerAnim[next]
    if (next === State.Arrow) {
      v.hasSpawnedArrow = false
      if (this.isMaster) {
        this.villagerInput(v)
        this.villagerDir(v)
      }
    } else if (next === State.Paunch) {
      if (this.isMaster && v.targetCorpse && !v.targetCorpse.dead) {
        this.paunch(v.targetCorpse)
        this.hooks.send({ t: 'p', id: v.targetCorpse.id })
      }
    }
    v.anim.fps = 24
    v.anim.sprites = def.sprites
    v.anim.isBird = !!def.bird
    v.anim.changeSprite()
    v.anim.step(0)
  }

  private villagerTarget(v: Villager, dt: number) {
    if (v.state === State.Arrow && this.validTarget(v.targetAnimal)) return
    v.targetCount -= dt
    if (v.targetCount > 0) return
    v.targetCount = 1
    let best = 999
    let bestA: Animal | null = null
    let bestC: Corpse | null = null
    v.targetIsCorpse = false
    for (const a of this.animals) {
      const d = Math.hypot(v.x - a.x, v.z - a.z)
      if (d < best && this.validTarget(a)) { best = d; bestA = a }
    }
    for (const c of this.corpses.values()) {
      if (c.dead) continue
      const d = Math.hypot(v.x - c.x, v.z - c.z)
      if (d < best) { best = d; bestC = c; v.targetIsCorpse = true }
    }
    if (!bestA && !bestC) return
    if (v.targetIsCorpse) { v.targetCorpse = bestC; v.targetAnimal = null }
    else { v.targetAnimal = bestA; v.targetCorpse = null }
  }

  private villagerInput(v: Villager) {
    const [tx, tz] = this.targetPos(v)
    let xs = clamp(tx - v.x, -1, 1)
    let zs = clamp(tz - v.z, -1, 1)
    const xd = Math.abs(tx - v.x), zd = Math.abs(tz - v.z)
    if (v.state === State.Walk) {
      if (xd > 2 && xd > zd && xd - zd < 5 && xd + zd < 5) zs = 0
      else if (zd > 2 && zd > xd && zd - xd < 5 && xd + zd < 5) xs = 0
    }
    const l = Math.hypot(xs, zs)
    v.dirX = l > 0 ? xs / l : 0
    v.dirZ = l > 0 ? zs / l : 0
    v.distance = xd + zd
    if (v.distance < 1) {
      if (xd > zd) { xs = Math.ceil(Math.abs(xs)) * sign(xs); zs = round(zs) }
      else { xs = round(xs); zs = Math.ceil(Math.abs(zs)) * sign(zs) }
    } else {
      xs = round(xs)
      zs = round(zs)
    }
    if (v.state === State.Flee) { xs = -xs; zs = -zs; v.dirX = -v.dirX; v.dirZ = -v.dirZ }
    v.xSpeed = xs
    v.zSpeed = zs
  }

  private villagerDir(v: Villager) {
    const [d] = dirFrom(v.xSpeed, v.zSpeed)
    if (d !== v.anim.dir) v.anim.changeDir(d)
  }

  private villagerState(v: Villager, dt: number) {
    const s = this.W.villager.moveSpeed
    if (v.state === State.Walk || v.state === State.Flee) {
      this.move(v, v.dirX * dt * s, v.dirZ * dt * s, 0.075, MASK_VILLAGER, null)
    } else if (v.state === State.Arrow) {
      const t = v.targetAnimal
      if (!this.validTarget(t)) { this.villagerSetState(v, State.Idle); return }
      if (v.anim.index > v.anim.length - 8) {
        if (!v.hasSpawnedArrow) {
          v.hasSpawnedArrow = true
          const k = this.W.villager.arrowAnticipation * t.moveSpeed * Math.abs(t.xInput + t.zInput)
          const ex = t.x + t.fx * k, ez = t.z + t.fz * k
          this.shootArrow(v, v.x, v.z, ex, ez)
          this.hooks.send({ t: 'a', v: v.idx, sx: v.x, sz: v.z, ex, ez })
        }
      } else v.hasSpawnedArrow = false
      if (v.anim.index >= v.anim.length - 1) {
        this.villagerTarget(v, 0)
        this.villagerSetState(v, State.Idle)
      }
    }
  }

  private villagerCheck(v: Villager) {
    if (v.state === State.Arrow && this.validTarget(v.targetAnimal)) return
    const W = this.W.villager
    let next: State
    if (v.targetIsCorpse && v.targetCorpse && !v.targetCorpse.dead) {
      next = v.distance > 0.25 ? State.Walk : v.distance < 0.25 ? State.Paunch : State.Idle
    } else if (!v.targetIsCorpse && this.validTarget(v.targetAnimal)) {
      const d = v.distance
      next = d < W.arrowMinRange ? State.Flee : d > W.arrowRange ? State.Walk : d < W.arrowRange ? State.Arrow : State.Idle
    } else next = State.Idle
    if (next !== v.state) this.villagerSetState(v, next)
  }

  private updateVillager(v: Villager, dt: number) {
    if (this.isMaster) {
      this.villagerTarget(v, dt)
      this.villagerInput(v)
      this.villagerState(v, dt)
      this.villagerCheck(v)
    } else {
      const k = Math.min(1, dt * 10)
      v.x += (v.tx - v.x) * k
      v.z += (v.tz - v.z) * k
    }
    // UpdateVisuals
    if (v.state === State.Arrow || v.state === State.Idle) v.anim.step(dt)
    else if (v.state === State.Paunch || Math.abs(v.xSpeed) + Math.abs(v.zSpeed) > 0) {
      this.villagerDir(v)
      v.anim.step(dt)
    }
  }

  shootArrow(v: Villager | null, sx: number, sz: number, ex: number, ez: number) {
    const A = this.W.arrow
    const ar = new Arrow(sx, sz, ex, ez)
    ar.dist = Math.max(0.001, Math.hypot(ex - sx, ez - sz))
    const dx = (ex - sx) / ar.dist, dz = (ez - sz) / ar.dist
    let idx = 1 - Math.abs(dx)
    idx *= sign(dz)
    idx = (idx + 1) * 0.5
    const len = A.spriteLength - A.frameSkip
    const si = clamp(round(idx * (A.spriteTotal - 1)), 0, A.spriteTotal - 1) * A.spriteLength
    const shi = clamp(round(idx * (A.shadowTotal - 1)), 0, A.shadowTotal - 1)
    for (let i = 0; i < len; i++) ar.frames.push(A.sprites[si + i + A.frameSkip])
    ar.flip = dx > 0
    ar.fps = Math.max(1, round(A.spriteLength / (ar.dist / A.arrowSpeed)) - A.frameSkip * 2)
    ar.frame = ar.frames[0]
    ar.timer = 1 / ar.fps
    ar.shadow = A.shadows[shi]
    ar.x = sx
    ar.z = sz
    this.arrows.push(ar)
    if (v) {
      const s = this.W.audio.arrows
      this.hooks.sfx(s[rangeI(0, s.length)], v.x, v.z, 1, 1, false)
    }
  }

  private updateArrow(ar: Arrow, dt: number) {
    const A = this.W.arrow
    if (ar.finished) {
      ar.fade -= dt * 0.5
      if (ar.fade <= 0) ar.dead = true
      return
    }
    ar.traveled += dt * A.arrowSpeed
    ar.lerp = clamp01(ar.traveled / ar.dist)
    ar.x = ar.sx + (ar.ex - ar.sx) * ar.lerp
    ar.z = ar.sz + (ar.ez - ar.sz) * ar.lerp
    ar.h = Math.sin(ar.lerp * Math.PI) * (A.spriteHeight + ar.dist * A.distanceHeightIncrease)
    if (ar.playing) {
      if (ar.timer < 0) {
        ar.index++
        if (ar.index >= ar.frames.length) ar.index = 0
        ar.frame = ar.frames[ar.index]
        ar.timer = 1 / ar.fps
      } else ar.timer -= dt
    }
    if (ar.lerp === 1) {
      ar.finished = true
      ar.playing = false
      ar.shadowOn = false
      if (this.isMaster) {
        for (const a of this.animals) {
          if (!a.alive || a.anim.isBird || a.removed || a.spectating) continue
          const hit = 0.1 + Math.max(0.2, a.radius + 0.1)
          if (Math.hypot(a.x - ar.x, a.z - ar.z) > hit) continue
          if (a.kind !== Kind.NPC && (a.invincible || (a.kind === Kind.Local && this.invincibleAll))) continue
          this.callKill(a)
        }
      }
    }
  }

  // ------------------------------------------------------------------ corpses
  spawnCorpse(id: number, x: number, z: number, animal: number, dir: Dir, frame: number, broadcast: boolean) {
    const def = this.W.animals[animal]
    const c = new Corpse(id, x, z, animal, dir, this.W.corpse.frameRate)
    const L = Math.floor(def.decay.length / 5)
    let off = 0
    if (dir === Dir.N) off = L * 4
    else if (dir === Dir.S) off = 0
    else if (dir === Dir.E || dir === Dir.W) { off = L * 2; c.flip = dir === Dir.E }
    else if (dir === Dir.NW || dir === Dir.NE) { off = L * 3; c.flip = dir === Dir.NE }
    else { off = L; c.flip = dir === Dir.SE }
    c.frames = def.decay.slice(off, off + L)
    c.index = Math.min(frame, Math.max(0, c.frames.length - 1))
    c.frame = c.frames[c.index] ?? -1
    c.timer = 1 / c.fps
    this.corpses.set(id, c)
    this.nextCorpseId = Math.max(this.nextCorpseId, id + 1)
    if (broadcast) this.hooks.send({ t: 'o', id, a: animal, d: dir, f: frame, x, z })
    return c
  }
  paunch(c: Corpse) {
    c.fps *= 20
    c.timer = 1 / c.fps
  }
  private updateCorpse(c: Corpse, dt: number) {
    if (c.timer < 0) {
      c.index++
      if (c.index < c.frames.length) c.frame = c.frames[c.index]
      else if (this.isMaster) {
        c.dead = true
        this.hooks.send({ t: 'O', id: c.id })
      } else c.index = c.frames.length - 1
      c.timer = 1 / c.fps
    } else c.timer -= dt
  }

  // ------------------------------------------------------------------ smoke
  spawnSmoke(a: Animal, blood: boolean) {
    this.smokes.push(new Smoke(a.x + a.ox, a.oy, a.z + a.oz, blood))
  }

  private sfxAt(a: Animal, name: string | null, vol: number) {
    if (!name || a.spectating) return
    this.hooks.sfx(name, a.x, a.z, vol, 0.25, true)
  }

  // ------------------------------------------------------------------ main update
  update(dt: number) {
    this.time += dt
    this.minChange -= dt
    if (this.isMaster) for (const h of this.herds) h.update(this.time)
    this.buildGrid()
    for (let i = 0; i < this.animals.length; i++) {
      const a = this.animals[i]
      this.updateAnimal(a, dt)
      if (a.removed) i--
    }
    for (const v of this.villagers) this.updateVillager(v, dt)
    for (const ar of this.arrows) this.updateArrow(ar, dt)
    if (this.arrows.some((a) => a.dead)) this.arrows = this.arrows.filter((a) => !a.dead)
    for (const c of this.corpses.values()) {
      this.updateCorpse(c, dt)
      if (c.dead) this.corpses.delete(c.id)
    }
    const sm = this.W.smoke
    for (const s of this.smokes) {
      s.timer -= dt
      if (s.timer < 0) {
        s.index++
        if (s.index >= sm.sprites.length) s.dead = true
        s.timer = 1 / sm.fps
      }
    }
    if (this.smokes.some((s) => s.dead)) this.smokes = this.smokes.filter((s) => !s.dead)
    this.updateCamera(dt)
    this.netTick(dt)
  }

  updateCamera(dt: number) {
    const c = this.cam
    const a = this.local
    if (c.locked) return
    if (c.travelT > 0) {
      c.travelT = Math.max(0, c.travelT - dt)
      const k = 1 - c.travelT / this.travelDuration
      c.x = c.fromX + (a.x - c.fromX) * k
      c.z = c.fromZ + (a.z - c.fromZ) * k
      c.ortho = c.fromO + (this.fovOf(a) - c.fromO) * k
      c.zoomT = 0
      return
    }
    if (a.spectating) return
    const dx = a.x - c.x, dz = a.z - c.z
    const d = Math.hypot(dx, dz)
    const step = d * dt * this.W.camera.moveSpeed
    if (d <= step || d < 1e-6) { c.x = a.x; c.z = a.z } else { c.x += (dx / d) * step; c.z += (dz / d) * step }
    const target = this.fovOf(a)
    if (c.zoomT > 0) {
      // switching animal: fast linear zoom to the new animal's field of view
      c.zoomT = Math.max(0, c.zoomT - dt)
      c.ortho = c.zoomFrom + (target - c.zoomFrom) * (1 - c.zoomT / this.travelDuration)
    } else c.ortho = target
  }

  // ------------------------------------------------------------------ networking
  private netTick(dt: number) {
    this.sendStateT -= dt
    if (this.sendStateT < 0) {
      this.sendStateT = 1 / 15
      const a = this.local
      this.hooks.send({ t: 's', x: r3(a.x), z: r3(a.z), xi: a.xInput, zi: a.zInput })
    }
    if (!this.isMaster) return
    this.sendHerdT -= dt
    if (this.sendHerdT < 0) {
      this.sendHerdT = 1
      this.hooks.send({ t: 'h', c: this.herds.flatMap((h) => [r3(h.cx), r3(h.cz)]) })
    }
    this.sendVillT -= dt
    if (this.sendVillT < 0) {
      this.sendVillT = 0.1
      this.hooks.send({ t: 'v', v: this.villagers.flatMap((v) => [r3(v.x), r3(v.z), v.state, v.xSpeed, v.zSpeed]) })
    }
  }

  infoMsg(): NetMsg {
    const a = this.local
    return { t: 'i', n: a.name, a: a.spectating ? SPECTATE : a.animal, x: r3(a.x), z: r3(a.z), al: a.alive ? 1 : 0, inv: a.invincible ? 1 : 0, j: this.joinedAt }
  }

  syncMsg(): NetMsg {
    return {
      t: 'Y',
      npcs: [...this.npcs.values()].filter((a) => a.alive).map((a) => [a.id, a.animal, a.herd?.idx ?? -1, r3(a.x), r3(a.z)]),
      corpses: [...this.corpses.values()].map((c) => [c.id, c.animal, c.dir, c.index, r3(c.x), r3(c.z), c.fps]),
      herds: this.herds.flatMap((h) => [r3(h.cx), r3(h.cz)]),
      nn: this.nextNpcId,
      nc: this.nextCorpseId,
      vs: this.villagers.flatMap((v) => [r3(v.x), r3(v.z), v.state]),
    }
  }

  addRemote(peer: string): Animal {
    let a = this.players.get(peer)
    if (a) return a
    a = new Animal(peer, Kind.Remote)
    a.name = ''
    this.players.set(peer, a)
    this.addAnimal(a)
    this.changeAnimal(a, DEER, false, false)
    a.invincible = true
    return a
  }

  removeRemote(peer: string) {
    const a = this.players.get(peer)
    if (!a) return
    this.spawnSmoke(a, false)
    a.removed = true
    this.players.delete(peer)
    const i = this.animals.indexOf(a)
    if (i >= 0) this.animals.splice(i, 1)
  }

  /** recompute master: the earliest joiner among everyone we know */
  electMaster() {
    let best = this.joinedAt
    for (const a of this.players.values()) if (a.kind === Kind.Remote && a.joinedAt && a.joinedAt < best) best = a.joinedAt
    const was = this.isMaster
    this.isMaster = best === this.joinedAt
    return { was, now: this.isMaster }
  }

  masterPeer(): string | null {
    let best = this.joinedAt
    let id: string | null = null
    for (const [pid, a] of this.players) if (a.kind === Kind.Remote && a.joinedAt && a.joinedAt < best) { best = a.joinedAt; id = pid }
    return id
  }

  onNet(peer: string, m: NetMsg) {
    const num = (k: string) => m[k] as number
    switch (m.t) {
      case 'i': {
        const a = this.addRemote(peer)
        const first = !a.joinedAt
        a.name = String(m.n || '').slice(0, 24)
        a.joinedAt = num('j')
        a.invincible = !!m.inv
        const spec = num('a') === SPECTATE
        this.setSpectating(a, spec)
        if (!spec && a.animal !== num('a')) this.changeAnimal(a, num('a'), false, false)
        this.teleport(a, num('x'), num('z'))
        if (!spec && !m.al && a.alive) this.kill(a)
        if (!spec && m.al && !a.alive) this.respawn(a, num('a'), num('x'), num('z'), false)
        this.hooks.onAnimalChanged(a)
        if (first) this.hooks.toast(`${a.name || 'An animal'} joined.`)
        const { was, now } = this.electMaster()
        if (was && !now) this.hooks.send({ t: 'S' }, this.masterPeer() ?? undefined)
        break
      }
      case 's': {
        const a = this.players.get(peer)
        if (!a) return
        a.tx = num('x')
        a.tz = num('z')
        a.xInput = num('xi')
        a.zInput = num('zi')
        break
      }
      case 'c': {
        const a = this.players.get(peer)
        if (!a) return
        if (num('a') === SPECTATE) { this.spawnSmoke(a, false); this.setSpectating(a, true); break }
        if (a.spectating) { this.setSpectating(a, false); this.teleport(a, num('x'), num('z')) }
        this.changeAnimal(a, num('a'), true, false)
        if (m.tp) { this.spawnSmoke(a, false); this.teleport(a, num('x'), num('z')); this.spawnSmoke(a, false) }
        break
      }
      case 'k': {
        const a = m.p !== undefined ? (m.p === this.selfId ? this.local : this.players.get(String(m.p))) : this.npcs.get(num('id'))
        if (a) this.applyKill(a, num('x'), num('z'))
        break
      }
      case 'r': {
        const a = this.players.get(peer)
        if (a) this.respawn(a, num('a'), num('x'), num('z'))
        break
      }
      case 'm': {
        const a = this.players.get(peer)
        if (a) this.addChat(a, String(m.m).slice(0, 140))
        break
      }
      case 'I': {
        const a = this.players.get(peer)
        if (a) a.invincible = !!m.v
        break
      }
      case 'h': {
        if (this.isMaster) return
        const c = m.c as number[]
        this.herds.forEach((h, i) => { h.cx = c[i * 2] ?? h.cx; h.cz = c[i * 2 + 1] ?? h.cz })
        break
      }
      case 'n': {
        if (this.npcs.has(num('id'))) return
        this.spawnNpc(num('id'), num('a'), num('h'), num('x'), num('z'), false)
        this.nextNpcId = Math.max(this.nextNpcId, num('id') + 1)
        break
      }
      case 'd': {
        const a = this.npcs.get(num('id'))
        if (a) this.removeNpc(a)
        break
      }
      case 'v': {
        if (this.isMaster) return
        const v = m.v as number[]
        this.villagers.forEach((vl, i) => {
          const o = i * 5
          if (v[o] === undefined) return
          vl.tx = v[o]
          vl.tz = v[o + 1]
          if (v[o + 2] !== vl.state) this.villagerSetState(vl, v[o + 2] as State)
          vl.xSpeed = v[o + 3]
          vl.zSpeed = v[o + 4]
        })
        break
      }
      case 'a': {
        const v = this.villagers[num('v')] ?? null
        this.shootArrow(v, num('sx'), num('sz'), num('ex'), num('ez'))
        break
      }
      case 'o': {
        if (!this.corpses.has(num('id'))) this.spawnCorpse(num('id'), num('x'), num('z'), num('a'), num('d') as Dir, num('f'), false)
        break
      }
      case 'O': {
        const c = this.corpses.get(num('id'))
        if (c) { c.dead = true; this.corpses.delete(c.id) }
        break
      }
      case 'p': {
        const c = this.corpses.get(num('id'))
        if (c) this.paunch(c)
        break
      }
      case 'S': {
        if (this.isMaster) this.hooks.send(this.syncMsg(), peer)
        break
      }
      case 'Y': {
        if (this.isMaster) return
        // adopt the master's world: NPCs, corpses, herd centers, villagers
        for (const a of [...this.npcs.values()]) this.removeNpc(a)
        for (const h of this.herds) { h.members.clear(); h.size = 0 }
        for (const n of m.npcs as number[][]) this.spawnNpc(n[0], n[1], n[2], n[3], n[4], false)
        this.corpses.clear()
        for (const c of m.corpses as number[][]) {
          const cc = this.spawnCorpse(c[0], c[4], c[5], c[1], c[2] as Dir, c[3], false)
          cc.fps = c[6]
        }
        const hc = m.herds as number[]
        this.herds.forEach((h, i) => { h.cx = hc[i * 2]; h.cz = hc[i * 2 + 1] })
        // herd sizes reflect the original map so respawns behave once we become master
        for (const h of this.herds) h.size = Math.max(h.size, h.def.animals.length)
        this.nextNpcId = num('nn')
        this.nextCorpseId = num('nc')
        const vs = m.vs as number[]
        this.villagers.forEach((v, i) => { v.x = v.tx = vs[i * 3]; v.z = v.tz = vs[i * 3 + 1]; this.villagerSetState(v, vs[i * 3 + 2] as State) })
        break
      }
    }
  }

  setSelfId(id: string) {
    this.players.delete(this.selfId)
    this.selfId = id
    this.local.id = id
    this.players.set(id, this.local)
  }

  /** a peer connected: tell them about us (CallSendInfoRPC(newPlayer)) */
  onPeerJoin(peer: string) {
    this.hooks.send(this.infoMsg(), peer)
  }

  onPeerLeave(peer: string) {
    const a = this.players.get(peer)
    if (a) this.hooks.toast(`${a.name || 'An animal'} left.`)
    this.removeRemote(peer)
    const { was, now } = this.electMaster()
    if (!was && now) {
      // took over the simulation; keep herd sizes sensible
      for (const h of this.herds) h.size = Math.max(h.size, h.members.size)
    }
  }

  /** debug: kill self (Q with ?debug) */
  debugKillSelf() {
    if (this.debug && this.local.alive) this.callKill(this.local)
  }
}

const r3 = (v: number) => Math.round(v * 1000) / 1000
