/**
 * The VS0/VS1 ping-pong feedback buffers - the heart of MilkDrop's look.
 *
 * Each frame we sample the previous frame (source) while rendering the warped
 * result into the other texture (target), then swap. RGBA16F avoids the decay
 * banding that RGBA8 feedback produces.
 */

import { RenderTarget } from "./RenderTarget.ts";

/** The VS0/VS1 ping-pong feedback buffers (RGBA16F where supported). */
export class FrameBuffers {
  private gl: WebGL2RenderingContext;
  // repeat-wrapped, so warp UVs outside 0..1 tile like the original
  private targets: [RenderTarget, RenderTarget];
  private cur = 0; // index of the "target" (write) buffer

  /** Allocate both ping-pong buffers at `width`×`height`. */
  constructor(gl: WebGL2RenderingContext, width: number, height: number) {
    this.gl = gl;
    this.targets = [
      new RenderTarget(gl, width, height, true),
      new RenderTarget(gl, width, height, true),
    ];
  }

  /** Buffer width in whole pixels. */
  get width(): number {
    return this.targets[0].width;
  }

  /** Buffer height in whole pixels. */
  get height(): number {
    return this.targets[0].height;
  }

  /** The texture holding the previous frame (read this while warping). */
  get sourceTexture(): WebGLTexture {
    return this.targets[1 - this.cur]!.tex;
  }

  /** Bind the write buffer as the render target. */
  bindTarget(): void {
    this.targets[this.cur]!.bind();
  }

  /**
   * Bind the previous-frame buffer for drawing. Motion vectors draw into it
   * just before the warp samples it (the original's DrawMotionVectors → VS0),
   * so they get warped on this very frame.
   */
  bindSource(): void {
    this.targets[1 - this.cur]!.bind();
  }

  /** The texture just rendered into (read this for the composite). */
  get targetTexture(): WebGLTexture {
    return this.targets[this.cur]!.tex;
  }

  /** Flip source and target - call once per frame after compositing. */
  swap(): void {
    this.cur = 1 - this.cur;
  }

  /** Reallocate both buffers to a new size; no-op if unchanged. */
  resize(width: number, height: number): void {
    for (const t of this.targets) t.resize(width, height);
  }

  /** Clear both buffers to black (used on first frame / preset load). */
  clear(): void {
    for (const t of this.targets) t.clear();
    this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, null);
  }

  /** Delete both buffers. */
  dispose(): void {
    for (const t of this.targets) t.dispose();
  }
}
