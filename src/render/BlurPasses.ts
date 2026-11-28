/**
 * Three-level separable Gaussian blur (`blur1`/`blur2`/`blur3`), consumed by
 * preset composite/warp shaders via `GetBlur1/2/3`.
 *
 * @remarks
 * Ported in spirit from `BlurPasses` (milkdropfs.cpp:1584): the 16-tap weight
 * kernel `4, 3.8, 3.5, 2.9, 1.9, 1.2, 0.7, 0.3` applied as horizontal then
 * vertical passes, each level at half the previous resolution.
 *
 * The original compresses each level into `[blur_min, blur_max]` for 8-bit
 * storage and re-expands in `GetBlur`. The round trip is identity *except*
 * that storage saturation clamps the effective output to `[min, max]`. With
 * float targets we reproduce that by clamping directly at the end of each
 * level. Level 1 also applies the `blur1_edge_darken` fade
 * (milkdropfs.cpp:1740: factor `(1-ed) + ed·saturate(5·distToEdge)`).
 */

import { bindTexture2D, FULLSCREEN_VS, FullscreenQuad, Program } from "./gl.ts";
import { RenderTarget } from "./RenderTarget.ts";
import { constants } from "../config.ts";

/** Per-frame blur range/edge values (post-equation `blur*` variables). */
export interface BlurParams {
  mins: [number, number, number];
  maxs: [number, number, number];
  edgeDarken: number;
}

/**
 * Sanitise the per-level blur ranges like `GetSafeBlurMinMax`
 * (milkdropfs.cpp:1551): later levels' ranges can only narrow, and a
 * too-small gap is pushed back apart. (The original assigns `avg - dist/2`
 * to both ends - an evident typo that would zero the range. We use the
 * intended `avg ± dist/2`.)
 */
export function safeBlurMinMax(p: BlurParams): {
  mins: number[];
  maxs: number[];
} {
  const mins = [...p.mins];
  const maxs = [...p.maxs];
  const dist = constants.blur.minDistance;
  for (let i = 0; i < 3; i++) {
    if (i > 0) {
      maxs[i] = Math.min(maxs[i - 1]!, maxs[i]!);
      mins[i] = Math.max(mins[i - 1]!, mins[i]!);
    }
    if (maxs[i]! - mins[i]! < dist) {
      const avg = (mins[i]! + maxs[i]!) * 0.5;
      mins[i] = avg - dist * 0.5;
      maxs[i] = avg + dist * 0.5;
    }
  }
  return { mins, maxs };
}

/** Format a number as a GLSL float literal (always with a decimal point). */
function glslFloat(n: number): string {
  return Number.isInteger(n) ? n.toFixed(1) : String(n);
}

