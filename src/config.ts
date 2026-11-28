/**
 * Typed accessor for the root `config.yaml` - the single source of truth for
 * Milkslop's global values (tunable parameters and faithful-port engine
 * constants). The YAML is loaded at build time by the Vite yaml plugin (see
 * `vite.config.ts`), so these values are available synchronously at module
 * evaluation and usable from pure functions and unit tests alike.
 *
 * Modules across `src/` re-export their named constants from here rather than
 * hardcoding them. Edit `config.yaml`, not the call sites.
 */

import raw from "../config.yaml";

/** User-facing tunables (analogues of MilkDrop's milk2.ini settings). */
export interface Tunables {
  timeBetweenPresets: number;
  fastModeInterval: number;
  blendDuration: number;
  shuffle: boolean;
  hardCutsEnabled: boolean;
  hardCutLoudness: number;
  hardCutHalflife: number;
  meshGridX: number;
  meshGridY: number;
  /** Upper bound on the internal render resolution, in pixels (w × h). */
  maxRenderPixels: number;
}

/** Faithful-port engine constants and structural invariants. */
export interface Constants {
  eel: {
    closefact: number;
    maxLoop: number;
    megabufBlock: number;
    megabufMaxBlocks: number;
    numQVars: number;
    numTVars: number;
  };
  preset: {
    maxCustomWaves: number;
    maxCustomShapes: number;
    defaultRating: number;
    maxShapeInstances: number;
  };
  audio: {
    waveSamples: number;
    bassEdge: number;
    midEdge: number;
    avgTimeConstant: number;
    attTimeConstant: number;
  };
  warp: {
    /** Per-coefficient `[base, amp, freq, phase]` rows (length 4). */
    coefficients: [number, number, number, number][];
  };
  blur: {
    /** 16-tap symmetric weights, centre first (length 8). */
    kernel: number[];
    minDistance: number;
    edgeDarkenScale: number;
  };
  waveform: { numSamples: number };
  motionVectors: { maxX: number; maxY: number };
  borders: {
    vertsPerBorder: number;
    darkenCenterHalfSize: number;
    darkenCenterAlpha: number;
  };
  noise: {
    size2D: number;
    sizeLite: number;
    size3D: number;
    zoom2D: number[];
    zoom3D: number[];
    rangeZoomed: number;
    rangePlain: number;
  };
  hardCut: { decayConstant: number };
  layout: { floatsPerVert: number; texFloatsPerVert: number };
}

/** The full parsed configuration. */
export interface Config {
  tunables: Tunables;
  constants: Constants;
}

/**
 * Leaf type expected at a config path: a primitive, an array of numbers, or
 * an array of `[base, amp, freq, phase]` rows.
 */
type LeafSpec =
  | "number"
  | "positive number"
  | "positive integer"
  | "boolean"
  | "number[8]"
  | "positive integer[3]"
  | "positive integer[2]"
  | "vec4[4]";
/** Expected shape of a config subtree: nested groups with typed leaves. */
interface GroupSpec {
  [key: string]: LeafSpec | GroupSpec;
}

/** Expected shape of the whole file - mirrors {@link Config}. */
const CONFIG_SPEC: GroupSpec = {
  tunables: {
    timeBetweenPresets: "positive number",
    fastModeInterval: "positive number",
    // 0 is meaningful: switch presets instantly, with no crossfade
    blendDuration: "number",
    shuffle: "boolean",
    hardCutsEnabled: "boolean",
    hardCutLoudness: "number",
    hardCutHalflife: "positive number",
    meshGridX: "positive integer",
    meshGridY: "positive integer",
    maxRenderPixels: "positive integer",
  },
  constants: {
    eel: {
      closefact: "positive number",
      maxLoop: "positive integer",
      megabufBlock: "positive integer",
      megabufMaxBlocks: "positive integer",
      numQVars: "positive integer",
      numTVars: "positive integer",
    },
    preset: {
      maxCustomWaves: "positive integer",
      maxCustomShapes: "positive integer",
      defaultRating: "number",
      maxShapeInstances: "positive integer",
    },
    audio: {
      waveSamples: "positive integer",
      bassEdge: "number",
      midEdge: "number",
      avgTimeConstant: "positive number",
      attTimeConstant: "positive number",
    },
    warp: { coefficients: "vec4[4]" },
    blur: {
      kernel: "number[8]",
      minDistance: "positive number",
      edgeDarkenScale: "number",
    },
    waveform: { numSamples: "positive integer" },
    motionVectors: { maxX: "positive integer", maxY: "positive integer" },
    borders: {
      vertsPerBorder: "positive integer",
      darkenCenterHalfSize: "positive number",
      darkenCenterAlpha: "number",
    },
    noise: {
      size2D: "positive integer",
      sizeLite: "positive integer",
      size3D: "positive integer",
      zoom2D: "positive integer[3]",
      zoom3D: "positive integer[2]",
      rangeZoomed: "positive integer",
      rangePlain: "positive integer",
    },
    hardCut: { decayConstant: "number" },
    layout: {
      floatsPerVert: "positive integer",
      texFloatsPerVert: "positive integer",
    },
  },
};

