/**
 * The warp blit: draws a gridX×gridY mesh that samples the previous frame at
 * per-vertex warped UVs (computeWarpUV) and multiplies by decay. This is the
 * "WarpedBlit_NoShaders" pass - the feedback warp that defines a preset's motion.
 *
 * Coordinate note: warp.ts produces D3D-oriented UVs (v=0 at top). GL textures
 * have v=0 at the bottom, so the fragment shader samples (u, 1-v) to keep the
 * feedback self-consistent. The composite then needs no flip.
 */

import { bindTexture2D, Program } from "./gl.ts";
import {
  computeWarpUVInto,
  vertexRadAng,
  warpCoefficients,
  type Aspect,
  type UV,
  type WarpFrame,
  type WarpParams,
} from "./warp.ts";
import type { VarPool } from "../eel/varpool.ts";
import type { ShaderFrameState } from "../shader/bindUniforms.ts";
import type { PresetShader } from "../shader/PresetShaders.ts";
import type { CompiledPreset } from "../preset/CompiledPreset.ts";
import { tunables } from "../config.ts";

const VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aPos;
layout(location=1) in vec2 aUv;
out vec2 vUv;
void main() {
  vUv = aUv;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uPrev;
uniform float uDecay;
void main() {
  vec3 c = texture(uPrev, vec2(vUv.x, 1.0 - vUv.y)).rgb;
  // MilkDrop's feedback surfaces are fixed-point and clamp at 1.0 each frame.
  // Our RGBA16F buffer must clamp explicitly or additive energy blows out.
  fragColor = vec4(clamp(c * uDecay, 0.0, 1.0), 1.0);
}`;

/**
 * Per-pixel variables the driver seeds before each vertex and reads back after.
 * Indices 0-3 are the per-vertex inputs (`x`, `y`, `rad`, `ang`); 4-13 are the
 * motion parameters, in {@link WarpParams} field order. `computeGeometry`
 * destructures the resolved slots positionally, so the order is load-bearing.
 */
const PP_VARS = [
  "x",
  "y",
  "rad",
  "ang",
  "zoom",
  "zoomexp",
  "rot",
  "warp",
  "cx",
  "cy",
  "dx",
  "dy",
  "sx",
  "sy",
] as const;

/** The warp-feedback mesh; optionally driven by a transpiled warp shader. */
export class WarpMesh {
  private gl: WebGL2RenderingContext;
  /** Mesh cell count along X (vertices = gridX + 1). */
  readonly gridX: number;
  /** Mesh cell count along Y (vertices = gridY + 1). */
  readonly gridY: number;

  private prog: Program;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private ibo: WebGLBuffer;
  private indexCount: number;

  // interleaved [nx, ny, u, v] per vertex
  private data: Float32Array;
  private nx: Float32Array;
  private ny: Float32Array;
  private rad: Float32Array;
  // per-vertex polar angle: static for a given aspect, so cached with `rad`
  private ang: Float64Array;

  // optional warp shader (transpiled preset warp shader). Shared: not owned
  private warpShader: PresetShader | null = null;

  // Per-vertex scratch, reused across every vertex of every frame. The driver
  // below runs (gridX+1)*(gridY+1) ≈ 1.8k times a frame, so it allocates
  // nothing per vertex and touches the per_pixel variable pool by slot index
  // rather than by name (see `ppSlots`).
  private scratch: WarpParams = {
    zoom: 1,
    zoomExp: 1,
    rot: 0,
    warp: 1,
    cx: 0.5,
    cy: 0.5,
    dx: 0,
    dy: 0,
    sx: 1,
    sy: 1,
  };
  private uv: UV = { u: 0, v: 0 };
  // slot indices of PP_VARS in the per_pixel pool, cached per pool identity
  private ppSlots: Int32Array | null = null;
  private ppSlotsFor: VarPool | null = null;

  /**
   * Build the warp mesh and its GL buffers. Grid density defaults to
   * `config.tunables` (original default 48×36, plugin.cpp:952).
   */
  constructor(
    gl: WebGL2RenderingContext,
    gridX = tunables.meshGridX,
    gridY = tunables.meshGridY,
  ) {
    this.gl = gl;
    this.gridX = gridX;
    this.gridY = gridY;

    const vcount = (gridX + 1) * (gridY + 1);
    this.data = new Float32Array(vcount * 4);
    this.nx = new Float32Array(vcount);
    this.ny = new Float32Array(vcount);
    this.rad = new Float32Array(vcount);
    this.ang = new Float64Array(vcount);

    this.prog = Program.link(gl, VS, FS);

    this.vao = gl.createVertexArray()!;
    this.vbo = gl.createBuffer()!;
    this.ibo = gl.createBuffer()!;

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);

    const indices = this.buildIndices();
    this.indexCount = indices.length;
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
  }

  /**
   * Install a linked warp shader (or clear it with null). The shader is
   * shared, so the caller keeps ownership and releases it.
   */
  setWarpShader(shader: PresetShader | null): void {
    this.warpShader = shader;
  }

  /** Whether a transpiled warp shader is currently installed. */
  get hasWarpShader(): boolean {
    return this.warpShader !== null;
  }

  /**
   * Interleaved per-vertex data `[nx, ny, u, v]`, rows of `gridX + 1` vertices
   * with row 0 at clip y = -1. The UVs are the warp sample coordinates from the
   * most recent {@link render} - what the motion vectors reverse-propagate
   * through (the original reads `m_verts` the same one-frame-stale way).
   */
  get vertexData(): Float32Array {
    return this.data;
  }

  /** Recompute static base positions / rad for the current aspect. */
  rebuild(aspect: Aspect): void {
    let n = 0;
    for (let y = 0; y <= this.gridY; y++) {
      for (let x = 0; x <= this.gridX; x++) {
        const nx = (x / this.gridX) * 2 - 1;
        const ny = (y / this.gridY) * 2 - 1;
        this.nx[n] = nx;
        this.ny[n] = ny;
        const polar = vertexRadAng(nx, ny, aspect);
        this.rad[n] = polar.rad;
        this.ang[n] = polar.ang;
        this.data[n * 4] = nx;
        this.data[n * 4 + 1] = ny;
        // identity warp UVs (D3D-oriented, like computeWarpUV output) so the
        // motion vectors see a sane field before the first warp pass runs
        this.data[n * 4 + 2] = (nx + 1) / 2;
        this.data[n * 4 + 3] = (1 - ny) / 2;
        n++;
      }
    }
  }

  /**
   * Run per_pixel per vertex, compute warped UVs, and draw into the bound FBO,
   * sampling `sourceTex` (the previous frame) scaled by `decay`.
   */
  render(
    preset: CompiledPreset,
    motion: WarpParams,
    warpFrameInputs: {
      time: number;
      warpAnimSpeed: number;
      warpScale: number;
      texSizeX: number;
      texSizeY: number;
    },
    aspect: Aspect,
    sourceTex: WebGLTexture,
    decay: number,
    shaderState?: ShaderFrameState,
  ): void {
    const gl = this.gl;
    this.computeGeometry(preset, motion, warpFrameInputs, aspect);

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data);
    gl.disable(gl.BLEND);

    if (this.warpShader && shaderState) {
      this.warpShader.program.use();
      this.warpShader.binding.bind(shaderState);
      gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_INT, 0);
    } else {
      this.prog.use();
      bindTexture2D(gl, 0, sourceTex);
      gl.uniform1i(this.prog.loc("uPrev"), 0);
      gl.uniform1f(this.prog.loc("uDecay"), decay);
      gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_INT, 0);
    }
    gl.bindVertexArray(null);
  }

  private computeGeometry(
    preset: CompiledPreset,
    motion: WarpParams,
    warpFrameInputs: {
      time: number;
      warpAnimSpeed: number;
      warpScale: number;
      texSizeX: number;
      texSizeY: number;
    },
    aspect: Aspect,
  ): void {
    const warpTime = warpFrameInputs.time * warpFrameInputs.warpAnimSpeed;
    const frame: WarpFrame = {
      warpTime,
      warpScaleInv: 1 / (warpFrameInputs.warpScale || 1),
      f: warpCoefficients(warpTime),
      texelOffsetX: 0.5 / warpFrameInputs.texSizeX,
      texelOffsetY: 0.5 / warpFrameInputs.texSizeY,
    };

    const hasPerPixel = preset.perPixel !== null;
    const ppVars = preset.ppCtx.vars;
    const vcount = this.nx.length;
    const uv = this.uv;
    const p = this.scratch;

    // Resolve the per_pixel variable slots once (they're stable for the pool's
    // lifetime), so the loop below indexes the backing Float64Array directly
    // instead of doing 24 name lookups per vertex.
    if (hasPerPixel && this.ppSlotsFor !== ppVars) {
      this.ppSlots = ppVars.indices(PP_VARS);
      this.ppSlotsFor = ppVars;
    }
    const slot = this.ppSlots;

    // Without per_pixel code every vertex shares the frame's motion params, so
    // there is nothing to read back and `motion` is used as-is.
    if (!hasPerPixel || !slot) {
      // ...including the rotation, so its sine/cosine are computed once
      const cosR = Math.cos(motion.rot);
      const sinR = Math.sin(motion.rot);
      for (let i = 0; i < vcount; i++) {
        const nx = this.nx[i]!;
        const ny = this.ny[i]!;
        computeWarpUVInto(
          uv,
          nx,
          ny,
          this.rad[i]!,
          motion,
          frame,
          aspect,
          cosR,
          sinR,
        );
        this.data[i * 4 + 2] = uv.u;
        this.data[i * 4 + 3] = uv.v;
      }
      return;
    }

    const s0 = slot[0]!,
      s1 = slot[1]!,
      s2 = slot[2]!,
      s3 = slot[3]!;
    const sZoom = slot[4]!,
      sZoomExp = slot[5]!,
      sRot = slot[6]!,
      sWarp = slot[7]!,
      sCx = slot[8]!,
      sCy = slot[9]!,
      sDx = slot[10]!,
      sDy = slot[11]!,
      sSx = slot[12]!,
      sSy = slot[13]!;

    for (let i = 0; i < vcount; i++) {
      const nx = this.nx[i]!;
      const ny = this.ny[i]!;
      const rad = this.rad[i]!;

      // `buf` is re-read each vertex: per_pixel code that first touches a new
      // variable grows the pool, which reassigns the backing array.
      let buf = ppVars.buf;
      // seed per-vertex inputs (D3D mathematical-space x,y in 0..1)
      buf[s0] = nx * 0.5 * aspect.aspectX + 0.5;
      buf[s1] = ny * -0.5 * aspect.aspectY + 0.5;
      buf[s2] = rad;
      buf[s3] = this.ang[i]!;
      buf[sZoom] = motion.zoom;
      buf[sZoomExp] = motion.zoomExp;
      buf[sRot] = motion.rot;
      buf[sWarp] = motion.warp;
      buf[sCx] = motion.cx;
      buf[sCy] = motion.cy;
      buf[sDx] = motion.dx;
      buf[sDy] = motion.dy;
      buf[sSx] = motion.sx;
      buf[sSy] = motion.sy;

      preset.runPerPixel();

      buf = ppVars.buf;
      p.zoom = buf[sZoom]!;
      p.zoomExp = buf[sZoomExp]!;
      p.rot = buf[sRot]!;
      p.warp = buf[sWarp]!;
      p.cx = buf[sCx]!;
      p.cy = buf[sCy]!;
      p.dx = buf[sDx]!;
      p.dy = buf[sDy]!;
      p.sx = buf[sSx]!;
      p.sy = buf[sSy]!;

      computeWarpUVInto(uv, nx, ny, rad, p, frame, aspect);
      this.data[i * 4 + 2] = uv.u;
      this.data[i * 4 + 3] = uv.v;
    }
  }

  private buildIndices(): Uint32Array {
    const idx: number[] = [];
    const stride = this.gridX + 1;
    for (let y = 0; y < this.gridY; y++) {
      for (let x = 0; x < this.gridX; x++) {
        const a = y * stride + x;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
    }
    return new Uint32Array(idx);
  }

  /** Delete the mesh's GL resources (not the shared warp shader). */
  dispose(): void {
    this.prog.dispose();
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteBuffer(this.vbo);
    this.gl.deleteBuffer(this.ibo);
  }
}
