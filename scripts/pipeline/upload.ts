import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  S3Client,
  PutObjectCommand,
  type PutObjectCommandInput,
} from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import type { GeoIndexMetadata, ShardMetadata } from "../../src/shared/types.js";
import {
  S3_ENDPOINT,
  S3_REGION,
  S3_BUCKET,
  S3_ACCESS_KEY_ID,
  S3_SECRET_ACCESS_KEY,
  SHARDS_DIR,
  ADDRESS_SHARDS_DIR,
  LOTDP_SHARDS_DIR,
  SKIP_LATEST_POINTER,
} from "./config.js";
import { pathToFileURL } from "node:url";

function createS3Client(): S3Client {
  if (!S3_ENDPOINT || !S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) {
    throw new Error(
      "Missing S3 configuration. Set S3_ENDPOINT, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY env vars."
    );
  }

  return new S3Client({
    endpoint: S3_ENDPOINT,
    region: S3_REGION,
    credentials: {
      accessKeyId: S3_ACCESS_KEY_ID,
      secretAccessKey: S3_SECRET_ACCESS_KEY,
    },
    forcePathStyle: true,
  });
}

async function uploadFile(
  client: S3Client,
  localPath: string,
  s3Key: string,
  contentType: string,
  contentEncoding?: string
): Promise<void> {
  const body = await fsp.readFile(localPath);
  const params: PutObjectCommandInput = {
    Bucket: S3_BUCKET,
    Key: s3Key,
    Body: body,
    ContentType: contentType,
  };
  if (contentEncoding) {
    params.ContentEncoding = contentEncoding;
  }
  await client.send(new PutObjectCommand(params));
}

async function uploadDirectory(
  client: S3Client,
  localDir: string,
  s3Prefix: string,
  contentType: string,
  contentEncoding?: string
): Promise<number> {
  let entries: string[];
  try {
    entries = await fsp.readdir(localDir);
  } catch {
    console.warn(`  Directory ${localDir} not found, skipping`);
    return 0;
  }

  let uploaded = 0;
  const maxConcurrency = 20;
  const executing = new Set<Promise<void>>();

  for (const entry of entries) {
    const localPath = path.join(localDir, entry);
    const s3Key = `${s3Prefix}/${entry}`;
    const p = uploadFile(client, localPath, s3Key, contentType, contentEncoding).then(() => {
      executing.delete(p);
      uploaded++;
      if (uploaded % 100 === 0) {
        console.log(`  Uploaded ${uploaded}/${entries.length} files to ${s3Prefix}/`);
      }
    });
    executing.add(p);
    if (executing.size >= maxConcurrency) {
      await Promise.race(executing);
    }
  }
  await Promise.all(executing);
  return uploaded;
}

/**
 * Fail before anything is uploaded if a shard directory is missing or empty.
 * uploadDirectory only warns, so without this a build missing (say) its address
 * shards would publish its metadata and move gnaf/latest.json to it.
 */
export async function checkShardDirectories(dirs: Record<string, string>): Promise<void> {
  const problems: string[] = [];
  for (const [name, dir] of Object.entries(dirs)) {
    let entries: string[];
    try {
      entries = (await fsp.readdir(dir)).filter((e) => !e.startsWith("."));
    } catch {
      problems.push(`${name} (${dir} is missing)`);
      continue;
    }
    if (entries.length === 0) problems.push(`${name} (${dir} is empty)`);
  }
  if (problems.length > 0) {
    throw new Error(`Refusing to upload an incomplete build: ${problems.join(", ")}`);
  }
}

/**
 * Fail before anything is uploaded if metadata.json advertises a geo index that
 * isn't here to go with it — otherwise the new version would point the Worker at
 * a file that doesn't exist. Returns the local path of the index, if any.
 */
async function checkGeoIndex(geo: GeoIndexMetadata | undefined): Promise<string | null> {
  if (!geo) return null;
  const localPath = path.join(SHARDS_DIR, geo.file);
  let bytes: number;
  try {
    bytes = (await fsp.stat(localPath)).size;
  } catch {
    throw new Error(`metadata.json lists a geo index at ${geo.file}, but ${localPath} is missing`);
  }
  if (bytes !== geo.bytes) {
    throw new Error(
      `Geo index ${localPath} is ${bytes} bytes, but metadata.json says ${geo.bytes}`
    );
  }
  return localPath;
}

