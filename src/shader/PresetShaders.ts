/**
 * Preset shader programs: turning a preset's HLSL into a linked GLSL program
 * with its uniform binding plan, and a shared cache of the results.
 *
 * @remarks
 * Building a preset shader has three costs: transpiling (CPU), compiling and
 * linking (driver), and resolving uniforms. All three used to happen
 * synchronously inside the frame that began a transition, and again on every
 * revisit. Here:
 *
 * - {@link prepareShader} memoises the transpiled source per preset shader.
 * - {@link PresetShaderCache.prewarm} issues the compile and link without
 *   waiting, so a preset prepared ahead of time compiles in the background.
 * - {@link PresetShaderCache.acquire} hands out a shared, reference-counted
 *   program. A preset seen recently costs nothing to load again.
 */

import {
  abandonProgram,
  finishProgram,
  FULLSCREEN_VS,
  Program,
  programReady,
  startProgram,
  type PendingProgram,
} from "../render/gl.ts";
import type { NoiseTextures } from "../render/NoiseTextures.ts";
import { ShaderBinding } from "./bindUniforms.ts";
import {
  buildFragmentShader,
  userSamplersOf,
  type ShaderKind,
} from "./environment.ts";
import { transpile } from "./transpile.ts";

// VS for the warp-shader path: pre-flips v so the transpiled shader's
// texture(sampler_main, uv) stays consistent with the GL feedback orientation.
const WARP_SHADER_VS = /* glsl */ `#version 300 es
layout(location=0) in vec2 aPos;
layout(location=1) in vec2 aUv;
out vec2 vUv;
void main() {
  vUv = vec2(aUv.x, 1.0 - aUv.y);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

/**
 * The vertex shader a preset shader of `kind` is linked against.
 *
 * @param kind - `"warp"` (drawn on the warp mesh) or `"comp"` (fullscreen).
 * @returns The GLSL vertex-shader source.
 */
export function vertexShaderFor(kind: ShaderKind): string {
  return kind === "warp" ? WARP_SHADER_VS : FULLSCREEN_VS;
}

/** A preset shader transpiled to GLSL and ready to compile. */
export interface PreparedShader {
  /** Which pass the shader is for. */
  kind: ShaderKind;
  /** The complete GLSL fragment shader. */
  fragment: string;
  /** User (image) samplers the shader declares, for example `sampler_pifano`. */
  userSamplers: readonly string[];
}

/** Outcome of {@link prepareShader}: the shader, or why it could not be built. */
export type PrepareResult =
  { ok: true; shader: PreparedShader } | { ok: false; message: string };

const MAX_PREPARED = 64;
// insertion-ordered: the first key is the least recently used
const prepared = new Map<string, PrepareResult>();

/**
 * Transpile one preset shader to a complete GLSL fragment shader.
 *
 * @remarks
 * Pure and memoised (the most recent {@link MAX_PREPARED} results are kept),
 * so revisiting a preset - or preparing it ahead of a transition and then
 * loading it - transpiles once. A failure is memoised too.
 *
 * @param source - The preset's HLSL shader text.
 * @param kind - Whether this is the warp or composite shader.
 * @returns The prepared shader, or the transpile error.
 */
export function prepareShader(source: string, kind: ShaderKind): PrepareResult {
  const key = `${kind}\n${source}`;
  let result = prepared.get(key);
  if (result) {
    // refresh recency
    prepared.delete(key);
    prepared.set(key, result);
    return result;
  }
  try {
    const r = transpile(source);
    result = {
      ok: true,
      shader: {
        kind,
        fragment: buildFragmentShader(r, kind),
        userSamplers: userSamplersOf(r.samplers),
      },
    };
  } catch (err) {
    result = { ok: false, message: String(err) };
  }
  prepared.set(key, result);
  if (prepared.size > MAX_PREPARED) {
    const oldest = prepared.keys().next().value;
    if (oldest !== undefined) prepared.delete(oldest);
  }
  return result;
}

/** A linked preset shader with its uniform binding plan. Shared; do not dispose. */
export interface PresetShader {
  /** The linked program. */
  readonly program: Program;
  /** Which uniforms and samplers it uses, and how to bind them. */
  readonly binding: ShaderBinding;
}

interface Entry {
  key: string;
  /** Compile + link issued, status not yet read. */
  pending: PendingProgram | null;
  shader: PresetShader | null;
  /** The compile/link failure, kept so a retry does not recompile. */
  error: string | null;
  /** Renderers currently holding {@link Entry.shader}. */
  refs: number;
}

/**
 * A reference-counted cache of linked preset shaders for one GL context,
 * shared by every renderer.
 *
 * @remarks
 * Unreferenced programs stay cached (up to `capacity`) so a recently-shown
 * preset reloads instantly. Beyond that the least recently used unreferenced
 * ones are deleted. Programs in use are never evicted.
 */
export class PresetShaderCache {
  // insertion-ordered: the first key is the least recently used
  private entries = new Map<string, Entry>();
  private byShader = new Map<PresetShader, Entry>();
  private gl: WebGL2RenderingContext;
  private noise: NoiseTextures | null;
  private capacity: number;

  /**
   * @param gl - The WebGL2 context.
   * @param noise - Noise textures bound to every shader's noise samplers.
   * @param capacity - How many programs to keep, counting those in use.
   */
  constructor(
    gl: WebGL2RenderingContext,
    noise: NoiseTextures | null,
    capacity = 24,
  ) {
    this.gl = gl;
    this.noise = noise;
    this.capacity = capacity;
  }

  /**
   * Start compiling `shader` without waiting for the result, so a later
   * {@link acquire} finds it ready. Does nothing if it is already cached.
   */
  prewarm(shader: PreparedShader): void {
    this.entry(shader);
    this.trim();
  }

  /**
   * Whether {@link acquire} would return without waiting for the driver.
   *
   * @returns `true` if `shader` is linked, has failed, or its background
   *   compile has finished.
   */
  isReady(shader: PreparedShader): boolean {
    const e = this.entries.get(keyOf(shader));
    if (!e) return false;
    return e.pending === null || programReady(this.gl, e.pending);
  }

  /**
   * Get the linked program for `shader`, compiling it now if necessary (which
   * blocks until the driver finishes). Pair every call with {@link release}.
   *
   * @throws Error with the driver's log if the shader fails to compile or link.
   */
  acquire(shader: PreparedShader): PresetShader {
    const e = this.entry(shader);
    if (e.pending) {
      const pending = e.pending;
      e.pending = null;
      try {
        const program = new Program(this.gl, finishProgram(this.gl, pending));
        e.shader = {
          program,
          binding: new ShaderBinding(
            this.gl,
            program.loc,
            shader.userSamplers,
            this.noise,
          ),
        };
        this.byShader.set(e.shader, e);
      } catch (err) {
        e.error = err instanceof Error ? err.message : String(err);
      }
    }
    if (!e.shader) {
      this.trim();
      throw new Error(e.error ?? "shader unavailable");
    }
    e.refs++;
    this.trim();
    return e.shader;
  }

  /** Give back a shader from {@link acquire}. It stays cached for reuse. */
  release(shader: PresetShader): void {
    const e = this.byShader.get(shader);
    if (!e) return;
    e.refs = Math.max(0, e.refs - 1);
    this.trim();
  }

  /** Delete every cached program. Nothing acquired may be used afterwards. */
  dispose(): void {
    for (const e of this.entries.values()) this.destroy(e);
    this.entries.clear();
    this.byShader.clear();
  }

  /** Find or create (and start compiling) the entry, marking it most recent. */
  private entry(shader: PreparedShader): Entry {
    const key = keyOf(shader);
    let e = this.entries.get(key);
    if (e) {
      this.entries.delete(key);
    } else {
      e = { key, pending: null, shader: null, error: null, refs: 0 };
      try {
        e.pending = startProgram(
          this.gl,
          vertexShaderFor(shader.kind),
          shader.fragment,
        );
      } catch (err) {
        e.error = err instanceof Error ? err.message : String(err);
      }
    }
    this.entries.set(key, e);
    return e;
  }

  /** Evict least-recently-used unreferenced entries beyond the capacity. */
  private trim(): void {
    if (this.entries.size <= this.capacity) return;
    for (const e of this.entries.values()) {
      if (this.entries.size <= this.capacity) break;
      if (e.refs > 0) continue;
      this.destroy(e);
      this.entries.delete(e.key);
    }
  }

  private destroy(e: Entry): void {
    if (e.pending) abandonProgram(this.gl, e.pending);
    if (e.shader) {
      this.byShader.delete(e.shader);
      e.shader.program.dispose();
    }
    e.pending = null;
    e.shader = null;
  }
}

function keyOf(shader: PreparedShader): string {
  return `${shader.kind}\n${shader.fragment}`;
}
