/**
 * NS-EEL RAM (`megabuf` / `gmegabuf`): a large, lazily-allocated array of
 * doubles.
 *
 * @remarks
 * Faithful to `ns-eel2/nseel-ram.c`: addresses are floored to integers, reads of
 * never-written cells return 0, and storage is allocated in blocks on demand.
 * The global cap matches ns-eel's default of 128 blocks × 65536 = 8,388,608
 * slots.
 */

import { constants } from "../config.ts";

const BLOCK = constants.eel.megabufBlock;
const MAX_BLOCKS = constants.eel.megabufMaxBlocks;

/** Total addressable size of a {@link Megabuf} (128 × 65536). */
export const MEGABUF_SIZE = BLOCK * MAX_BLOCKS;

/**
 * Clip a `[dest, dest + len)` run to the addressable range.
 *
 * @returns The first in-range address and cell count, or `null` when nothing
 *   in range remains (or an argument is not finite).
 */
function clipRange(
  dest: number,
  len: number,
): { start: number; count: number } | null {
  if (!Number.isFinite(dest) || !(len > 0)) return null;
  const d = Math.floor(dest);
  // Intersect the requested run with the buffer. The length is not capped
  // first: a run starting far below zero can still reach in-range cells, and
  // an infinite length simply runs to the end.
  const start = Math.max(0, d);
  const end = Math.min(MEGABUF_SIZE, d + Math.floor(len));
  return end > start ? { start, count: end - start } : null;
}

/**
 * A sparse, block-allocated array of `f64` cells implementing the `megabuf` /
 * `gmegabuf` intrinsics and `memset` / `memcpy` / `freembuf`.
 */
export class Megabuf {
  private blocks: (Float64Array | undefined)[] = new Array<
    Float64Array | undefined
  >(MAX_BLOCKS);

  /**
   * Read the cell at a (floored) index.
   *
   * @param index - Address. Fractional values are floored.
   * @returns The stored value, or 0 if out of range or never written.
   */
  get(index: number): number {
    const i = Math.floor(index);
    if (i < 0 || i >= MEGABUF_SIZE) return 0;
    const b = this.blocks[(i / BLOCK) | 0];
    return b ? b[i % BLOCK]! : 0;
  }

  /**
   * Write a value at a (floored) index. Out-of-range writes are ignored.
   *
   * @param index - Address. Fractional values are floored.
   * @param value - Value to store.
   * @returns `value` (so the intrinsic can be used as an expression).
   */
  set(index: number, value: number): number {
    const i = Math.floor(index);
    if (i < 0 || i >= MEGABUF_SIZE) return value;
    const bi = (i / BLOCK) | 0;
    let b = this.blocks[bi];
    if (!b) {
      b = new Float64Array(BLOCK);
      this.blocks[bi] = b;
    }
    b[i % BLOCK] = value;
    return value;
  }

  /**
   * Fill `len` cells starting at `dest` with `value` (the `memset` intrinsic).
   *
   * @remarks
   * Non-finite arguments are ignored and the run is clipped to the addressable
   * range, then filled a block at a time - so a length such as `1/0` cannot
   * stall the frame.
   *
   * @param dest - First address to write.
   * @param value - Value to write into each cell.
   * @param len - Number of cells to fill.
   * @returns `dest`.
   */
  memset(dest: number, value: number, len: number): number {
    const r = clipRange(dest, len);
    if (!r) return dest;
    let i = r.start;
    const end = r.start + r.count;
    while (i < end) {
      const bi = (i / BLOCK) | 0;
      const off = i % BLOCK;
      const n = Math.min(BLOCK - off, end - i);
      let b = this.blocks[bi];
      // a zero fill of a never-written block is already what a read returns
      if (!b && value !== 0) {
        b = new Float64Array(BLOCK);
        this.blocks[bi] = b;
      }
      if (b) b.fill(value, off, off + n);
      i += n;
    }
    return dest;
  }

  /**
   * Copy `len` cells from `src` to `dest` (the `memcpy` intrinsic). Handles
   * overlapping ranges.
   *
   * @remarks
   * Non-finite arguments are ignored and the run is clipped to the addressable
   * range, so a preset cannot stall the frame with an unbounded length. Cells
   * whose source or destination falls outside the buffer are skipped, exactly
   * as the per-cell `get`/`set` would.
   *
   * @param dest - Destination start address.
   * @param src - Source start address.
   * @param len - Number of cells to copy.
   * @returns `dest`.
   */
  memcpy(dest: number, src: number, len: number): number {
    if (!Number.isFinite(dest) || !Number.isFinite(src) || !(len > 0))
      return dest;
    let d = Math.floor(dest);
    let s = Math.floor(src);
    let n = Math.floor(len); // may be Infinity: clipped to the buffer below
    // Intersect the destination run with the buffer, moving the source along
    // with it. A destination cell below 0 is never written. A source cell out
    // of range reads as 0, exactly as the per-cell `get` gives.
    if (d < 0) {
      s -= d;
      n += d;
      d = 0;
    }
    n = Math.min(n, MEGABUF_SIZE - d);
    if (n <= 0) return dest;
    if (d < s) {
      for (let k = 0; k < n; k++) this.set(d + k, this.get(s + k));
    } else {
      for (let k = n - 1; k >= 0; k--) this.set(d + k, this.get(s + k));
    }
    return dest;
  }

  /**
   * Release all storage (the `freembuf` intrinsic). Every cell subsequently
   * reads back as 0.
   */
  free(): void {
    this.blocks = new Array<Float64Array | undefined>(MAX_BLOCKS);
  }
}
