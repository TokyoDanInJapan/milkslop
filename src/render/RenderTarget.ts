/**
 * A single colour texture + framebuffer (RGBA16F where supported). The one
 * off-screen target abstraction: the feedback ping-pong pair, the blur chain,
 * the per-preset output and the blend captures are all built from it.
 */

/**
 * Normalise a requested target dimension to what GL will actually allocate:
 * a whole number of pixels, at least 1.
 *
 * @param n - Requested size (may be fractional, for example `width / 2`).
 * @returns The integer size, at least 1.
 */
export function targetSize(n: number): number {
  return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1;
}

/** A single colour texture plus its framebuffer (an off-screen render target). */
export class RenderTarget {
  /** The colour texture backing this target. */
  readonly tex: WebGLTexture;
  /** The framebuffer that renders into {@link tex}. */
  readonly fbo: WebGLFramebuffer;
  /** Current target width in whole pixels. */
  width: number;
  /** Current target height in whole pixels. */
  height: number;
  private gl: WebGL2RenderingContext;
  private halfFloat: boolean;

  /**
   * Allocate the texture and framebuffer. `wrapRepeat` selects `REPEAT`
   * wrapping (vs the default `CLAMP_TO_EDGE`). Dimensions are normalised with
   * {@link targetSize}, so {@link width}/{@link height} always equal the real
   * texture size.
   *
   * @throws Error if the framebuffer is incomplete.
   */
  constructor(
    gl: WebGL2RenderingContext,
    width: number,
    height: number,
    wrapRepeat = false,
  ) {
    this.gl = gl;
    this.width = targetSize(width);
    this.height = targetSize(height);
    this.halfFloat = gl.getExtension("EXT_color_buffer_float") !== null;
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) throw new Error("createTexture/createFramebuffer failed");
    this.tex = tex;
    this.fbo = fbo;
    gl.bindTexture(gl.TEXTURE_2D, this.tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const wrap = wrapRepeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    this.alloc();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(
      gl.FRAMEBUFFER,
      gl.COLOR_ATTACHMENT0,
      gl.TEXTURE_2D,
      this.tex,
      0,
    );
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      this.dispose();
      throw new Error(`Framebuffer incomplete: 0x${status.toString(16)}`);
    }
  }

  /** Bind this target's framebuffer and set the viewport to its size. */
  bind(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.width, this.height);
  }

  /** Clear the target to opaque black. Leaves it bound. */
  clear(): void {
    const gl = this.gl;
    this.bind();
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** Reallocate the texture to a new size; no-op if unchanged. */
  resize(width: number, height: number): void {
    width = targetSize(width);
    height = targetSize(height);
    if (width === this.width && height === this.height) return;
    this.width = width;
    this.height = height;
    this.gl.bindTexture(this.gl.TEXTURE_2D, this.tex);
    this.alloc();
  }

  /** Delete the texture and framebuffer. */
  dispose(): void {
    this.gl.deleteFramebuffer(this.fbo);
    this.gl.deleteTexture(this.tex);
  }

  private alloc(): void {
    const gl = this.gl;
    const internal = this.halfFloat ? gl.RGBA16F : gl.RGBA8;
    const type = this.halfFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      internal,
      this.width,
      this.height,
      0,
      gl.RGBA,
      type,
      null,
    );
  }
}
