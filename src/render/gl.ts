/**
 * WebGL2 helpers the render pipeline builds on: context creation, program
 * compilation (blocking and deferred), and the owned program / quad wrappers.
 */

/**
 * Create the WebGL2 context used by the visualiser.
 *
 * @param canvas - The target canvas element.
 * @returns The configured WebGL2 context.
 * @throws Error if WebGL2 is unavailable.
 */
export function createGL(canvas: HTMLCanvasElement): WebGL2RenderingContext {
  const gl = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    premultipliedAlpha: false,
    preserveDrawingBuffer: false,
    powerPreference: "high-performance",
  });
  if (!gl) throw new Error("WebGL2 is not available in this browser.");
  // RGBA16F render targets (feedback buffers) need this in WebGL2.
  gl.getExtension("EXT_color_buffer_float");
  return gl;
}

/**
 * Compile a single shader stage.
 *
 * @param gl - The WebGL2 context.
 * @param type - `gl.VERTEX_SHADER` or `gl.FRAGMENT_SHADER`.
 * @param source - GLSL source.
 * @returns The compiled shader.
 * @throws Error with the info log on a compile failure.
 */
export function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("createShader failed");
  gl.shaderSource(sh, source);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader compile error:\n${log}\n---\n${source}`);
  }
  return sh;
}

/**
 * Compile and link a vertex + fragment program.
 *
 * @param gl - The WebGL2 context.
 * @param vsSource - Vertex-shader GLSL.
 * @param fsSource - Fragment-shader GLSL.
 * @returns The linked program.
 * @throws Error with the info log on a compile/link failure.
 */
export function linkProgram(
  gl: WebGL2RenderingContext,
  vsSource: string,
  fsSource: string,
): WebGLProgram {
  const pending = startProgram(gl, vsSource, fsSource);
  return finishProgram(gl, pending);
}

/** A program whose compile + link has been issued but not yet checked. */
export interface PendingProgram {
  /** The program object (link issued, status unchecked). */
  prog: WebGLProgram;
  /** Its vertex shader, kept until the status check so its log is available. */
  vs: WebGLShader;
  /** Its fragment shader, kept for the same reason. */
  fs: WebGLShader;
  /** The fragment source, quoted in the error on failure. */
  fsSource: string;
}

/**
 * Issue the compile and link of a program **without** reading any status.
 *
 * @remarks
 * Status queries block until the driver finishes. Issuing the work and
 * checking later (see {@link finishProgram}) lets the browser compile in the
 * background, so a preset prepared ahead of its transition costs the render
 * loop nothing.
 *
 * @param gl - The WebGL2 context.
 * @param vsSource - Vertex-shader GLSL.
 * @param fsSource - Fragment-shader GLSL.
 * @returns The pending program.
 */
export function startProgram(
  gl: WebGL2RenderingContext,
  vsSource: string,
  fsSource: string,
): PendingProgram {
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  const prog = gl.createProgram();
  if (!vs || !fs || !prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    gl.deleteProgram(prog);
    throw new Error("createShader/createProgram failed");
  }
  gl.shaderSource(vs, vsSource);
  gl.compileShader(vs);
  gl.shaderSource(fs, fsSource);
  gl.compileShader(fs);
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  return { prog, vs, fs, fsSource };
}

/**
 * Whether a pending program's link has finished, without blocking.
 *
 * @param gl - The WebGL2 context.
 * @param pending - A program from {@link startProgram}.
 * @returns `true` once {@link finishProgram} will not block. Always `true`
 *   where `KHR_parallel_shader_compile` is unavailable (there is no way to ask).
 */
export function programReady(
  gl: WebGL2RenderingContext,
  pending: PendingProgram,
): boolean {
  const ext = gl.getExtension("KHR_parallel_shader_compile");
  if (!ext) return true;
  return gl.getProgramParameter(
    pending.prog,
    ext.COMPLETION_STATUS_KHR,
  ) as boolean;
}

/**
 * Check a pending program's status (blocking until the link completes) and
 * release its shader objects.
 *
 * @param gl - The WebGL2 context.
 * @param pending - A program from {@link startProgram}.
 * @returns The linked program.
 * @throws Error with the info log on a compile/link failure. The program and
 *   both shaders are deleted first.
 */
export function finishProgram(
  gl: WebGL2RenderingContext,
  pending: PendingProgram,
): WebGLProgram {
  const { prog, vs, fs, fsSource } = pending;
  let error: string | null = null;
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS))
      error = `Shader compile error:\n${gl.getShaderInfoLog(vs)}`;
    else if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS))
      error = `Shader compile error:\n${gl.getShaderInfoLog(fs)}\n---\n${fsSource}`;
    else error = `Program link error:\n${gl.getProgramInfoLog(prog)}`;
  }
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (error !== null) {
    gl.deleteProgram(prog);
    throw new Error(error);
  }
  return prog;
}

/** Discard a pending program that will never be used. */
export function abandonProgram(
  gl: WebGL2RenderingContext,
  pending: PendingProgram,
): void {
  gl.deleteShader(pending.vs);
  gl.deleteShader(pending.fs);
  gl.deleteProgram(pending.prog);
}

/**
 * A linked program with cached uniform locations and explicit disposal - the
 * one wrapper every pass uses, so location caching and cleanup live in one
 * place.
 */
export class Program {
  /** The GL program object. */
  readonly handle: WebGLProgram;
  private gl: WebGL2RenderingContext;
  private locations = new Map<string, WebGLUniformLocation | null>();

  /**
   * Wrap an already-linked program (use {@link Program.link} to build one).
   *
   * @param gl - The WebGL2 context.
   * @param handle - The linked program. Owned by this object from now on.
   */
  constructor(gl: WebGL2RenderingContext, handle: WebGLProgram) {
    this.gl = gl;
    this.handle = handle;
  }

  /**
   * Compile and link a program.
   *
   * @throws Error with the info log on a compile/link failure.
   */
  static link(
    gl: WebGL2RenderingContext,
    vsSource: string,
    fsSource: string,
  ): Program {
    return new Program(gl, linkProgram(gl, vsSource, fsSource));
  }

  /** Make this the active program. */
  use(): void {
    this.gl.useProgram(this.handle);
  }

  /**
   * The location of uniform `name`, looked up once and cached.
   *
   * @returns The location, or `null` when the uniform is inactive.
   */
  loc = (name: string): WebGLUniformLocation | null => {
    let l = this.locations.get(name);
    if (l === undefined) {
      l = this.gl.getUniformLocation(this.handle, name);
      this.locations.set(name, l);
    }
    return l;
  };

  /**
   * The names of this program's active uniforms (arrays reported as `name[0]`).
   * Uniforms the compiler eliminated as unused are absent.
   */
  activeUniforms(): string[] {
    const gl = this.gl;
    const n = gl.getProgramParameter(this.handle, gl.ACTIVE_UNIFORMS) as number;
    const names: string[] = [];
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(this.handle, i);
      if (info) names.push(info.name);
    }
    return names;
  }

  /** Delete the GL program. The object must not be used afterwards. */
  dispose(): void {
    this.gl.deleteProgram(this.handle);
    this.locations.clear();
  }
}

/** Vertex shader for a fullscreen pass: `vUv` runs 0..1 across the quad. */
export const FULLSCREEN_VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aPos;
out vec2 vUv;
void main() { vUv = aPos*0.5+0.5; gl_Position = vec4(aPos,0.0,1.0); }`;

