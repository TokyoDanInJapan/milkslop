/**
 * Draws custom shapes: n-sided polygons with a centre→edge colour gradient,
 * optional feedback-texture fill, and an optional outline border. Ported from
 * DrawCustomShapes (milkdropfs.cpp:2298). Textured shapes sample the previous
 * frame (the original's `m_lpVS[0]`) with UVs spun by `tex_ang` and scaled by
 * `tex_zoom`. The UVs are D3D-oriented so the fragment shader applies the
 * usual feedback v-flip.
 */

import { ColourBatch, FLOATS_PER_VERT } from "./ColourBatch.ts";
import { bindTexture2D, Program } from "./gl.ts";
import { THICK_PASSES, THICK_PASS_STEPS } from "./thickLines.ts";
import type { Aspect } from "./warp.ts";
import type { CompiledPreset, Inputs } from "../preset/CompiledPreset.ts";
import { constants } from "../config.ts";

const TWO_PI = Math.PI * 2;
const QUARTER = Math.PI * 0.25;

const TEX_VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aPos;
layout(location=1) in vec2 aUv;
layout(location=2) in vec4 aColor;
out vec2 vUv;
out vec4 vColor;
void main() {
  vUv = aUv;
  vColor = aColor;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const TEX_FS = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
in vec4 vColor;
out vec4 fragColor;
uniform sampler2D uTex;
void main() {
  // D3D-oriented UVs → flip v for the GL feedback texture
  vec3 t = texture(uTex, vec2(vUv.x, 1.0 - vUv.y)).rgb;
  fragColor = vec4(t * vColor.rgb, vColor.a);
}`;

const TEX_FLOATS = constants.layout.texFloatsPerVert; // [x, y, u, v, r, g, b, a]

/** Renders a preset's custom shapes into the feedback buffer. */
export class CustomShapes {
  private gl: WebGL2RenderingContext;
  private batch: ColourBatch;
  private texProg: Program;
  private texVao: WebGLVertexArrayObject;
  private texVbo: WebGLBuffer;
  private texData: Float32Array;

  /** Compile the textured-shape shader and allocate the vertex buffers. */
  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.batch = new ColourBatch(gl, 4096);
    this.texProg = Program.link(gl, TEX_VS, TEX_FS);
    this.texData = new Float32Array(128 * TEX_FLOATS); // sides ≤ 100 + centre + close
    this.texVao = gl.createVertexArray()!;
    this.texVbo = gl.createBuffer()!;
    gl.bindVertexArray(this.texVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.texVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.texData.byteLength, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, 32, 16);
    gl.bindVertexArray(null);
  }

  /** Draw one textured fan: verts already in this.texData. */
  private drawTextured(
    vertCount: number,
    source: WebGLTexture,
    additive: boolean,
  ): void {
    const gl = this.gl;
    this.texProg.use();
    gl.bindVertexArray(this.texVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.texVbo);
    gl.bufferSubData(
      gl.ARRAY_BUFFER,
      0,
      this.texData.subarray(0, vertCount * TEX_FLOATS),
    );
    bindTexture2D(gl, 0, source);
    gl.uniform1i(this.texProg.loc("uTex"), 0);
    gl.enable(gl.BLEND);
    if (additive) gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    else gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.TRIANGLE_FAN, 0, vertCount);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }

  /**
   * Run and draw every custom shape in `preset` into the currently-bound buffer.
   *
   * @param preset - Compiled preset supplying the per-frame shape code.
   * @param mainQ - The main per-frame q-variable values (q1..q32).
   * @param inputs - Host inputs (time, bass, and so on) for the EEL code.
   * @param aspect - Aspect-ratio correction factors for the output.
   * @param texSizeX - Render target width in pixels.
   * @param texSizeY - Render target height in pixels.
   * @param sourceTex - Previous-frame texture sampled by textured shapes. When
   *   omitted, textured fills are skipped.
   */
  render(
    preset: CompiledPreset,
    mainQ: Float64Array,
    inputs: Inputs,
    aspect: Aspect,
    texSizeX: number,
    texSizeY: number,
    sourceTex?: WebGLTexture,
  ): void {
    const buf = this.batch.buffer;
    const tex = this.texData;
    const xInc = 2 / texSizeX;
    const yInc = 2 / texSizeY;
    const aspectY = aspect.aspectY;

    for (const shape of preset.shapes) {
      const instances = shape.spec.instances;
      for (let inst = 0; inst < instances; inst++) {
        const p = shape.runPerFrame(inst, mainQ, inputs);
        if (p.a <= 0 && p.a2 <= 0 && p.borderA <= 0) continue;

        const sides = p.sides;
        const cx = p.x * 2 - 1;
        const cy = p.y * -2 + 1;

        // triangle fan: centre + sides perimeter verts + closing vert.
        // Perimeter UVs (textured fill) spin with tex_ang and zoom with
        // tex_zoom, exactly as in the original (milkdropfs.cpp:2403-2406).
        if (p.textured && sourceTex !== undefined) {
          const zoom = p.texZoom || 1;
          tex[0] = cx;
          tex[1] = cy;
          tex[2] = 0.5;
          tex[3] = 0.5;
          tex[4] = p.r;
          tex[5] = p.g;
          tex[6] = p.b;
          tex[7] = p.a;
          for (let j = 0; j <= sides; j++) {
            // `j % sides` wraps the last vertex round to close the fan
            const t = (j % sides) / sides;
            const ang = t * TWO_PI + p.ang + QUARTER;
            const texAng = t * TWO_PI + p.texAng + QUARTER;
            const o = (j + 1) * TEX_FLOATS;
            tex[o] = cx + p.rad * Math.cos(ang) * aspectY;
            tex[o + 1] = cy + p.rad * Math.sin(ang);
            tex[o + 2] = 0.5 + ((0.5 * Math.cos(texAng)) / zoom) * aspectY;
            tex[o + 3] = 0.5 + (0.5 * Math.sin(texAng)) / zoom;
            tex[o + 4] = p.r2;
            tex[o + 5] = p.g2;
            tex[o + 6] = p.b2;
            tex[o + 7] = p.a2;
          }
          this.drawTextured(sides + 2, sourceTex, p.additive);
        } else {
          buf[0] = cx;
          buf[1] = cy;
          buf[2] = p.r;
          buf[3] = p.g;
          buf[4] = p.b;
          buf[5] = p.a;
          for (let j = 0; j <= sides; j++) {
            const t = (j % sides) / sides;
            const ang = t * TWO_PI + p.ang + QUARTER;
            const o = (j + 1) * FLOATS_PER_VERT;
            buf[o] = cx + p.rad * Math.cos(ang) * aspectY;
            buf[o + 1] = cy + p.rad * Math.sin(ang);
            buf[o + 2] = p.r2;
            buf[o + 3] = p.g2;
            buf[o + 4] = p.b2;
            buf[o + 5] = p.a2;
          }
          this.batch.draw(
            WebGL2RenderingContext.TRIANGLE_FAN,
            sides + 2,
            p.additive,
          );
        }

        // border outline: built and uploaded once, then drawn once per thick
        // pass with the pass's offset applied in the vertex shader
        if (p.borderA > 0) {
          for (let j = 0; j <= sides; j++) {
            const t = (j % sides) / sides;
            const ang = t * TWO_PI + p.ang + QUARTER;
            const o = j * FLOATS_PER_VERT;
            buf[o] = cx + p.rad * Math.cos(ang) * aspectY;
            buf[o + 1] = cy + p.rad * Math.sin(ang);
            buf[o + 2] = p.borderR;
            buf[o + 3] = p.borderG;
            buf[o + 4] = p.borderB;
            buf[o + 5] = p.borderA;
          }
          this.batch.upload(sides + 1);
          const its = p.thick ? THICK_PASSES : 1;
          for (let it = 0; it < its; it++) {
            // Absolute (not cumulative): each pass is offset from the base
            // position. See thickLines.ts.
            const step = THICK_PASS_STEPS[it]!;
            this.batch.drawUploaded(
              WebGL2RenderingContext.LINE_STRIP,
              sides + 1,
              p.additive,
              1,
              step[0] * xInc,
              step[1] * yInc,
            );
          }
        }
      }
    }
  }

  /** Delete the GL resources. */
  dispose(): void {
    this.batch.dispose();
    this.texProg.dispose();
    this.gl.deleteVertexArray(this.texVao);
    this.gl.deleteBuffer(this.texVbo);
  }
}
