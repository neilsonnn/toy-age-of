// Minimal WebGL2 renderer: one instanced draw for every sprite (texture array atlas),
// a splat-blended terrain pass and an overlay pass for the painting frame.

import type { TerrainDef, WorldData } from './types'

export const PAGE = 1024
/** floats per sprite instance (last word is packed RGBA8 color) */
export const STRIDE = 13

const SPRITE_VS = `#version 300 es
precision highp float;
layout(location=0) in vec4 a0;
layout(location=1) in vec4 a1;
layout(location=2) in vec4 a2;
layout(location=3) in vec4 a3;
uniform vec4 u_cam;
out vec3 v_uv;
out vec4 v_col;
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 p = a0.xy + c.x * a0.zw + c.y * a1.xy;
  gl_Position = vec4((p - u_cam.xy) * u_cam.zw, 0.0, 1.0);
  v_uv = vec3(mix(a2.xy, a2.zw, c), a1.z);
  v_col = vec4(a3.rgb * a3.a, a3.a);
}`

const SPRITE_FS = `#version 300 es
precision mediump float;
precision mediump sampler2DArray;
uniform sampler2DArray u_tex;
in vec3 v_uv;
in vec4 v_col;
out vec4 o;
void main() { o = texture(u_tex, v_uv) * v_col; }`

