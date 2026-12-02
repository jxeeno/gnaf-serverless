import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createWriteStream } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  CKAN_BASE,
  GNAF_PACKAGE_ID,
  DATUM,
  GNAF_ZIP_PATH,
  GNAF_EXTRACT_DIR,
} from "./config.js";

interface CKANResource {
  id: string;
  name: string;
  url: string;
  format: string;
  size: number | null;
  last_modified: string | null;
  created: string;
  state: string;
}

interface CKANResponse {
  success: boolean;
  result: {
    resources: CKANResource[];
  };
}

interface GnafSource {
  url: string;
  name: string;
  datum: string;
}

/** Marker recording which CKAN resource and datum a cached ZIP or extract came from. */
function sourceMarkerPath(cachePath: string): string {
  return `${cachePath}.source.json`;
}

async function readSourceMarker(cachePath: string): Promise<GnafSource | null> {
  try {
    return JSON.parse(await fsp.readFile(sourceMarkerPath(cachePath), "utf-8"));
  } catch {
    return null;
  }
}

function sameSource(a: GnafSource | null, b: GnafSource): boolean {
  return a !== null && a.url === b.url && a.name === b.name && a.datum === b.datum;
}

async function writeSourceMarker(cachePath: string, source: GnafSource): Promise<void> {
  await fsp.writeFile(sourceMarkerPath(cachePath), JSON.stringify(source, null, 2) + "\n");
}

async function getLatestGnafUrl(): Promise<{ url: string; name: string }> {
  console.log(`Fetching GNAF package metadata from data.gov.au...`);
  const res = await fetch(
    `${CKAN_BASE}/package_show?id=${GNAF_PACKAGE_ID}`
  );
  if (!res.ok) {
    throw new Error(`CKAN API returned ${res.status}: ${res.statusText}`);
  }
  const data: CKANResponse = await res.json();
  if (!data.success) {
    throw new Error("CKAN API returned success: false");
  }

  const zips = data.result.resources
    .filter((r) => r.format === "ZIP" && r.state === "active")
    .sort(
      (a, b) =>
        new Date(b.last_modified ?? b.created).getTime() -
        new Date(a.last_modified ?? a.created).getTime()
    );

  const match = zips.find((r) => r.name.toUpperCase().includes(DATUM));
  if (!match) {
    throw new Error(`No active ZIP resource found for datum ${DATUM}`);
  }

  console.log(`Found: ${match.name}`);
  console.log(`Size: ${match.size ? (match.size / 1e9).toFixed(2) + " GB" : "unknown"}`);
  return { url: match.url, name: match.name };
}

async function downloadFile(url: string, dest: string): Promise<void> {
  console.log(`Downloading to ${dest}...`);
  const res = await fetch(url);
  if (!res.ok || !res.body) {
    throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  }

  // Stream to a temporary file and move it into place only once the transfer
  // completes, so a failed download never leaves a truncated ZIP to be reused.
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const partial = `${dest}.partial`;
  try {
    await pipeline(res.body, createWriteStream(partial));
    await fsp.rename(partial, dest);
  } catch (err) {
    await fsp.rm(partial, { force: true });
    throw err;
  }
  const stat = await fsp.stat(dest);
  console.log(`Downloaded ${(stat.size / 1e9).toFixed(2)} GB`);
}

/**
 * Resolve an archive entry's destination, refusing any path that would land
 * outside destDir (absolute paths, `..` segments).
 */
export function safeEntryPath(destDir: string, entryPath: string): string {
  const root = path.resolve(destDir);
  const fullPath = path.resolve(root, entryPath);
  if (fullPath !== root && !fullPath.startsWith(root + path.sep)) {
    throw new Error(`Refusing to extract ${entryPath}: it resolves outside ${destDir}`);
  }
  return fullPath;
}

async function extractZip(zipPath: string, destDir: string): Promise<void> {
  console.log(`Extracting ${zipPath} to ${destDir}...`);
  const { default: unzipper } = await import("unzipper");

  // Extract into a fresh staging directory and move it into place only when
  // every entry has been written, so a partial extract is never reused.
  const staging = `${destDir}.partial`;
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.mkdir(staging, { recursive: true });

  const directory = await unzipper.Open.file(zipPath);
  let extracted = 0;
  const total = directory.files.length;

  for (const file of directory.files) {
    const fullPath = safeEntryPath(staging, file.path);
    if (file.type === "Directory") {
      await fsp.mkdir(fullPath, { recursive: true });
    } else {
      await fsp.mkdir(path.dirname(fullPath), { recursive: true });
      const writeStream = createWriteStream(fullPath);
      await pipeline(file.stream(), writeStream);
      extracted++;
      if (extracted % 100 === 0) {
        console.log(`  Extracted ${extracted}/${total} files...`);
      }
    }
  }
  console.log(`Extracted ${extracted} files`);

  await fsp.rm(destDir, { recursive: true, force: true });
  await fsp.rename(staging, destDir);
}

export async function download(): Promise<void> {
  const { url, name } = await getLatestGnafUrl();
  const source: GnafSource = { url, name, datum: DATUM };

  // Reuse a cached extract or ZIP only if it came from the same resource and
  // datum: otherwise a GDA94 cache could be imported and labelled GDA2020.
  if (fs.existsSync(GNAF_EXTRACT_DIR) && sameSource(await readSourceMarker(GNAF_EXTRACT_DIR), source)) {
    console.log(`GNAF data for ${name} already extracted at ${GNAF_EXTRACT_DIR}, skipping download.`);
    return;
  }

  if (fs.existsSync(GNAF_ZIP_PATH) && sameSource(await readSourceMarker(GNAF_ZIP_PATH), source)) {
    console.log(`ZIP for ${name} already exists at ${GNAF_ZIP_PATH}, skipping download.`);
  } else {
    await fsp.rm(sourceMarkerPath(GNAF_ZIP_PATH), { force: true });
    await downloadFile(url, GNAF_ZIP_PATH);
    await writeSourceMarker(GNAF_ZIP_PATH, source);
  }

  await fsp.rm(sourceMarkerPath(GNAF_EXTRACT_DIR), { force: true });
  await extractZip(GNAF_ZIP_PATH, GNAF_EXTRACT_DIR);
  await writeSourceMarker(GNAF_EXTRACT_DIR, source);
}

// Allow running directly
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  download().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
