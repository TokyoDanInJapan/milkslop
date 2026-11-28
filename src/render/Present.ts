/**
 * Final present to the screen: blits a single preset output, or crossfades two
 * preset outputs during a blend (mix by a cosine-eased progress, matching
 * MilkDrop's CosineInterp blend curve).
 */

import { bindTexture2D, FULLSCREEN_VS, FullscreenQuad, Program } from "./gl.ts";

const FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uA;   // new preset
uniform sampler2D uB;   // old preset
uniform float uMix;     // 0 = all old (B), 1 = all new (A)
void main() {
  vec3 a = texture(uA, vUv).rgb;
  vec3 b = texture(uB, vUv).rgb;
  fragColor = vec4(mix(b, a, uMix), 1.0);
}`;

/**
 * MilkDrop's cosine blend easing (`CosineInterp`): a smooth 0→1 S-curve.
 *
 * @param x - Linear progress (clamped to [0, 1]).
 * @returns The eased progress.
 */
export function cosineInterp(x: number): number {
  return 0.5 - 0.5 * Math.cos(Math.max(0, Math.min(1, x)) * Math.PI);
}

/** Final present to the screen: blit one preset output, or crossfade two. */
export class Present {
  private gl: WebGL2RenderingContext;
  private prog: Program;
  private quad: FullscreenQuad;

  /** Compile the present/crossfade shader and set up its GL resources. */
  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.prog = Program.link(gl, FULLSCREEN_VS, FS);
    this.quad = new FullscreenQuad(gl);
  }

  /** Present `aTex`, optionally crossfading from `bTex` by eased `progress`. */
  toScreen(
    aTex: WebGLTexture,
    bTex: WebGLTexture | null,
    progress: number,
    w: number,
    h: number,
  ): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
    this.gl.viewport(0, 0, w, h);
    this.blit(aTex, bTex, progress);
  }

  /**
   * Same crossfade as {@link toScreen}, but rendered into an off-screen target
   * (its framebuffer + viewport). Used to snapshot the live composite so a blend
   * can be interrupted and restarted from exactly what's on screen, pop-free.
   */
  toTarget(
    aTex: WebGLTexture,
    bTex: WebGLTexture | null,
    progress: number,
    target: { fbo: WebGLFramebuffer; width: number; height: number },
  ): void {
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, target.fbo);
    this.gl.viewport(0, 0, target.width, target.height);
    this.blit(aTex, bTex, progress);
  }

  /** Draw the crossfade quad into whatever framebuffer/viewport is bound. */
  private blit(
    aTex: WebGLTexture,
    bTex: WebGLTexture | null,
    progress: number,
  ): void {
    const gl = this.gl;
    const u = this.prog.loc;
    this.prog.use();
    gl.disable(gl.BLEND);

    bindTexture2D(gl, 0, aTex);
    gl.uniform1i(u("uA"), 0);
    bindTexture2D(gl, 1, bTex ?? aTex);
    gl.uniform1i(u("uB"), 1);
    gl.uniform1f(u("uMix"), bTex ? cosineInterp(progress) : 1);

    this.quad.draw();
  }

  /** Delete the pass's GL resources. */
  dispose(): void {
    this.prog.dispose();
    this.quad.dispose();
  }
}
