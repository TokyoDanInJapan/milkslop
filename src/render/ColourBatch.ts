/**
 * A small reusable drawer for coloured primitives (triangle fans, line strips,
 * points) in clip space. Used by custom shapes and custom waves. Vertices are
 * interleaved [x, y, r, g, b, a].
 */

import { Program } from "./gl.ts";
import { constants } from "../config.ts";

const VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aPos;
layout(location=1) in vec4 aColor;
out vec4 vColor;
uniform float uPointSize;
uniform vec2 uOffset;
void main() {
  vColor = aColor;
  gl_PointSize = uPointSize;
  gl_Position = vec4(aPos + uOffset, 0.0, 1.0);
}`;

const FS = /* glsl */ `#version 300 es
precision highp float;
in vec4 vColor;
out vec4 fragColor;
void main() { fragColor = vColor; }`;

/** Floats per vertex in a {@link ColourBatch} buffer: `[x, y, r, g, b, a]`. */
export const FLOATS_PER_VERT = constants.layout.floatsPerVert;

/**
 * Reusable drawer for coloured primitives (fans, line strips, points).
 *
 * @remarks
 * {@link ColourBatch.draw} uploads and draws in one go. A primitive drawn
 * several times with a nudge between passes (MilkDrop's thick lines) instead
 * calls {@link ColourBatch.upload} once and {@link ColourBatch.drawUploaded}
 * per pass with an offset, rather than re-uploading identical geometry.
 */
export class ColourBatch {
  private gl: WebGL2RenderingContext;
  private prog: Program;
  private vao: WebGLVertexArrayObject;
  private vbo: WebGLBuffer;
  private data: Float32Array;

  /** Compile the batch shader and allocate a vertex buffer for `maxVerts`. */
  constructor(gl: WebGL2RenderingContext, maxVerts = 4096) {
    this.gl = gl;
    this.prog = Program.link(gl, VS, FS);
    this.data = new Float32Array(maxVerts * FLOATS_PER_VERT);
    this.vao = gl.createVertexArray()!;
    this.vbo = gl.createBuffer()!;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 8);
    gl.bindVertexArray(null);
  }

  /** Mutable view of the vertex buffer for the caller to fill. */
  get buffer(): Float32Array {
    return this.data;
  }

  /** Upload the first `vertCount` verts of {@link buffer} to the GPU. */
  upload(vertCount: number): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferSubData(
      gl.ARRAY_BUFFER,
      0,
      this.data.subarray(0, vertCount * FLOATS_PER_VERT),
    );
  }

  /**
   * Draw verts already sent with {@link upload}, with blending.
   *
   * @param mode - GL primitive mode.
   * @param vertCount - Number of vertices to draw.
   * @param additive - Additive (`SRC_ALPHA, ONE`) rather than alpha blending.
   * @param pointSize - Point size in pixels (for `POINTS`).
   * @param offsetX - Clip-space x translation applied to every vertex.
   * @param offsetY - Clip-space y translation applied to every vertex.
   */
  drawUploaded(
    mode: number,
    vertCount: number,
    additive: boolean,
    pointSize = 1,
    offsetX = 0,
    offsetY = 0,
  ): void {
    const gl = this.gl;
    this.prog.use();
    gl.bindVertexArray(this.vao);
    gl.uniform1f(this.prog.loc("uPointSize"), pointSize);
    gl.uniform2f(this.prog.loc("uOffset"), offsetX, offsetY);
    gl.enable(gl.BLEND);
    if (additive) gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(mode, 0, vertCount);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }

  /** Upload `vertCount` verts and draw them as `mode`, with blending. */
  draw(
    mode: number,
    vertCount: number,
    additive: boolean,
    pointSize = 1,
  ): void {
    this.upload(vertCount);
    this.drawUploaded(mode, vertCount, additive, pointSize);
  }

  /** Delete the batch's GL resources. */
  dispose(): void {
    this.prog.dispose();
    this.gl.deleteVertexArray(this.vao);
    this.gl.deleteBuffer(this.vbo);
  }
}
