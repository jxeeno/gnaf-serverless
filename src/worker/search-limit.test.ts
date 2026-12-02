import { describe, expect, it } from "vitest";
import worker, { parseSearchLimit } from "./index.js";

describe("parseSearchLimit", () => {
  it("defaults to 10 and caps at 50", () => {
    expect(parseSearchLimit(undefined)).toBe(10);
    expect(parseSearchLimit("1")).toBe(1);
    expect(parseSearchLimit("50")).toBe(50);
    expect(parseSearchLimit("500")).toBe(50);
  });

  it("rejects anything that isn't a positive whole number", () => {
    for (const value of ["0", "-5", "abc", "", "2.5", "1e3", " 5"]) {
      expect(parseSearchLimit(value), value).toBeNull();
    }
  });
});

describe("search route", () => {
  it("returns 400 for an invalid limit before touching storage", async () => {
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const res = await worker.fetch(
      new Request("https://gnaf.test/api/addresses/search?q=macquarie&limit=-1"),
      {} as never,
      ctx
    );
    expect(res.status).toBe(400);
  });
});