/**
 * The geo index is well over a gigabyte, so it goes up in parts from a stream
 * rather than being read into memory like the shards. It is stored
 * uncompressed: the Worker reads it with range requests, which address the
 * stored bytes.
 */
async function uploadGeoIndex(client: S3Client, localPath: string, s3Key: string): Promise<void> {
  const upload = new Upload({
    client,
    params: {
      Bucket: S3_BUCKET,
      Key: s3Key,
      Body: fs.createReadStream(localPath),
      ContentType: "application/octet-stream",
    },
    // R2 needs every part but the last to be the same size, which fixed-size
    // parts give us.
    partSize: 64 * 1024 * 1024,
    queueSize: 4,
  });
  let lastLogged = 0;
  upload.on("httpUploadProgress", ({ loaded, total }) => {
    if (loaded == null || loaded - lastLogged < 256 * 1024 * 1024) return;
    lastLogged = loaded;
    const pct = total ? ` (${((100 * loaded) / total).toFixed(0)}%)` : "";
    console.log(`  Geo index: ${(loaded / 1048576).toFixed(0)} MiB uploaded${pct}`);
  });
  await upload.done();
}

export async function upload(): Promise<void> {
  // Read the manifest once. The same bytes are validated, decide the object
  // prefix and are published at the end, even if the file changes meanwhile.
  const metadataPath = path.join(SHARDS_DIR, "metadata.json");
  const metadataBytes = await fsp.readFile(metadataPath);
  const metadata: ShardMetadata = JSON.parse(metadataBytes.toString("utf-8"));
  const version = metadata.version;

  console.log(`Uploading GNAF ${version} to S3...`);
  const streetShardsDir = path.join(SHARDS_DIR, "streets");
  const precomputedDir = path.join(SHARDS_DIR, "precomputed");
  await checkShardDirectories({
    addresses: ADDRESS_SHARDS_DIR,
    lotdp: LOTDP_SHARDS_DIR,
    streets: streetShardsDir,
    precomputed: precomputedDir,
  });
  const geoPath = await checkGeoIndex(metadata.geo);
  const client = createS3Client();

  // Upload address, lot/DP, and street shards in parallel
  console.log("Uploading address, lot/DP, street shards, and precomputed queries...");
  const [addressCount, lotdpCount, streetCount, precomputedCount] = await Promise.all([
    uploadDirectory(client, ADDRESS_SHARDS_DIR, `gnaf/${version}/addresses`, "application/json", "gzip"),
    uploadDirectory(client, LOTDP_SHARDS_DIR, `gnaf/${version}/lotdp`, "application/json", "gzip"),
    uploadDirectory(client, streetShardsDir, `gnaf/${version}/streets`, "application/json", "gzip"),
    uploadDirectory(client, precomputedDir, `gnaf/${version}/precomputed`, "application/json"),
    geoPath && metadata.geo
      ? uploadGeoIndex(client, geoPath, `gnaf/${version}/${metadata.geo.file}`)
      : Promise.resolve(),
  ]);
  console.log(`  Uploaded ${addressCount} address, ${lotdpCount} lot/DP, ${streetCount} street, ${precomputedCount} precomputed shards`);
  if (metadata.geo) {
    console.log(`  Uploaded geo index (${metadata.geo.featuresCount.toLocaleString()} points)`);
  }

  // Upload metadata
  console.log("Uploading metadata...");
  await client.send(
    new PutObjectCommand({
      Bucket: S3_BUCKET,
      Key: `gnaf/${version}/metadata.json`,
      Body: metadataBytes,
      ContentType: "application/json",
    })
  );

  // Update latest pointer (skipped for test builds so they never become the default)
  if (SKIP_LATEST_POINTER) {
    console.log("Skipping gnaf/latest.json update (GNAF_SKIP_LATEST=1)");
  } else {
    const latestPointer = JSON.stringify({ version, date: metadata.date });
    await client.send(
      new PutObjectCommand({
        Bucket: S3_BUCKET,
        Key: "gnaf/latest.json",
        Body: Buffer.from(latestPointer),
        ContentType: "application/json",
      })
    );
  }

  console.log(`Upload complete. Version: ${version}`);
}

// Allow running directly
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  upload().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
