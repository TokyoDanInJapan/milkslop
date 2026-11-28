import { describe, it, expect } from "vitest";
import { VarPool } from "../src/eel/varpool.ts";

describe("VarPool", () => {
  it("keeps the write that triggers a grow", () => {
    // `set` on a new name can reallocate the backing array. The value must
    // land in the new array, not the one being replaced.
    const p = new VarPool(1);
    p.set("a", 7);
    p.set("b", 9);
    expect(p.get("a")).toBe(7);
    expect(p.get("b")).toBe(9);
  });

  it("preserves every value across repeated growth", () => {
    const p = new VarPool(2);
    for (let i = 0; i < 200; i++) p.set(`v${i}`, i + 1);
    for (let i = 0; i < 200; i++) expect(p.get(`v${i}`)).toBe(i + 1);
  });

  it("grows at the default capacity boundary", () => {
    const p = new VarPool();
    for (let i = 0; i < 70; i++) p.set(`v${i}`, i + 1);
    expect([63, 64, 65].map((i) => p.get(`v${i}`))).toEqual([64, 65, 66]);
  });

  it("keeps slot indices stable while buf is reassigned", () => {
    const p = new VarPool(1);
    const a = p.index("a");
    const before = p.buf;
    p.set("b", 1);
    expect(p.buf).not.toBe(before);
    expect(p.index("a")).toBe(a);
  });
});
