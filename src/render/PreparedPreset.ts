/**
 * Everything about a preset that can be worked out without a GL context:
 * parsing, compiling its equations, and transpiling its shaders.
 *
 * @remarks
 * Splitting this from {@link Renderer.loadPreset} is what lets the visualiser
 * prepare the next preset during a quiet moment (and start its shaders
 * compiling in the background) instead of doing all of it inside the frame
 * that begins the transition.
 */

import { CompiledPreset, parseMilk } from "../preset/index.ts";
import type { Globals } from "../eel/index.ts";
import { prepareShader, type PreparedShader } from "../shader/PresetShaders.ts";

/** A preset shader that failed to transpile/compile, with the fallback engaged. */
export interface ShaderCompileError {
  /** which shader stage failed */
  stage: "warp" | "comp";
  /** the underlying transpile/compile error message */
  message: string;
}

/** A preset parsed, compiled and transpiled, ready for a renderer to load. */
export interface PreparedPreset {
  /** The compiled equations (fresh state: load it into one renderer only). */
  compiled: CompiledPreset;
  /** The warp shader, or `null` if the preset has none (or it failed). */
  warp: PreparedShader | null;
  /** The composite shader, or `null` if the preset has none (or it failed). */
  comp: PreparedShader | null;
  /** Shader stages that failed to transpile (they use the no-shader path). */
  shaderErrors: ShaderCompileError[];
}

/**
 * Parse, compile and transpile a preset.
 *
 * @remarks
 * Never throws for bad preset content: an equation block that fails to compile
 * is skipped and listed in `compiled.errors`, and a shader that fails to
 * transpile is listed in `shaderErrors` and falls back to the no-shader path.
 *
 * @param source - The `.milk` text.
 * @param name - The preset's name (used in parse diagnostics).
 * @param globals - Cross-preset globals (`gmegabuf`, `reg00`..`reg99`).
 * @returns The prepared preset.
 */
export function preparePreset(
  source: string,
  name?: string,
  globals?: Globals,
): PreparedPreset {
  const state = parseMilk(source, name);
  const compiled = new CompiledPreset(state, globals);
  const shaderErrors: ShaderCompileError[] = [];

  const stage = (
    kind: "warp" | "comp",
    version: number,
    code: string,
  ): PreparedShader | null => {
    if (!(version > 0) || !code.trim()) return null;
    const r = prepareShader(code, kind);
    if (r.ok) return r.shader;
    shaderErrors.push({ stage: kind, message: r.message });
    return null;
  };

  return {
    compiled,
    warp: stage("warp", state.warpPSVersion, state.warpShader),
    comp: stage("comp", state.compPSVersion, state.compShader),
    shaderErrors,
  };
}
