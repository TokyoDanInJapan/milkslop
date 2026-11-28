import { describe, it, expect } from "vitest";
import config, { validateConfig, tunables, constants } from "../src/config.ts";

describe("config.yaml validation", () => {
  it("accepts the committed config.yaml", () => {
    expect(validateConfig(config)).toBe(config);
    expect(tunables.meshGridX).toBeGreaterThan(0);
    expect(constants.eel.numQVars).toBeGreaterThan(0);
  });

  it("rejects a non-mapping root", () => {
    expect(() => validateConfig(null)).toThrow(/expected a mapping/);
    expect(() => validateConfig("nope")).toThrow(/Invalid config\.yaml/);
  });

  it("reports every missing or mistyped path with its location", () => {
    const broken = structuredClone(config) as unknown as {
      tunables: { shuffle: unknown; meshGridX: unknown };
      constants: { warp: { coefficients: unknown } };
    };
    broken.tunables.shuffle = "yes";
    broken.tunables.meshGridX = undefined;
    broken.constants.warp.coefficients = [[1, 2, 3]]; // row too short
    let message = "";
    try {
      validateConfig(broken);
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toContain("tunables.shuffle: expected boolean");
    expect(message).toContain("tunables.meshGridX: expected number");
    expect(message).toContain(
      "constants.warp.coefficients: expected an array of [base, amp, freq, phase]",
    );
  });
});

function withValue(path: string, value: unknown): unknown {
  const broken: unknown = structuredClone(config);
  const parts = path.split(".");
  let group = broken as Record<string, unknown>;
  for (const part of parts.slice(0, -1))
    group = group[part] as Record<string, unknown>;
  group[parts.at(-1)!] = value;
  return broken;
}

describe("config numeric constraints", () => {
  it.each([NaN, Infinity, -Infinity])(
    "rejects non-finite values (%s) throughout the config",
    (value) => {
      for (const path of [
        "tunables.hardCutLoudness",
        "tunables.meshGridX",
        "constants.hardCut.decayConstant",
        "constants.blur.kernel.3",
        "constants.warp.coefficients.2.1",
        "constants.noise.zoom2D.1",
        "constants.noise.zoom3D.0",
      ]) {
        expect(() => validateConfig(withValue(path, value))).toThrow(
          "finite number",
        );
      }
    },
  );

  it.each([
    "tunables.meshGridX",
    "tunables.meshGridY",
    "constants.eel.maxLoop",
    "constants.eel.megabufBlock",
    "constants.eel.megabufMaxBlocks",
    "constants.eel.numQVars",
    "constants.eel.numTVars",
    "constants.preset.maxCustomWaves",
    "constants.preset.maxCustomShapes",
    "constants.preset.maxShapeInstances",
    "constants.audio.waveSamples",
    "constants.waveform.numSamples",
    "constants.motionVectors.maxX",
    "constants.motionVectors.maxY",
    "constants.borders.vertsPerBorder",
    "constants.noise.size2D",
    "constants.noise.sizeLite",
    "constants.noise.size3D",
    "constants.noise.zoom2D.0",
    "constants.noise.zoom3D.1",
    "constants.noise.rangeZoomed",
    "constants.noise.rangePlain",
    "tunables.maxRenderPixels",
    "constants.layout.floatsPerVert",
    "constants.layout.texFloatsPerVert",
  ])("requires positive integral counts and sizes at %s", (path) => {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(() => validateConfig(withValue(path, value))).toThrow(
        "positive integer",
      );
  });

  it.each([
    "tunables.timeBetweenPresets",
    "tunables.fastModeInterval",
    "tunables.hardCutHalflife",
    "constants.audio.avgTimeConstant",
    "constants.audio.attTimeConstant",
    "constants.eel.closefact",
    "constants.blur.minDistance",
    "constants.borders.darkenCenterHalfSize",
  ])("requires a positive value at %s", (path) => {
    for (const value of [0, -0.5])
      expect(() => validateConfig(withValue(path, value))).toThrow(
        `${path}: expected a positive number`,
      );
    expect(() => validateConfig(withValue(path, 0.25))).not.toThrow();
  });

  it.each([
    ["constants.blur.kernel", 8],
    ["constants.noise.zoom2D", 3],
    ["constants.noise.zoom3D", 2],
  ] as const)("requires the exact array length at %s", (path, length) => {
    for (const size of [0, length - 1, length + 1])
      expect(() =>
        validateConfig(
          withValue(
            path,
            Array.from({ length: size }, () => 1),
          ),
        ),
      ).toThrow(`${path}: expected an array of length ${length}`);
  });

  it("requires exactly four warp rows of four coefficients", () => {
    for (const length of [0, 3, 5])
      expect(() =>
        validateConfig(
          withValue(
            "constants.warp.coefficients",
            Array.from({ length }, () => [1, 2, 3, 4]),
          ),
        ),
      ).toThrow("with 4 rows");
    for (const row of [[], [1, 2, 3], [1, 2, 3, 4, 5], null])
      expect(() =>
        validateConfig(withValue("constants.warp.coefficients.1", row)),
      ).toThrow("coefficients[1]: expected a row of length 4");
  });

  it("allows signed coefficients, a negative decay exponent and zero alpha", () => {
    const valid = structuredClone(config);
    valid.constants.warp.coefficients[0] = [-1, 0, 1.5, -2];
    valid.constants.borders.darkenCenterAlpha = 0;
    expect(validateConfig(valid)).toBe(valid);
  });

  it("rejects arrays in place of mappings", () => {
    expect(() => validateConfig(withValue("constants.audio", []))).toThrow(
      "constants.audio: expected a mapping",
    );
  });

  it("accepts a zero blend duration (instant preset switches)", () => {
    expect(() =>
      validateConfig(withValue("tunables.blendDuration", 0)),
    ).not.toThrow();
  });
});
