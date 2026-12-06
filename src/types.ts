// Shapes of public/a/world.json (produced by tools/pack.py)

/** [page, px, py, w, h, x0, y0, x1, y1] — atlas rect in pixels + local quad bounds in world units (y up). */
export type Frame = [number, number, number, number, number, number, number, number, number]

export interface StaticSprite {
  f: number
  /** view-space quad: origin, edge x, edge y */
  q: [number, number, number, number, number, number]
  z: number
  o: number
  l: number
  fx?: 1
  fy?: 1
  c?: [number, number, number, number]
  seq?: number[]
  fps?: number
  /** pivot (view) + local x axis + local y axis (view units per world unit) */
  ax?: [number, number, number, number, number, number]
}

export type Collider =
  | { k: 'c'; x: number; z: number; r: number; m: number }
  | { k: 's'; ax: number; az: number; bx: number; bz: number; r: number; m: number }
  | { k: 'b'; x: number; z: number; ux: number; uz: number; vx: number; vz: number; m: number }

export interface HerdDef {
  name: string
  type: number
  moveSpeed: number
  distance: number
  radius: number
  x: number
  z: number
  animals: { a: number; x: number; z: number }[]
}

export interface TerrainDef {
  name: string
  pos: [number, number, number]
  size: [number, number]
  q: [number, number, number, number, number, number]
  ctrl: number
  nctrl: number
  layers: number[]
}

export interface LayerDef {
  tile: [number, number]
  mean: [number, number, number]
  used: boolean
  file?: string
  small?: string
}

export interface AnimalDef {
  name: string
  speed: number
  moveLength: number
  turnChance: number
  moveChance: number
  idle: number
  bird: number
  big: number
  shadowOffset: [number, number, number]
  fps: number
  fov: number
  audioScale: number
  sprites: number[]
  death: number[]
  decay: number[]
  deathSound: string | null
  respawnSound: string | null
}

export interface VillagerStateDef {
  name: string
  sprites: number[]
  fps: number
  shadowOffset: [number, number, number]
  bird: number
}

export interface WorldData {
  camera: {
    right: number[]
    up: number[]
    fwd: number[]
    ortho: number
    rig: number[]
    moveSpeed: number
    fov: number
    fovMultiple: number
    fovMoveSpeed: number
  }
  pages: number
  pageBand: number[]
  frames: Frame[]
  statics: StaticSprite[]
  borders: number[][]
  frameOverlay: number[]
  panels: { x0: number; x1: number; y0: number; y1: number; u0: number; u1: number; hx0?: number; hx1?: number; hy0?: number; hy1?: number }[]
  colliders: Collider[]
  herds: HerdDef[]
  villagers: { x: number; z: number }[]
  terrains: TerrainDef[]
  ctrlSize: number
  ctrlSlices: number
  layers: LayerDef[]
  animals: AnimalDef[]
  villagerStates: VillagerStateDef[]
  arrow: {
    frameSkip: number
    arrowSpeed: number
    spriteHeight: number
    distanceHeightIncrease: number
    spriteTotal: number
    spriteLength: number
    shadowTotal: number
    sprites: number[]
    shadows: number[]
  }
  smoke: { sprites: number[]; fps: number }
  corpse: { frameRate: number }
  villager: { arrowRange: number; arrowMinRange: number; arrowAnticipation: number; moveSpeed: number }
  player: { moveSpeed: number; minSound: number; maxSound: number }
  audio: { spawn: string; arrows: string[]; birds: string[]; chat: string; ost: string }
}

export enum Dir { N, S, E, W, NE, NW, SE, SW }

export const ANIMAL_COUNT = 18
export const VILLAGER_ANIMAL = 17
export const DEER = 13
/** cycle slot after the last animal: no animal, the camera frames the whole painting */
export const SPECTATE = ANIMAL_COUNT
