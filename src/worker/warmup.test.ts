import { describe, expect, it } from "vitest";
import { WARM_PREFIXES_PER_RUN, warmupWindow } from "./warmup.js";

describe("warmupWindow", () => {
  it("stays within the Cache API call limit per run", () => {
    // One match and at most one put per prefix, against 1,000 calls per invocation.
    expect(WARM_PREFIXES_PER_RUN * 2).toBeLessThanOrEqual(1000);
  });

  it("covers every prefix exactly once across consecutive minutes", () => {
    const seen = new Array(4096).fill(0);
    for (let minute = 0; minute < 11; minute++) {
      const { start, end } = warmupWindow(minute * 60_000);
      for (let p = start; p < end; p++) seen[p]++;
    }
    expect(seen.every((n) => n === 1)).toBe(true);
  });

  it("starts the sweep again after a full pass", () => {
    expect(warmupWindow(11 * 60_000)).toEqual(warmupWindow(0));
  });
});
