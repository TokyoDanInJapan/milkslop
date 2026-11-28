import { describe, expect, it } from "vitest";
import { mapBatches } from "../src/util/concurrency.ts";

describe("mapBatches", () => {
  it.each([0, -1, 1.5, Infinity, NaN])(
    "rejects invalid concurrency %s",
    async (limit) => {
      await expect(mapBatches([1], limit, (n) => n).next()).rejects.toThrow(
        "positive integer",
      );
    },
  );

  it("settles synchronous throws and asynchronous failures without losing slots", async () => {
    const batches = [];
    for await (const batch of mapBatches([1, 2, 3, 4], 3, (n) => {
      if (n === 2) throw new Error("sync");
      if (n === 3) return Promise.reject(new Error("async"));
      return n * 2;
    }))
      batches.push(batch);
    expect(batches).toEqual([
      [
        { status: "fulfilled", value: 2 },
        { status: "rejected", reason: new Error("sync") },
        { status: "rejected", reason: new Error("async") },
      ],
      [{ status: "fulfilled", value: 8 }],
    ]);
  });

  it("yields no batches for empty input", async () => {
    expect(await mapBatches([], 8, () => 1).next()).toEqual({
      done: true,
      value: undefined,
    });
  });
});
