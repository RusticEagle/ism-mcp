#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import {
  bundlePath, BundleSchema, CATALOG_FILE, contentHash, MAX_DOCUMENT_BYTES,
  parseUpstreamTags, profileFile, readBytes, releaseDate, sortVersions, SOURCE,
  validateDocument, verifyFile,
} from "../dist/data.js";
import { PROFILE_NAMES } from "../dist/types.js";

const REPOSITORY = "AustralianCyberSecurityCentre/ism-oscal";
const DATA_DIR = process.env.ISM_MCP_DATA_DIR ?? fileURLToPath(new URL("../data", import.meta.url));
const INDEX_PATH = join(DATA_DIR, "index.json");
const INCLUDE_PROFILES = process.env.ISM_MCP_BUNDLE_PROFILES !== "0";
const LIMIT = process.env.ISM_MCP_BUNDLE_LIMIT === undefined ? Infinity : Number(process.env.ISM_MCP_BUNDLE_LIMIT);
const EXPECTED_TAG = process.env.ISM_MCP_EXPECTED_TAG;
const decode = new TextDecoder("utf-8", { fatal: true });
const zip = promisify(gzip);
const unzip = promisify(gunzip);

async function fetchTags() {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "ism-mcp-bundler" };
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  const versions = [];
  const signal = AbortSignal.timeout(30_000);
  for (let page = 1; ; page++) {
    const url = `https://api.github.com/repos/${REPOSITORY}/tags?per_page=100&page=${page}`;
    const response = await fetch(url, { headers, signal, redirect: "error" });
    if (!response.ok) throw new Error(`GitHub tags request returned HTTP ${response.status}.`);
    const tags = JSON.parse(decode.decode(await readBytes(response.body, 1024 * 1024)));
    versions.push(...parseUpstreamTags(tags));
    if (tags.length < 100) break;
  }
  return sortVersions(versions);
}

async function writeAtomic(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, bytes);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function priorVersions() {
  if (process.argv.includes("--refresh")) return new Map();
  try {
    const previous = BundleSchema.parse(JSON.parse(await readFile(INDEX_PATH, "utf8")));
    return new Map(previous.versions.filter((v) => v.files).map((v) => [v.sha, v]));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
    return new Map();
  }
}

async function bundleFile(version, file, previous) {
  const target = join(DATA_DIR, bundlePath(version, file));
  const existing = previous?.files?.[file];
  if (existing) {
    try {
      const bytes = await unzip(await readFile(target), { maxOutputLength: MAX_DOCUMENT_BYTES });
      await verifyFile(previous, file, bytes);
      return existing;
    } catch (err) {
      console.warn(`[bundle] Cannot reuse ${version.tag}/${file}: ${err.message}`);
    }
  }
  const url = `https://raw.githubusercontent.com/${REPOSITORY}/${version.sha}/${file}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (response.status === 404 && file !== CATALOG_FILE) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) throw new Error(`${version.tag}/${file} returned HTTP ${response.status}.`);
  const bytes = await readBytes(response.body);
  validateDocument(decode.decode(bytes), `${version.tag}/${file}`);
  const info = { bytes: bytes.byteLength, sha256: await contentHash(bytes) };
  await writeAtomic(target, await zip(bytes, { level: 9 }));
  return info;
}

async function main() {
  if (LIMIT !== Infinity && (!Number.isSafeInteger(LIMIT) || LIMIT < 1)) {
    throw new Error("ISM_MCP_BUNDLE_LIMIT must be a positive integer.");
  }
  if (EXPECTED_TAG !== undefined && !releaseDate(EXPECTED_TAG)) {
    throw new Error("ISM_MCP_EXPECTED_TAG is not a valid release tag.");
  }
  const expectedDate = EXPECTED_TAG ? releaseDate(EXPECTED_TAG) : null;
  const versions = await fetchTags();
  if (EXPECTED_TAG && !versions.some((v) => v.tag === EXPECTED_TAG)) {
    throw new Error(`Expected upstream ISM release ${EXPECTED_TAG} not found.`);
  }
  const selected = versions.filter((v) => !expectedDate || v.date <= expectedDate).slice(0, LIMIT);
  if (!selected.length) throw new Error("Upstream has no valid ISM releases.");
  if (EXPECTED_TAG && selected[0].tag !== EXPECTED_TAG) {
    throw new Error(`Bundle latest is not the expected tag ${EXPECTED_TAG}.`);
  }
  const previous = await priorVersions();
  const targets = INCLUDE_PROFILES
    ? [CATALOG_FILE, ...PROFILE_NAMES.flatMap((p) => [profileFile(p), profileFile(p, false)])]
    : [CATALOG_FILE];

  for (const version of selected) {
    version.files = {};
    for (let i = 0; i < targets.length; i += 4) {
      const group = targets.slice(i, i + 4);
      const results = await Promise.all(group.map((file) => bundleFile(version, file, previous.get(version.sha))));
      for (const [j, result] of results.entries()) {
        if (result) version.files[group[j]] = result;
      }
    }
    console.log(`[bundle] ${version.tag}: ${Object.keys(version.files).length}/${targets.length} files`);
  }
  const index = BundleSchema.parse({ generatedAt: new Date().toISOString(), source: SOURCE, versions: selected });
  await writeAtomic(INDEX_PATH, JSON.stringify(index, null, 2));
  console.log(`[bundle] Wrote ${index.versions.length} releases to ${INDEX_PATH}`);
}

main().catch((err) => {
  console.error("[bundle] Failed:", err);
  process.exitCode = 1;
});
