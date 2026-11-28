/**
 * Shared per-frame uniform/sampler binding for MilkDrop shaders. Used by both
 * the composite pass (fullscreen) and the warp pass (mesh).
 *
 * @remarks
 * A preset shader declares ~70 uniforms and 14 samplers but typically uses a
 * handful. {@link ShaderBinding} resolves which are active once, when the
 * program is linked, so a frame only computes and uploads what the shader
 * actually reads: no per-frame name lookups, no calls for inactive uniforms,
 * and no allocation.
 */

import { Q_UNIFORMS, STD_SAMPLERS, userSamplerKey } from "./environment.ts";
import type { NoiseTextures } from "../render/NoiseTextures.ts";

/**
 * Per-frame values bound to a preset shader's uniforms and samplers. The
 * renderer keeps one instance and refreshes it each frame.
 */
export interface ShaderFrameState {
  time: number;
  fps: number;
  frame: number;
  progress: number;
  bass: number;
  mid: number;
  treb: number;
  bassAtt: number;
  midAtt: number;
  trebAtt: number;
  texW: number;
  texH: number;
  aspectX: number;
  aspectY: number;
  decay: number;
  /** Four random values, redrawn every frame. */
  randFrame: ArrayLike<number>;
  /** Four random values, fixed for the preset's lifetime. */
  randPreset: ArrayLike<number>;
  /** Four animated hue_shader corner colours, flat RGB (length 12). */
  hueCorners: Float32Array | number[];
  q: Float64Array; // length 32
  mainTex: WebGLTexture;
  blur1: WebGLTexture;
  blur2: WebGLTexture;
  blur3: WebGLTexture;
  /** Registered user textures keyed by {@link userSamplerKey}. */
  userTextures?: Map<string, WebGLTexture>;
  /** Neutral 1×1 white fallback for a declared-but-unprovided user sampler. */
  whiteTex?: WebGLTexture;
}

/** Resolves a uniform name to its location (typically cached by the caller). */
export type LocFn = (name: string) => WebGLUniformLocation | null;

// GL sampler objects giving the fc/fw/pc/pw aliases their MilkDrop semantics
// (f=linear / p=nearest filtering, w=repeat / c=clamp addressing), cached per
// context.
const aliasSamplerCache = new WeakMap<
  WebGL2RenderingContext,
  Map<string, WebGLSampler>
>();

function aliasSamplersFor(
  gl: WebGL2RenderingContext,
): Map<string, WebGLSampler> {
  let m = aliasSamplerCache.get(gl);
  if (m) return m;
  m = new Map();
  const make = (filter: number, wrap: number): WebGLSampler => {
    const smp = gl.createSampler();
    gl.samplerParameteri(smp, gl.TEXTURE_MIN_FILTER, filter);
    gl.samplerParameteri(smp, gl.TEXTURE_MAG_FILTER, filter);
    gl.samplerParameteri(smp, gl.TEXTURE_WRAP_S, wrap);
    gl.samplerParameteri(smp, gl.TEXTURE_WRAP_T, wrap);
    return smp;
  };
  m.set("sampler_fw_main", make(gl.LINEAR, gl.REPEAT));
  m.set("sampler_fc_main", make(gl.LINEAR, gl.CLAMP_TO_EDGE));
  m.set("sampler_pw_main", make(gl.NEAREST, gl.REPEAT));
  m.set("sampler_pc_main", make(gl.NEAREST, gl.CLAMP_TO_EDGE));
  aliasSamplerCache.set(gl, m);
  return m;
}

/** Where an active sampler's texture comes from each frame. */
type SamplerSource =
  | { kind: "main" }
  | { kind: "blur"; level: 1 | 2 | 3 }
  | { kind: "fixed"; texture: WebGLTexture }
  | { kind: "user"; key: string };

/** One active sampler: its unit, location and per-frame texture source. */
interface SamplerSlot {
  loc: WebGLUniformLocation;
  unit: number;
  /** `TEXTURE_2D` or `TEXTURE_3D`. */
  target: number;
  /** Sampler object overriding the texture's own filter/wrap, if any. */
  sampler: WebGLSampler | null;
  source: SamplerSource;
}

/** The scalar uniforms, in the order {@link ShaderBinding} reads the state. */
const SCALARS = [
  "time",
  "fps",
  "frame",
  "progress",
  "bass",
  "mid",
  "treb",
  "bass_att",
  "mid_att",
  "treb_att",
  "decay",
] as const;

/** `_qa`..`_qh`: q1..q32 packed four to a vec4. */
const PACKED_Q = Array.from(
  { length: 8 },
  (_, i) => `_q${String.fromCharCode(97 + i)}`,
);

// phase/frequency rows of the roam_* uniforms: [frequency, phase] × 4
const ROAM = [0.329, 1.2, 1.293, 3.9, 5.07, 2.5, 20.051, 5.4] as const;
const SLOW_ROAM = [0.005, 2.7, 0.0085, 5.3, 0.0133, 4.5, 0.0217, 3.8] as const;