/** A unit quad covering the clip-space viewport, drawn as a triangle strip. */
export class FullscreenQuad {
  /** The vertex array to bind before drawing. */
  readonly vao: WebGLVertexArrayObject;
  private buffer: WebGLBuffer;
  private gl: WebGL2RenderingContext;

  /** Allocate the quad's vertex array and buffer. */
  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const vao = gl.createVertexArray();
    const buf = gl.createBuffer();
    if (!vao || !buf) throw new Error("createVertexArray/createBuffer failed");
    this.vao = vao;
    this.buffer = buf;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    // x, y
    const verts = new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  /** Bind the quad and draw it with the active program. */
  draw(): void {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  /** Delete the vertex array and its buffer. */
  dispose(): void {
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteBuffer(this.buffer);
  }
}

/**
 * Bind a 2D texture to a texture unit **with no sampler object**, so the
 * texture's own filter/wrap parameters apply.
 *
 * @remarks
 * Preset shaders bind sampler objects for the `fc`/`fw`/`pc`/`pw` aliases, and
 * a sampler object stays on its unit until replaced. Every fixed pass binds
 * its inputs through here so a preceding preset shader cannot leak nearest or
 * clamp sampling into it.
 *
 * @param gl - The WebGL2 context.
 * @param unit - Texture unit index (0-based).
 * @param tex - The texture to bind.
 */
export function bindTexture2D(
  gl: WebGL2RenderingContext,
  unit: number,
  tex: WebGLTexture,
): void {
  gl.activeTexture(gl.TEXTURE0 + unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.bindSampler(unit, null);
}
