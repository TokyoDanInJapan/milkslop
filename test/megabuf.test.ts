import { describe, it, expect } from "vitest";
import { Megabuf, MEGABUF_SIZE } from "../src/eel/megabuf.ts";

describe("Megabuf", () => {
  it("reads 0 from never-written cells and stores/reads back", () => {
    const m = new Megabuf();
    expect(m.get(1234)).toBe(0);
    m.set(1234, 42);
    expect(m.get(1234)).toBe(42);
  });

  it("floors fractional indices", () => {
    const m = new Megabuf();
    m.set(10.0, 7);
    expect(m.get(10.9)).toBe(7);
    expect(m.get(10.0)).toBe(7);
  });

  it("ignores out-of-range access (no throw, returns 0)", () => {
    const m = new Megabuf();
    expect(m.get(-1)).toBe(0);
    expect(m.get(MEGABUF_SIZE)).toBe(0);
    expect(m.get(MEGABUF_SIZE + 100)).toBe(0);
    expect(() => m.set(-5, 1)).not.toThrow();
    expect(() => m.set(MEGABUF_SIZE + 5, 1)).not.toThrow();
  });

  it("memset fills a run", () => {
    const m = new Megabuf();
    m.memset(100, 3, 5);
    for (let i = 100; i < 105; i++) expect(m.get(i)).toBe(3);
    expect(m.get(105)).toBe(0);
  });

  it("memcpy copies forward without self-overlap corruption", () => {
    const m = new Megabuf();
    for (let i = 0; i < 4; i++) m.set(i, i + 1); // [1,2,3,4]
    m.memcpy(10, 0, 4);
    expect([m.get(10), m.get(11), m.get(12), m.get(13)]).toEqual([1, 2, 3, 4]);
  });

  it("memcpy handles overlapping ranges (dest > src)", () => {
    const m = new Megabuf();
    for (let i = 0; i < 4; i++) m.set(i, i + 1); // [1,2,3,4] at 0..3
    m.memcpy(2, 0, 4); // copy [1,2,3,4] to 2..5
    expect([m.get(2), m.get(3), m.get(4), m.get(5)]).toEqual([1, 2, 3, 4]);
  });

  it("free() releases storage (cells read back as 0)", () => {
    const m = new Megabuf();
    m.set(500, 9);
    m.free();
    expect(m.get(500)).toBe(0);
  });

  it("spans block boundaries (65536)", () => {
    const m = new Megabuf();
    m.set(65535, 11);
    m.set(65536, 22); // next block
    expect(m.get(65535)).toBe(11);
    expect(m.get(65536)).toBe(22);
  });

  it("memset with a non-finite or huge length terminates and clips", () => {
    const m = new Megabuf();
    // 1/0 used to loop forever
    expect(m.memset(MEGABUF_SIZE - 3, 5, Infinity)).toBe(MEGABUF_SIZE - 3);
    expect(m.get(MEGABUF_SIZE - 3)).toBe(5);
    expect(m.get(MEGABUF_SIZE - 1)).toBe(5);
    expect(m.get(MEGABUF_SIZE - 4)).toBe(0);
    m.memset(10, 9, NaN);
    m.memset(NaN, 9, 4);
    m.memset(Infinity, 9, 4);
    m.memset(10, 9, -5);
    expect(m.get(10)).toBe(0);
  });

  it("memset clips a run that starts below zero", () => {
    const m = new Megabuf();
    m.memset(-2, 4, 5); // cells -2..2 → only 0..2 exist
    expect([m.get(0), m.get(1), m.get(2), m.get(3)]).toEqual([4, 4, 4, 0]);
  });

  it("memset spans block boundaries", () => {
    const m = new Megabuf();
    m.memset(65530, 2, 12);
    for (let i = 65530; i < 65542; i++) expect(m.get(i)).toBe(2);
    expect(m.get(65529)).toBe(0);
    expect(m.get(65542)).toBe(0);
  });

  it("memset to zero clears written cells without allocating new blocks", () => {
    const m = new Megabuf();
    m.set(5, 1);
    m.memset(0, 0, 200000);
    expect(m.get(5)).toBe(0);
    expect(m.get(150000)).toBe(0);
  });

  it("memcpy with a non-finite length terminates", () => {
    const m = new Megabuf();
    m.set(MEGABUF_SIZE - 2, 7);
    m.memcpy(MEGABUF_SIZE - 1, MEGABUF_SIZE - 2, Infinity);
    expect(m.get(MEGABUF_SIZE - 1)).toBe(7);
    m.memcpy(0, 1, NaN);
    m.memcpy(NaN, 1, 3);
  });

  it("memcpy handles overlap in both directions", () => {
    const m = new Megabuf();
    for (let i = 0; i < 5; i++) m.set(i, i + 1); // [1,2,3,4,5]
    m.memcpy(1, 0, 4); // shift up
    expect([0, 1, 2, 3, 4].map((i) => m.get(i))).toEqual([1, 1, 2, 3, 4]);
    m.memcpy(0, 1, 4); // shift down
    expect([0, 1, 2, 3, 4].map((i) => m.get(i))).toEqual([1, 2, 3, 4, 4]);
  });

  it("memcpy skips destination cells below zero", () => {
    const m = new Megabuf();
    for (let i = 0; i < 4; i++) m.set(i + 10, i + 1); // 10..13 = 1,2,3,4
    m.memcpy(-2, 10, 4); // dest -2,-1 skipped; 0,1 ← src 12,13
    expect([m.get(0), m.get(1), m.get(2)]).toEqual([3, 4, 0]);
  });

  it("clips against the buffer before capping the length", () => {
    // a run starting far below zero still reaches the first cells
    const m = new Megabuf();
    m.memset(-2 * MEGABUF_SIZE, 7, 2 * MEGABUF_SIZE + 1);
    expect(m.get(0)).toBe(7);
    expect(m.get(1)).toBe(0);
    // memcpy(-1, 0, N+1) reaches the last cell, reading past the end (0)
    const c = new Megabuf();
    c.set(MEGABUF_SIZE - 1, 42);
    c.set(5, 9);
    c.memcpy(-1, 0, MEGABUF_SIZE + 1);
    expect(c.get(MEGABUF_SIZE - 1)).toBe(0);
    expect(c.get(4)).toBe(9);
  });
});