// symmetric 16-tap (8 each side) using MilkDrop's weights + edge-darken scale,
// both from config.constants.blur
const KERNEL = constants.blur.kernel.map(glslFloat);
const EDGE_SCALE = glslFloat(constants.blur.edgeDarkenScale);
const FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uSrc;
uniform vec2 uDir;   // texel step along blur axis
uniform vec2 uClamp; // (blur_min, blur_max) for this level
uniform vec2 uEdge;  // (1-edge_darken, edge_darken); (1,0) disables
const float w0=${KERNEL[0]},w1=${KERNEL[1]},w2=${KERNEL[2]},w3=${KERNEL[3]},w4=${KERNEL[4]},w5=${KERNEL[5]},w6=${KERNEL[6]},w7=${KERNEL[7]};
void main() {
  float wsum = w0 + 2.0*(w1+w2+w3+w4+w5+w6+w7);
  vec3 c = texture(uSrc, vUv).rgb * w0;
  c += (texture(uSrc, vUv + uDir*1.0).rgb + texture(uSrc, vUv - uDir*1.0).rgb) * w1;
  c += (texture(uSrc, vUv + uDir*2.0).rgb + texture(uSrc, vUv - uDir*2.0).rgb) * w2;
  c += (texture(uSrc, vUv + uDir*3.0).rgb + texture(uSrc, vUv - uDir*3.0).rgb) * w3;
  c += (texture(uSrc, vUv + uDir*4.0).rgb + texture(uSrc, vUv - uDir*4.0).rgb) * w4;
  c += (texture(uSrc, vUv + uDir*5.0).rgb + texture(uSrc, vUv - uDir*5.0).rgb) * w5;
  c += (texture(uSrc, vUv + uDir*6.0).rgb + texture(uSrc, vUv - uDir*6.0).rgb) * w6;
  c += (texture(uSrc, vUv + uDir*7.0).rgb + texture(uSrc, vUv - uDir*7.0).rgb) * w7;
  c /= wsum;
  // clamp to the level's [blur_min, blur_max] (the original's storage
  // saturation), then darken towards the texture edges on level 1
  c = clamp(c, vec3(uClamp.x), vec3(uClamp.y));
  float d = min(min(vUv.x, vUv.y), 1.0 - max(vUv.x, vUv.y));
  c *= uEdge.x + uEdge.y * clamp(d * ${EDGE_SCALE}, 0.0, 1.0);
  fragColor = vec4(c, 1.0);
}`;

/** Number of blur levels (`blur1`..`blur3`). */
export const BLUR_LEVELS = 3;

/** One blur level: its output plus the temp for the horizontal pass. */
interface BlurLevel {
  out: RenderTarget;
  tmp: RenderTarget;
}

/**
 * The three-level separable blur chain feeding `GetBlur1/2/3`.
 *
 * @remarks
 * Each level costs two fullscreen 15-tap passes and two render targets, and
 * most presets sample none or only the first. Levels are therefore allocated
 * and generated on demand: {@link BlurPasses.generate} takes how many levels
 * the active shaders actually sample (the original likewise only computes the
 * blur textures its shaders reference).
 */
export class BlurPasses {
  private gl: WebGL2RenderingContext;
  private prog: Program;
  private quad: FullscreenQuad;
  private baseW: number;
  private baseH: number;
  // levels[i] is null until something first needs blur level i+1
  private levels: (BlurLevel | null)[] = [null, null, null];
  private fallback: WebGLTexture;

  /**
   * Prepare the blur shader. No level targets are allocated until needed.
   *
   * @param gl - The WebGL2 context.
   * @param baseW - Width of the image being blurred, in pixels.
   * @param baseH - Height of the image being blurred, in pixels.
   * @param fallback - Texture reported by {@link BlurPasses.texture} for a
   *   level that was never allocated (nothing samples it, so any valid texture
   *   will do).
   */
  constructor(
    gl: WebGL2RenderingContext,
    baseW: number,
    baseH: number,
    fallback: WebGLTexture,
  ) {
    this.gl = gl;
    this.baseW = baseW;
    this.baseH = baseH;
    this.fallback = fallback;
    this.prog = Program.link(gl, FULLSCREEN_VS, FS);
    this.quad = new FullscreenQuad(gl);
  }

  /**
   * The texture for blur level `level` (1..3), allocated or not.
   *
   * @param level - Blur level, 1-based (`blur1` is 1).
   * @returns The level's output, or the fallback texture if it has never been
   *   needed.
   */
  texture(level: number): WebGLTexture {
    return this.levels[level - 1]?.out.tex ?? this.fallback;
  }

  /**
   * Make sure levels `1..count` have targets, cleared to black when first
   * created (a warp shader samples the previous frame's blur before the first
   * {@link BlurPasses.generate} of a new preset).
   *
   * @param count - Highest blur level that will be sampled (0..3).
   */
  ensure(count: number): void {
    for (let i = 0; i < Math.min(count, BLUR_LEVELS); i++) {
      if (this.levels[i]) continue;
      const div = 2 << i; // /2, /4, /8
      const w = this.baseW / div;
      const h = this.baseH / div;
      const level = {
        out: new RenderTarget(this.gl, w, h),
        tmp: new RenderTarget(this.gl, w, h),
      };
      level.out.clear();
      this.levels[i] = level;
    }
  }

  /** Resize every allocated level (and its temp) to a new base size. */
  resize(baseW: number, baseH: number): void {
    this.baseW = baseW;
    this.baseH = baseH;
    for (let i = 0; i < BLUR_LEVELS; i++) {
      const level = this.levels[i];
      if (!level) continue;
      const div = 2 << i;
      level.out.resize(baseW / div, baseH / div);
      level.tmp.resize(baseW / div, baseH / div);
    }
  }

  /**
   * Generate blur levels `1..count` from `source` (the warped feedback
   * texture). Does nothing when `count` is 0.
   *
   * @param source - The image to blur.
   * @param count - Highest blur level the active shaders sample (0..3).
   * @param params - Per-level ranges and edge darkening. Omit for the neutral
   *   `[0, 1]` range with no darkening.
   */
  generate(source: WebGLTexture, count: number, params?: BlurParams): void {
    if (count <= 0) return;
    this.ensure(count);
    const gl = this.gl;
    const u = this.prog.loc;
    const safe = params
      ? safeBlurMinMax(params)
      : { mins: [0, 0, 0], maxs: [1, 1, 1] };
    const ed = params?.edgeDarken ?? 0;
    this.prog.use();
    gl.disable(gl.BLEND);
    gl.uniform1i(u("uSrc"), 0);

    let src = source;
    for (let i = 0; i < Math.min(count, BLUR_LEVELS); i++) {
      const lvl = this.levels[i]!.out;
      const tmp = this.levels[i]!.tmp;
      // horizontal: src → tmp (no clamp/edge mid-level)
      tmp.bind();
      bindTexture2D(gl, 0, src);
      gl.uniform2f(u("uDir"), 1 / lvl.width, 0);
      gl.uniform2f(u("uClamp"), -1e6, 1e6);
      gl.uniform2f(u("uEdge"), 1, 0);
      this.quad.draw();
      // vertical: tmp → lvl, with the level's range clamp. Edge darken is
      // applied on level 1 only (milkdropfs.cpp:1740 - repeating it would
      // paint black bands into the heavier levels)
      lvl.bind();
      bindTexture2D(gl, 0, tmp.tex);
      gl.uniform2f(u("uDir"), 0, 1 / lvl.height);
      gl.uniform2f(u("uClamp"), safe.mins[i]!, safe.maxs[i]!);
      if (i === 0) gl.uniform2f(u("uEdge"), 1 - ed, ed);
      else gl.uniform2f(u("uEdge"), 1, 0);
      this.quad.draw();
      src = lvl.tex; // next level blurs the previous
    }
  }

  /** Delete the shader and every allocated level. */
  dispose(): void {
    this.prog.dispose();
    this.quad.dispose();
    for (const level of this.levels) {
      level?.out.dispose();
      level?.tmp.dispose();
    }
    this.levels = [null, null, null];
  }
}
