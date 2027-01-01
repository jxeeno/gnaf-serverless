import { describe, expect, it } from "vitest";
import { isPrecomputedQuery, normalizeQuery } from "./precomputed-queries.js";

describe("normalizeQuery", () => {
  it("keeps token boundaries the live parser splits on", () => {
    expect(normalizeQuery("r,d")).toBe("r d");
    expect(normalizeQuery("r-d")).toBe("r d");
    expect(normalizeQuery("r/d")).toBe("r d");
    expect(isPrecomputedQuery(normalizeQuery("r,d"))).toBe(false);
    expect(normalizeQuery("rd")).toBe("rd");
  });

  it("still drops other punctuation and normalises case and spacing", () => {
    expect(normalizeQuery("  12  A. ")).toBe("12 a");
    expect(normalizeQuery("1/a")).toBe("1 a");
    expect(normalizeQuery("O'C")).toBe("oc");
  });
});
