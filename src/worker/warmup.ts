import { fetchAndDecompress } from "./r2.js";

export { isPrecomputedQuery, normalizeQuery } from "../shared/precomputed-queries.js";

/** Only warm street shards — these are used by search/autocomplete */
const SHARD_TYPES = ["streets"] as const;
const TOTAL_PREFIXES = 4096;
const SHARD_BATCH_SIZE = 128;

/**
 * Prefixes warmed per Cron run. Each costs one cache.match() and, on a miss, a
 * cache.put(), and Workers allow 1,000 Cache API calls per invocation (paid
 * plan), so the 4,096 prefixes are swept in windows: a full pass takes 11 runs,
 * well inside the shards' one-day cache lifetime.
 */
export const WARM_PREFIXES_PER_RUN = 400;

/** The prefixes [start, end) to warm on the run scheduled at `scheduledTime`. */
export function warmupWindow(scheduledTime: number): { start: number; end: number } {
  const windows = Math.ceil(TOTAL_PREFIXES / WARM_PREFIXES_PER_RUN);
  const run = Math.floor(scheduledTime / 60_000) % windows;
  const start = run * WARM_PREFIXES_PER_RUN;
  return { start, end: Math.min(start + WARM_PREFIXES_PER_RUN, TOTAL_PREFIXES) };
}

/** Load a single pre-computed short query result from R2 (with Cache API caching) */
export async function loadPrecomputedQuery(
  bucket: R2Bucket,
  version: string,
  normalizedQuery: string,
  ctx: ExecutionContext
): Promise<{ streets: unknown[]; addresses: unknown[] } | null> {
  const r2Key = `gnaf/${version}/precomputed/${normalizedQuery}.json`;
  const cacheUrl = `https://r2-cache/${r2Key}`;
  const cacheKey = new Request(cacheUrl);
  const cache = caches.default;

  const cached = await cache.match(cacheKey);
  if (cached) return cached.json();

  const obj = await bucket.get(r2Key);
  if (!obj) return null;

  const json = await obj.text();
  const data = JSON.parse(json);

  const cacheResponse = new Response(json, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "public, max-age=86400",
    },
  });
  ctx.waitUntil(cache.put(cacheKey, cacheResponse));

  return data;
}

/** Store a pre-computed short query result in R2 (lazy cache on first miss) */
export async function storePrecomputedQuery(
  bucket: R2Bucket,
  version: string,
  normalizedQuery: string,
  result: { streets: unknown[]; addresses: unknown[] },
): Promise<void> {
  const r2Key = `gnaf/${version}/precomputed/${normalizedQuery}.json`;
  await bucket.put(r2Key, JSON.stringify(result), {
    httpMetadata: { contentType: "application/json" },
  });
}

/**
 * Warm R2 shard caches for one window of prefixes (see warmupWindow).
 * Checks Cache API first — only fetches from R2 on miss.
 */
export async function warmShards(
  bucket: R2Bucket,
  version: string,
  window: { start: number; end: number } = { start: 0, end: TOTAL_PREFIXES },
): Promise<void> {
  const cache = caches.default;

  for (const type of SHARD_TYPES) {
    for (let i = window.start; i < window.end; i += SHARD_BATCH_SIZE) {
      const batch: Promise<void>[] = [];

      for (let j = i; j < Math.min(i + SHARD_BATCH_SIZE, window.end); j++) {
        const prefix = j.toString(16).padStart(3, "0");
        const r2Key = `gnaf/${version}/${type}/${prefix}.json.gz`;
        const cacheUrl = `https://r2-cache/${r2Key}`;
        const cacheKeyReq = new Request(cacheUrl);

        batch.push(
          (async () => {
            // Skip if already in Cache API
            const cached = await cache.match(cacheKeyReq);
            if (cached) return;

            // Fetch from R2, decompress, and store in Cache API
            const json = await fetchAndDecompress(bucket, r2Key);
            const cacheResponse = new Response(json, {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "public, max-age=86400",
              },
            });
            await cache.put(cacheKeyReq, cacheResponse);
          })()
        );
      }

      await Promise.all(batch);
    }
  }
}