/**
 * The binding plan for one linked preset shader: which of the standard
 * uniforms and samplers it actually uses, resolved once.
 *
 * @remarks
 * The plan holds no per-preset state, so one instance serves every renderer
 * using the same program.
 */
export class ShaderBinding {
  /** Highest blur level (`sampler_blur1`..`3`) the shader samples; 0 if none. */
  readonly blurLevels: number;

  private scalars: (WebGLUniformLocation | null)[];
  private texsize: WebGLUniformLocation | null;
  private aspect: WebGLUniformLocation | null;
  private randFrame: WebGLUniformLocation | null;
  private randPreset: WebGLUniformLocation | null;
  private hue: WebGLUniformLocation | null;
  private roamCos: WebGLUniformLocation | null;
  private roamSin: WebGLUniformLocation | null;
  private slowRoamCos: WebGLUniformLocation | null;
  private slowRoamSin: WebGLUniformLocation | null;
  // [slot index into q, location] for each active individual q uniform
  private qIndex: number[] = [];
  private qLoc: WebGLUniformLocation[] = [];
  private packedIndex: number[] = [];
  private packedLoc: WebGLUniformLocation[] = [];
  private samplers: SamplerSlot[] = [];
  // constant uniforms (sampler units, noise sizes), uploaded on first bind
  private constants: (() => void)[] = [];
  private constantsSet = false;
  private gl: WebGL2RenderingContext;

  /**
   * Resolve the plan for a program.
   *
   * @param gl - The WebGL2 context.
   * @param u - Uniform-location resolver for the program. Returns `null` for a
   *   uniform the compiler found unused.
   * @param userSamplers - User (image) sampler names the shader declares, for
   *   example `sampler_pifano`.
   * @param noise - The engine noise textures, or `null` to leave the noise
   *   samplers unbound.
   */
  constructor(
    gl: WebGL2RenderingContext,
    u: LocFn,
    userSamplers: readonly string[] = [],
    noise: NoiseTextures | null = null,
  ) {
    this.gl = gl;
    this.scalars = SCALARS.map((n) => u(n));
    this.texsize = u("texsize");
    this.aspect = u("aspect");
    this.randFrame = u("rand_frame");
    this.randPreset = u("rand_preset");
    // comp pass only - the warp pass leaves it unused
    this.hue = u("hue_shader_corners[0]");
    this.roamCos = u("roam_cos");
    this.roamSin = u("roam_sin");
    this.slowRoamCos = u("slow_roam_cos");
    this.slowRoamSin = u("slow_roam_sin");

    for (let i = 0; i < Q_UNIFORMS.length; i++) {
      const loc = u(Q_UNIFORMS[i]!);
      if (loc === null) continue;
      this.qIndex.push(i);
      this.qLoc.push(loc);
    }
    for (let i = 0; i < PACKED_Q.length; i++) {
      const loc = u(PACKED_Q[i]!);
      if (loc === null) continue;
      this.packedIndex.push(i * 4);
      this.packedLoc.push(loc);
    }

    // Samplers: units are packed in declaration order over the active ones.
    const aliasSamplers = aliasSamplersFor(gl);
    let blurLevels = 0;
    const add = (
      name: string,
      target: number,
      sampler: WebGLSampler | null,
      source: SamplerSource,
    ): void => {
      const loc = u(name);
      if (loc === null) return;
      const unit = this.samplers.length;
      this.samplers.push({ loc, unit, target, sampler, source });
      this.constants.push(() => gl.uniform1i(loc, unit));
      if (source.kind === "blur")
        blurLevels = Math.max(blurLevels, source.level);
    };
    for (const name of STD_SAMPLERS) {
      const blur = /^sampler_blur([123])$/.exec(name);
      add(
        name,
        gl.TEXTURE_2D,
        // fc/fw/pc/pw share the main texture but carry their own filter/wrap
        // state via sampler objects. Everything else uses the texture's own
        aliasSamplers.get(name) ?? null,
        blur
          ? { kind: "blur", level: Number(blur[1]) as 1 | 2 | 3 }
          : { kind: "main" },
      );
    }
    this.blurLevels = blurLevels;

    for (const n of noise ?? []) {
      add(n.sampler, n.volume ? gl.TEXTURE_3D : gl.TEXTURE_2D, null, {
        kind: "fixed",
        texture: n.texture,
      });
      // (size, size, 1/size, 1/size)
      const loc = u(n.texsize);
      if (loc !== null)
        this.constants.push(() =>
          gl.uniform4f(loc, n.size, n.size, 1 / n.size, 1 / n.size),
        );
    }

    // user (image) samplers: the dropped texture by name, else the neutral
    // white fallback so a declared-but-unprovided sampler reads white (1.0),
    // which is the identity for the common multiply usage rather than black.
    for (const name of userSamplers)
      add(name, gl.TEXTURE_2D, null, {
        kind: "user",
        key: userSamplerKey(name),
      });
  }

