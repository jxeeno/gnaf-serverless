import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "./index.js";

// The address response cache is keyed by URL and G-NAF version, not by the
// overlay, so a response whose overlay lookup failed must not be cached.

const PID = "GANSW1";
const record = {
  ap: "P", nf: 1, sn: "MACQUARIE", sta: "ST", stc: "STREET", loc: "SYDNEY",
  pc: "2000", st: "NSW", stn: "NEW SOUTH WALES", lat: -33.86, lng: 151.21,
  gtc: "FCS", gtn: "FRONTAGE CENTRE SETBACK", glc: 7, con: 1,
};

// Every address shard holds the one test record, whatever its prefix.
const gnafBucket = {
  get: async () => ({
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ [PID]: record })).buffer,
  }),
};

// Overlay bucket with no PMTiles file in it, as before the overlay is uploaded.
const emptyOverlayBucket = { get: async () => null };

const LAYERS = JSON.stringify([
  { name: "elec_distributor", label: "Electricity Distributor", file: "elec_distributor_12.pmtiles",
    layer: "elec_distributor", zoom: 12, properties: ["elec_distributor"] },
]);

const ctx = {
  waitUntil: (p: Promise<unknown>) => void p,
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

let addressCachePuts: string[];
let cached: Map<string, Response>;

beforeEach(() => {
  addressCachePuts = [];
  cached = new Map();
  vi.stubGlobal("caches", {
    default: {
      match: async (req: Request) => cached.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => {
        if (req.url.includes("/api/addresses/")) {
          addressCachePuts.push(req.url);
          cached.set(req.url, res);
        }
      },
    },
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function get(env: Record<string, unknown>) {
  return worker.fetch(
    new Request(`https://gnaf.test/api/addresses/${PID}`),
    { GNAF_VERSION: "v20261119-test", SHARD_PREFIX_LENGTH: "3", GNAF_BUCKET: gnafBucket, ...env } as never,
    ctx
  );
}

describe("address response caching and overlays", () => {
  it("doesn't cache the response when the overlay lookup fails", async () => {
    const res = await get({ PMTILES_BUCKET: emptyOverlayBucket, PMTILES_LAYERS: LAYERS });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { overlays?: unknown };
    expect(body.overlays).toBeUndefined();
    expect(addressCachePuts).toEqual([]);
  });

  it("doesn't cache the response when the overlay config can't be read", async () => {
    const res = await get({ PMTILES_BUCKET: emptyOverlayBucket, PMTILES_LAYERS: "not json" });
    expect(res.status).toBe(200);
    expect(addressCachePuts).toEqual([]);
  });

  it("caches the response when no overlays are configured", async () => {
    const res = await get({});
    expect(res.status).toBe(200);
    expect(addressCachePuts).toHaveLength(1);
  });

  it("doesn't cache the response when the overlay config isn't a list", async () => {
    for (const layers of ["{}", "null"]) {
      const res = await get({ PMTILES_BUCKET: emptyOverlayBucket, PMTILES_LAYERS: layers });
      expect(res.status, layers).toBe(200);
    }
    expect(addressCachePuts).toEqual([]);
  });

  it("doesn't serve a response cached before overlays were configured", async () => {
    await get({});
    expect(addressCachePuts).toHaveLength(1);
    // Same URL, now with overlays configured: the earlier entry doesn't match.
    await get({ PMTILES_BUCKET: emptyOverlayBucket, PMTILES_LAYERS: "[]" });
    expect(addressCachePuts).toHaveLength(2);
    expect(new Set(addressCachePuts).size).toBe(2);
  });

  it("caches the response when the overlay list is empty", async () => {
    const res = await get({ PMTILES_BUCKET: emptyOverlayBucket, PMTILES_LAYERS: "[]" });
    expect(res.status).toBe(200);
    expect(addressCachePuts).toHaveLength(1);
  });
});