const OVERLAY_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform float u_solid;
in vec3 v_uv;
in vec4 v_col;
out vec4 o;
void main() { o = u_solid > 0.5 ? v_col : texture(u_tex, v_uv.xy) * v_col; }`

const TERRAIN_VS = `#version 300 es
precision highp float;
uniform vec4 u_cam;
uniform vec2 u_o, u_ex, u_ey;
out vec2 v_t;
void main() {
  vec2 c = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
  vec2 p = u_o + c.x * u_ex + c.y * u_ey;
  gl_Position = vec4((p - u_cam.xy) * u_cam.zw, 0.0, 1.0);
  v_t = c;
}`

const TERRAIN_FS = `#version 300 es
precision highp float;
precision mediump sampler2DArray;
uniform sampler2DArray u_ctrl;
uniform sampler2DArray u_layers;
uniform float u_ctrlBase;
uniform int u_nctrl;
uniform float u_map[12];
uniform vec2 u_tile[16];
uniform vec3 u_mean[16];
uniform float u_loaded[16];
uniform vec2 u_size;
in vec2 v_t;
out vec4 o;
void main() {
  vec2 cuv = vec2(v_t.x, 1.0 - v_t.y);
  vec2 local = v_t * u_size;
  vec2 dx = dFdx(local), dy = dFdy(local);
  vec3 col = vec3(0.0);
  float wsum = 0.0;
  for (int s = 0; s < 4; s++) {
    if (s >= u_nctrl) break;
    vec3 w = texture(u_ctrl, vec3(cuv, u_ctrlBase + float(s))).rgb;
    for (int c = 0; c < 3; c++) {
      float wi = w[c];
      int li = int(u_map[s * 3 + c]);
      if (wi > 0.004 && li >= 0) {
        vec2 tile = u_tile[li];
        vec3 tc = u_loaded[li] > 0.5
          ? textureGrad(u_layers, vec3(local / tile, float(li)), dx / tile, dy / tile).rgb
          : u_mean[li];
        col += wi * tc;
        wsum += wi;
      }
    }
  }
  o = vec4(col / max(wsum, 0.001), 1.0);
}`

function compile(gl: WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram()!
  for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
    const s = gl.createShader(type)!
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || 'shader')
    gl.attachShader(p, s)
  }
  gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p) || 'link')
  return p
}

type Uniforms = Record<string, WebGLUniformLocation | null>
function uniforms(gl: WebGL2RenderingContext, p: WebGLProgram, names: string[]): Uniforms {
  const u: Uniforms = {}
  for (const n of names) u[n] = gl.getUniformLocation(p, n)
  return u
}

export type Bitmap = ImageBitmap | HTMLImageElement | HTMLCanvasElement

export class Renderer {
  gl: WebGL2RenderingContext
  canvas: HTMLCanvasElement
  private sprite: WebGLProgram
  private overlay: WebGLProgram
  private terrain: WebGLProgram
  private su: Uniforms
  private ou: Uniforms
  private tu: Uniforms
  private vao: WebGLVertexArrayObject
  private buf: WebGLBuffer
  private atlas: WebGLTexture
  private ctrl: WebGLTexture | null = null
  private layers: WebGLTexture | null = null
  private frameTex: WebGLTexture | null = null
  pageLoaded: Uint8Array
  layerLoaded = new Float32Array(16)
  private mipDirty = false
  private layerMipDirty = false
  /** camera: center (view space) + half extents */
  cx = 0
  cy = 0
  hw = 1
  hh = 1
  bg: [number, number, number] = [1, 1, 1]
  borderColor: [number, number, number] = [1, 1, 1]
  private world: WorldData

  constructor(canvas: HTMLCanvasElement, world: WorldData) {
    this.canvas = canvas
    this.world = world
    const gl = canvas.getContext('webgl2', {
      antialias: false, alpha: false, depth: false, stencil: false, premultipliedAlpha: true,
      powerPreference: 'high-performance', preserveDrawingBuffer: false,
    })
    if (!gl) throw new Error('WebGL2 not available')
    this.gl = gl
    this.sprite = compile(gl, SPRITE_VS, SPRITE_FS)
    this.overlay = compile(gl, SPRITE_VS, OVERLAY_FS)
    this.terrain = compile(gl, TERRAIN_VS, TERRAIN_FS)
    this.su = uniforms(gl, this.sprite, ['u_cam', 'u_tex'])
    this.ou = uniforms(gl, this.overlay, ['u_cam', 'u_tex', 'u_solid'])
    this.tu = uniforms(gl, this.terrain, ['u_cam', 'u_o', 'u_ex', 'u_ey', 'u_ctrl', 'u_layers', 'u_ctrlBase', 'u_nctrl',
      'u_map', 'u_tile', 'u_mean', 'u_loaded', 'u_size'])

    this.vao = gl.createVertexArray()!
    gl.bindVertexArray(this.vao)
    this.buf = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf)
    gl.bufferData(gl.ARRAY_BUFFER, 4096 * STRIDE * 4, gl.DYNAMIC_DRAW)
    const B = STRIDE * 4
    for (let i = 0; i < 3; i++) {
      gl.enableVertexAttribArray(i)
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, B, i * 16)
      gl.vertexAttribDivisor(i, 1)
    }
    gl.enableVertexAttribArray(3)
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, B, 48)
    gl.vertexAttribDivisor(3, 1)
    gl.bindVertexArray(null)

    this.pageLoaded = new Uint8Array(world.pages)
    this.atlas = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 4, gl.RGBA8, PAGE, PAGE, world.pages)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAX_LEVEL, 3)
    // clear all pages to transparent so unloaded pages sample nothing
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA)
  }

  setPage(i: number, img: Bitmap) {
    const gl = this.gl
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !(img instanceof ImageBitmap))
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, PAGE, PAGE, 1, gl.RGBA, gl.UNSIGNED_BYTE, img as TexImageSource)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    this.pageLoaded[i] = 1
    this.mipDirty = true
  }

  setCtrl(img: Bitmap) {
    const gl = this.gl
    const s = this.world.ctrlSize
    const n = this.world.ctrlSlices
    this.ctrl = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.ctrl)
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, s, s, n)
    // slices are stacked vertically in the source image
    const c = document.createElement('canvas')
    c.width = s
    c.height = s * n
    const ctx = c.getContext('2d', { willReadFrequently: true })!
    ctx.drawImage(img as CanvasImageSource, 0, 0)
    const data = ctx.getImageData(0, 0, s, s * n).data
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, 0, s, s, n, gl.RGBA, gl.UNSIGNED_BYTE, data)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  setLayer(i: number, img: Bitmap) {
    const gl = this.gl
    if (!this.layers) {
      this.layers = gl.createTexture()!
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.layers)
      gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 10, gl.RGBA8, 512, 512, Math.max(1, this.world.layers.length))
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.REPEAT)
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.REPEAT)
    }
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.layers)
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, 512, 512, 1, gl.RGBA, gl.UNSIGNED_BYTE, img as TexImageSource)
    this.layerLoaded[i] = 1
    this.layerMipDirty = true
  }

  setFrame(img: Bitmap) {
    const gl = this.gl
    this.frameTex = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, this.frameTex)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !(img instanceof ImageBitmap))
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img as TexImageSource)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  resize(w: number, h: number) {
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w
      this.canvas.height = h
    }
  }

  private camUniform(loc: WebGLUniformLocation | null) {
    this.gl.uniform4f(loc, this.cx, this.cy, 1 / this.hw, 1 / this.hh)
  }

  begin() {
    const gl = this.gl
    if (this.mipDirty) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas)
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY)
      this.mipDirty = false
    }
    if (this.layerMipDirty && this.layers) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.layers)
      gl.generateMipmap(gl.TEXTURE_2D_ARRAY)
      this.layerMipDirty = false
    }
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.clearColor(this.bg[0], this.bg[1], this.bg[2], 1)
    gl.clear(gl.COLOR_BUFFER_BIT)
  }

  drawTerrains(terrains: TerrainDef[]) {
    if (!this.ctrl) return
    const gl = this.gl
    const W = this.world
    gl.disable(gl.BLEND)
    gl.useProgram(this.terrain)
    gl.bindVertexArray(null)
    this.camUniform(this.tu.u_cam)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.ctrl)
    gl.uniform1i(this.tu.u_ctrl, 0)
    gl.activeTexture(gl.TEXTURE1)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.layers)
    gl.uniform1i(this.tu.u_layers, 1)
    gl.activeTexture(gl.TEXTURE0)
    const tile = new Float32Array(32)
    const mean = new Float32Array(48)
    W.layers.forEach((L, i) => {
      tile[i * 2] = L.tile[0]
      tile[i * 2 + 1] = L.tile[1]
      mean.set(L.mean, i * 3)
    })
    gl.uniform2fv(this.tu.u_tile, tile)
    gl.uniform3fv(this.tu.u_mean, mean)
    gl.uniform1fv(this.tu.u_loaded, this.layers ? this.layerLoaded : new Float32Array(16))
    for (const t of terrains) {
      const q = t.q
      // cull
      const minx = Math.min(q[0], q[0] + q[2], q[0] + q[4], q[0] + q[2] + q[4])
      const maxx = Math.max(q[0], q[0] + q[2], q[0] + q[4], q[0] + q[2] + q[4])
      const miny = Math.min(q[1], q[1] + q[3], q[1] + q[5], q[1] + q[3] + q[5])
      const maxy = Math.max(q[1], q[1] + q[3], q[1] + q[5], q[1] + q[3] + q[5])
      if (maxx < this.cx - this.hw || minx > this.cx + this.hw || maxy < this.cy - this.hh || miny > this.cy + this.hh) continue
      gl.uniform2f(this.tu.u_o, q[0], q[1])
      gl.uniform2f(this.tu.u_ex, q[2], q[3])
      gl.uniform2f(this.tu.u_ey, q[4], q[5])
      gl.uniform1f(this.tu.u_ctrlBase, t.ctrl)
      gl.uniform1i(this.tu.u_nctrl, t.nctrl)
      gl.uniform1fv(this.tu.u_map, t.layers)
      gl.uniform2f(this.tu.u_size, t.size[0], t.size[1])
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }
  }

  drawSprites(data: Float32Array, count: number) {
    if (!count) return
    const gl = this.gl
    gl.enable(gl.BLEND)
    gl.useProgram(this.sprite)
    this.camUniform(this.su.u_cam)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.atlas)
    gl.uniform1i(this.su.u_tex, 0)
    gl.bindVertexArray(this.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf)
    this.ensure(count)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, count * STRIDE)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count)
    gl.bindVertexArray(null)
  }

  private cap = 4096
  private ensure(count: number) {
    if (count <= this.cap) return
    while (this.cap < count) this.cap *= 2
    this.gl.bufferData(this.gl.ARRAY_BUFFER, this.cap * STRIDE * 4, this.gl.DYNAMIC_DRAW)
  }

  private ov = new Float32Array(STRIDE * 32)
  private ovU = new Uint32Array(this.ov.buffer)
  /** painting frame + white borders (sorting order 500, always on top) */
  drawOverlay(borders: number[][], frameQuad: number[] | null) {
    const gl = this.gl
    gl.enable(gl.BLEND)
    gl.useProgram(this.overlay)
    this.camUniform(this.ou.u_cam)
    gl.bindVertexArray(this.vao)
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf)
    const [r, g, b] = this.borderColor
    const col = packColor(r, g, b, 1)
    let n = 0
    for (const q of borders) {
      const o = n * STRIDE
      this.ov[o] = q[0]; this.ov[o + 1] = q[1]; this.ov[o + 2] = q[2]; this.ov[o + 3] = q[3]
      this.ov[o + 4] = q[4]; this.ov[o + 5] = q[5]; this.ov[o + 6] = 0; this.ov[o + 7] = 0
      this.ov[o + 8] = 0; this.ov[o + 9] = 0; this.ov[o + 10] = 1; this.ov[o + 11] = 1
      this.ovU[o + 12] = col
      n++
    }
    gl.uniform1f(this.ou.u_solid, 1)
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.ov, 0, n * STRIDE)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n)
    if (frameQuad && this.frameTex) {
      const q = frameQuad
      const o = 0
      this.ov[o] = q[0]; this.ov[o + 1] = q[1]; this.ov[o + 2] = q[2]; this.ov[o + 3] = q[3]
      this.ov[o + 4] = q[4]; this.ov[o + 5] = q[5]; this.ov[o + 6] = 0; this.ov[o + 7] = 0
      this.ov[o + 8] = 0; this.ov[o + 9] = 1; this.ov[o + 10] = 1; this.ov[o + 11] = 0
      this.ovU[o + 12] = packColor(1, 1, 1, 1)
      gl.uniform1f(this.ou.u_solid, 0)
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.frameTex)
      gl.uniform1i(this.ou.u_tex, 0)
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.ov, 0, STRIDE)
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1)
    }
    gl.bindVertexArray(null)
  }
}

const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1
export function packColor(r: number, g: number, b: number, a: number): number {
  const R = Math.max(0, Math.min(255, Math.round(r * 255)))
  const G = Math.max(0, Math.min(255, Math.round(g * 255)))
  const B = Math.max(0, Math.min(255, Math.round(b * 255)))
  const A = Math.max(0, Math.min(255, Math.round(a * 255)))
  return littleEndian ? ((A << 24) | (B << 16) | (G << 8) | R) >>> 0 : ((R << 24) | (G << 16) | (B << 8) | A) >>> 0
}