/** Collect every mismatch between `value` and `spec` into `errors`. */
function checkShape(
  value: unknown,
  spec: LeafSpec | GroupSpec,
  path: string,
  errors: string[],
): void {
  if (spec === "boolean") {
    if (typeof value !== "boolean") errors.push(`${path}: expected boolean`);
    return;
  }
  if (
    spec === "number" ||
    spec === "positive number" ||
    spec === "positive integer"
  ) {
    if (typeof value !== "number") errors.push(`${path}: expected number`);
    else if (!Number.isFinite(value))
      errors.push(`${path}: expected a finite number`);
    else if (
      (spec !== "number" && value <= 0) ||
      (spec === "positive integer" && !Number.isSafeInteger(value))
    )
      errors.push(`${path}: expected a ${spec}`);
    return;
  }
  if (
    spec === "number[8]" ||
    spec === "positive integer[3]" ||
    spec === "positive integer[2]"
  ) {
    const length =
      spec === "number[8]" ? 8 : spec === "positive integer[3]" ? 3 : 2;
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected an array of length ${length}`);
      return;
    }
    if (value.length !== length)
      errors.push(`${path}: expected an array of length ${length}`);
    for (let i = 0; i < value.length; i++)
      checkShape(
        value[i],
        spec === "number[8]" ? "number" : "positive integer",
        `${path}[${i}]`,
        errors,
      );
    return;
  }
  if (spec === "vec4[4]") {
    if (!Array.isArray(value) || value.length !== 4) {
      errors.push(
        `${path}: expected an array of [base, amp, freq, phase] with 4 rows`,
      );
    }
    if (!Array.isArray(value)) return;
    for (let i = 0; i < value.length; i++) {
      const row: unknown = value[i];
      if (!Array.isArray(row) || row.length !== 4) {
        errors.push(`${path}[${i}]: expected a row of length 4`);
      }
      if (!Array.isArray(row)) continue;
      for (let j = 0; j < row.length; j++)
        checkShape(row[j], "number", `${path}[${i}][${j}]`, errors);
    }
    return;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    errors.push(`${path}: expected a mapping`);
    return;
  }
  for (const [key, sub] of Object.entries(spec))
    checkShape(
      (value as Record<string, unknown>)[key],
      sub,
      path ? `${path}.${key}` : key,
      errors,
    );
}

/**
 * Validate the parsed YAML against the expected {@link Config} shape.
 * Throws (listing every missing, mistyped or invalid path) rather than letting a
 * malformed `config.yaml` surface as a confusing failure at some use-site.
 */
export function validateConfig(value: unknown): Config {
  const errors: string[] = [];
  checkShape(value, CONFIG_SPEC, "", errors);
  if (errors.length > 0)
    throw new Error(`Invalid config.yaml:\n  ${errors.join("\n  ")}`);
  return value as Config;
}

const config = validateConfig(raw);

/** Tunable parameters (see {@link Tunables}). */
export const tunables: Tunables = config.tunables;

/** Engine constants (see {@link Constants}). */
export const constants: Constants = config.constants;

export default config;
