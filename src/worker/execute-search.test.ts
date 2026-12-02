import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeSearch, type StreetRow } from "./search.js";

// Fake D1 and R2 that record what a search asks for: the values bound to the
// street query, and the street shard keys read from R2.

const street: StreetRow = {
  id: 1,
  display: "SMITH STREET, SYDNEY NSW 2000",
  display_search: "SMITH STREET SYDNEY NSW 2000",
  street_key: "1",
  shard_prefix: "aaa",
  street_name: "SMITH",
  street_type: "STREET",
  street_suffix: null,
  locality_name: "SYDNEY",
  state: "NSW",
  postcode: "2000",
  address_count: 5000,
  digit_shards: JSON.stringify({ "1": "b01", "4": "b04", "7": "b07" }),
  num_min: 1,
  num_max: 8012,
  flat_min: null,
  flat_max: null,
};

let binds: unknown[][];
let shardKeys: string[];

const db = {
  withSession: () => ({
    prepare: () => ({
      bind: (...args: unknown[]) => {
        binds.push(args);
        return { all: async () => ({ results: [street], meta: { rows_read: 1, duration: 0 } }) };
      },
    }),
  }),
} as unknown as D1Database;

const bucket = {
  get: async (key: string) => {
    shardKeys.push(key);
    return { arrayBuffer: async () => new TextEncoder().encode("{}").buffer };
  },
} as unknown as R2Bucket;

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

beforeEach(() => {
  binds = [];
  shardKeys = [];
  vi.stubGlobal("caches", { default: { match: async () => undefined, put: async () => {} } });
});

afterEach(() => vi.unstubAllGlobals());

describe("executeSearch", () => {
  it("filters the direct street query on the street number as typed", async () => {
    // A one-letter street name takes the direct (non-FTS) query path.
    await executeSearch("8012 w", 10, db, bucket, "v1", ctx);
    expect(binds[0][1]).toBe(8012);
  });

  it("reads every digit sub-shard for a lot number", async () => {
    await executeSearch("lot 42 smith st", 10, db, bucket, "v1", ctx);
    const streetShards = shardKeys.filter((k) => k.includes("/streets/"));
    for (const prefix of ["aaa", "b01", "b04", "b07"]) {
      expect(streetShards.some((k) => k.endsWith(`/${prefix}.json.gz`)), prefix).toBe(true);
    }
  });
});
