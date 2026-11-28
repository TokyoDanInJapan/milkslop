/**
 * State shared across all preset code that runs against the same "world".
 *
 * @remarks
 * MilkDrop keeps two pieces of state alive between presets so a new preset can
 * read values a previous one left behind:
 *
 * - `gmegabuf` - the global RAM block (`gmem`), shared by every preset.
 * - `reg00..reg99` - 100 global registers, persisted across presets.
 *
 * A fresh {@link Globals} instance is convenient for isolated unit tests.
 */

import { Megabuf } from "./megabuf.ts";

/**
 * Total `loop()`/`while()` iterations allowed per frame across all of a
 * preset's code. Far above anything a real preset needs (a full 1,048,576
 * iteration loop on every mesh vertex would exceed it), low enough to keep a
 * runaway preset to a fraction of a second.
 */
export const FRAME_LOOP_BUDGET = 20_000_000;

/** The cross-preset global RAM block, register file, and frame loop allowance. */
export class Globals {
  /** The global RAM block (`gmegabuf` / `gmem`). */
  readonly gmegabuf = new Megabuf();
  /** The 100 global registers `reg00`..`reg99`. */
  readonly regs = new Float64Array(100);
  /**
   * Loop iterations still available this frame, shared by every `loop()` and
   * `while()` in every context using these globals.
   *
   * @remarks
   * Each loop is individually capped, but nested loops multiply and per-pixel
   * code runs once per mesh vertex, so without a shared allowance a preset can
   * stall the page. When it runs out, loops simply stop iterating (the same
   * silent truncation as the per-loop cap). The host refills it with
   * {@link Globals.beginFrame} before each frame.
   */
  loopBudget = FRAME_LOOP_BUDGET;

  /** Refill the per-frame loop allowance. Call once before each frame's code. */
  beginFrame(): void {
    this.loopBudget = FRAME_LOOP_BUDGET;
  }

  /** Clear the global RAM block and zero all registers. */
  reset(): void {
    this.gmegabuf.free();
    this.regs.fill(0);
    this.beginFrame();
  }
}

/**
 * Classify a variable name as a global register `reg00`..`reg99`.
 *
 * @param name - Lower-cased variable name.
 * @returns The register index 0–99, or `-1` if `name` is not a global register.
 */
export function globalRegIndex(name: string): number {
  if (name.length === 5 && name.startsWith("reg")) {
    const a = name.charCodeAt(3);
    const b = name.charCodeAt(4);
    if (a >= 48 && a <= 57 && b >= 48 && b <= 57) {
      return (a - 48) * 10 + (b - 48);
    }
  }
  return -1;
}