  /**
   * Upload this frame's uniforms and bind the shader's textures. The program
   * must already be in use.
   *
   * @param s - This frame's uniform values.
   */
  bind(s: ShaderFrameState): void {
    const gl = this.gl;
    if (!this.constantsSet) {
      for (const set of this.constants) set();
      this.constantsSet = true;
    }

    const sc = this.scalars;
    if (sc[0]) gl.uniform1f(sc[0], s.time);
    if (sc[1]) gl.uniform1f(sc[1], s.fps);
    if (sc[2]) gl.uniform1f(sc[2], s.frame);
    if (sc[3]) gl.uniform1f(sc[3], s.progress);
    if (sc[4]) gl.uniform1f(sc[4], s.bass);
    if (sc[5]) gl.uniform1f(sc[5], s.mid);
    if (sc[6]) gl.uniform1f(sc[6], s.treb);
    if (sc[7]) gl.uniform1f(sc[7], s.bassAtt);
    if (sc[8]) gl.uniform1f(sc[8], s.midAtt);
    if (sc[9]) gl.uniform1f(sc[9], s.trebAtt);
    if (sc[10]) gl.uniform1f(sc[10], s.decay);

    if (this.texsize)
      gl.uniform4f(this.texsize, s.texW, s.texH, 1 / s.texW, 1 / s.texH);
    if (this.aspect)
      gl.uniform4f(
        this.aspect,
        s.aspectX,
        s.aspectY,
        1 / s.aspectX,
        1 / s.aspectY,
      );
    if (this.randFrame) {
      const r = s.randFrame;
      gl.uniform4f(this.randFrame, r[0]!, r[1]!, r[2]!, r[3]!);
    }
    if (this.randPreset) {
      const r = s.randPreset;
      gl.uniform4f(this.randPreset, r[0]!, r[1]!, r[2]!, r[3]!);
    }
    if (this.hue) gl.uniform3fv(this.hue, s.hueCorners);

    const t = s.time;
    if (this.roamCos) roam(gl, this.roamCos, Math.cos, ROAM, t);
    if (this.roamSin) roam(gl, this.roamSin, Math.sin, ROAM, t);
    if (this.slowRoamCos) roam(gl, this.slowRoamCos, Math.cos, SLOW_ROAM, t);
    if (this.slowRoamSin) roam(gl, this.slowRoamSin, Math.sin, SLOW_ROAM, t);

    const q = s.q;
    for (let i = 0; i < this.qLoc.length; i++)
      gl.uniform1f(this.qLoc[i]!, q[this.qIndex[i]!] ?? 0);
    for (let i = 0; i < this.packedLoc.length; i++) {
      const o = this.packedIndex[i]!;
      gl.uniform4f(
        this.packedLoc[i]!,
        q[o] ?? 0,
        q[o + 1] ?? 0,
        q[o + 2] ?? 0,
        q[o + 3] ?? 0,
      );
    }

    for (const smp of this.samplers) {
      const src = smp.source;
      let tex: WebGLTexture | undefined;
      switch (src.kind) {
        case "main":
          tex = s.mainTex;
          break;
        case "blur":
          tex = src.level === 1 ? s.blur1 : src.level === 2 ? s.blur2 : s.blur3;
          break;
        case "fixed":
          tex = src.texture;
          break;
        case "user":
          tex = s.userTextures?.get(src.key) ?? s.whiteTex;
          break;
      }
      if (!tex) continue;
      gl.activeTexture(gl.TEXTURE0 + smp.unit);
      gl.bindTexture(smp.target, tex);
      // always set, including to null: a sampler object stays on its unit
      // until replaced, and a previous shader may have left one here
      gl.bindSampler(smp.unit, smp.sampler);
    }
  }
}

/** Upload one of the four-phase `roam_*` vectors: `0.5 + 0.5·fn(t·freq + phase)`. */
function roam(
  gl: WebGL2RenderingContext,
  loc: WebGLUniformLocation,
  fn: (x: number) => number,
  rows: readonly number[],
  t: number,
): void {
  gl.uniform4f(
    loc,
    0.5 + 0.5 * fn(t * rows[0]! + rows[1]!),
    0.5 + 0.5 * fn(t * rows[2]! + rows[3]!),
    0.5 + 0.5 * fn(t * rows[4]! + rows[5]!),
    0.5 + 0.5 * fn(t * rows[6]! + rows[7]!),
  );
}

/**
 * Bind the standard MilkDrop shader uniforms and samplers for one frame in one
 * call - builds a throwaway {@link ShaderBinding}. Convenient for one-off use
 * and tests. A render loop should keep the binding instead.
 *
 * @param gl - The WebGL2 context.
 * @param u - Uniform-location resolver for the active program.
 * @param s - This frame’s uniform values.
 * @param userSamplers - User (image) sampler names the shader declares.
 * @param noise - The engine noise textures, if the noise samplers should bind.
 */
export function bindShaderUniforms(
  gl: WebGL2RenderingContext,
  u: LocFn,
  s: ShaderFrameState,
  userSamplers: readonly string[] = [],
  noise: NoiseTextures | null = null,
): void {
  new ShaderBinding(gl, u, userSamplers, noise).bind(s);
}
