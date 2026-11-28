import { describe, it, expect } from "vitest";
import { fitRenderSize } from "../src/app/renderSize.ts";
import { targetSize } from "../src/render/RenderTarget.ts";
import { thickPassOffset, THICK_PASSES } from "../src/render/thickLines.ts";
import { applyThickPass } from "../src/render/thickLines.ts";

describe("fitRenderSize", () => {
  it("leaves a size within budget unchanged", () => {
    expect(fitRenderSize(1920, 1080, 3_686_400)).toEqual({ w: 1920, h: 1080 });
    expect(fitRenderSize(2560, 1440, 3_686_400)).toEqual({ w: 2560, h: 1440 });
  });

  it("scales an over-budget size down, keeping the aspect ratio", () => {
    const { w, h } = fitRenderSize(3840, 2160, 3_686_400);
    expect(w * h).toBeLessThanOrEqual(3_686_400);
    expect(w).toBe(2560);
    expect(h).toBe(1440);
    const tall = fitRenderSize(2160, 3840, 3_686_400);
    expect(tall.w / tall.h).toBeCloseTo(2160 / 3840, 2);
  });

  it("never returns less than 1×1 and floors fractional input", () => {
    expect(fitRenderSize(0, 0, 100)).toEqual({ w: 1, h: 1 });
    expect(fitRenderSize(10.9, 4.2, 1000)).toEqual({ w: 10, h: 4 });
    expect(fitRenderSize(100000, 1, 10).h).toBe(1);
  });

  it("treats a non-positive budget as no limit", () => {
    expect(fitRenderSize(4000, 3000, 0)).toEqual({ w: 4000, h: 3000 });
  });
});

describe("targetSize", () => {
  it("normalises to whole pixels, at least 1", () => {
    // blur levels are base/2, /4, /8: odd bases give fractional requests
    expect(targetSize(1921 / 2)).toBe(960);
    expect(targetSize(0.4)).toBe(1);
    expect(targetSize(-3)).toBe(1);
    expect(targetSize(NaN)).toBe(1);
    expect(targetSize(17)).toBe(17);
  });
});

describe("thickPassOffset", () => {
  it("matches where the cumulative in-place passes leave a vertex", () => {
    // the shader-offset path must draw exactly what rewriting the buffer did
    const v = new Float32Array([0, 0]);
    for (let pass = 0; pass < THICK_PASSES; pass++) {
      applyThickPass(v, 1, 2, pass, 1, 1);
      expect([...thickPassOffset(pass)]).toEqual([v[0], v[1]]);
    }
  });

  it("is the origin for the first and any out-of-range pass", () => {
    expect([...thickPassOffset(0)]).toEqual([0, 0]);
    expect([...thickPassOffset(99)]).toEqual([0, 0]);
  });
});
