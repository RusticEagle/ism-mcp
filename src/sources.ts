import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  availableProfiles, bundlePath, BundleSchema, CatalogCache, CATALOG_FILE,
  MAX_DOCUMENT_BYTES, parseCatalog, parseUpstreamTags, profileFile, readBytes,
  sortVersions, SOURCE, verifyFile, type IsmVersion, type LoadedCatalog, type VersionList,
} from "./data.js";
import { PROFILE_NAMES, type ProfileName } from "./types.js";

const REPOSITORY = "AustralianCyberSecurityCentre/ism-oscal";
const API = `https://api.github.com/repos/${REPOSITORY}/tags`;
const RAW = `https://raw.githubusercontent.com/${REPOSITORY}`;
const BUNDLE_DIR = process.env.ISM_MCP_DATA_DIR ?? fileURLToPath(new URL("../data", import.meta.url));
const CACHE_DIR = process.env.ISM_MCP_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "ism-mcp");
const INDEX_PATH = join(CACHE_DIR, "version-index.json");
const OFFLINE = /^(1|true|yes)$/i.test(process.env.ISM_MCP_OFFLINE ?? "");
const TTL = Number(process.env.ISM_MCP_TAGS_TTL_MS ?? 6 * 60 * 60 * 1000);
const REFRESH_BACKOFF = 60_000;
const decode = new TextDecoder("utf-8", { fatal: true });
const decompress = promisify(gunzip);
const catalogs = new CatalogCache(24 * 1024 * 1024);
const pendingCatalogs = new Map<string, Promise<LoadedCatalog>>();

let bundleTask: ReturnType<typeof readIndex> | undefined;
let snapshot: VersionList | undefined;
let pendingVersions: Promise<VersionList> | undefined;
let lastAttempt = 0;

function warn(message: string, err: unknown): void {
  console.error(`[ism-mcp] ${message}: ${err instanceof Error ? err.message : String(err)}`);
}

function missing(err: unknown): boolean {
  return err instanceof Error && "code" in err && err.code === "ENOENT";
}

async function readOptional(path: string): Promise<Buffer | null> {
  try { return await readFile(path); }
  catch (err) {
    if (missing(err)) return null;
    throw err;
  }
}

async function readIndex(path: string) {
  const contents = await readOptional(path);
  return contents && BundleSchema.parse(JSON.parse(contents.toString("utf8")));
}

function loadBundle() {
  return bundleTask ??= readIndex(join(BUNDLE_DIR, "index.json"));
}

async function writeAtomic(path: string, bytes: Uint8Array | string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, bytes, { mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

function combine(bundled: IsmVersion[], discovered: IsmVersion[]): IsmVersion[] {
  const byTag = new Map(bundled.map((version) => [version.tag, version]));
  for (const version of discovered) {
    const bundledVersion = byTag.get(version.tag);
    if (bundledVersion?.bundled && bundledVersion.sha === version.sha) continue;
    byTag.set(version.tag, { ...version, bundled: false, files: undefined });
  }
  return sortVersions([...byTag.values()]);
}

async function fetchTags(): Promise<IsmVersion[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "ism-mcp",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  const versions: IsmVersion[] = [];
  const signal = AbortSignal.timeout(10_000);
  for (let page = 1; ; page++) {
    const response = await fetch(`${API}?per_page=100&page=${page}`, { headers, signal, redirect: "error" });
    if (!response.ok) throw new Error(`GitHub tags request returned HTTP ${response.status}`);
    const tags: unknown = JSON.parse(decode.decode(await readBytes(response.body, 1024 * 1024)));
    if (!Array.isArray(tags)) throw new Error("Invalid GitHub tags response");
    versions.push(...parseUpstreamTags(tags));
    if (tags.length < 100) break;
  }
  if (!versions.length) throw new Error("Upstream has no valid ISM releases");
  return versions;
}

async function refreshVersions(force: boolean): Promise<VersionList> {
  const bundle = await loadBundle().catch((err: unknown) => {
    if (OFFLINE) throw err;
    warn("cannot read bundled index", err);
    return null;
  });
  const bundled = bundle?.versions.map((v) => ({ ...v, bundled: true })) ?? [];
  if (OFFLINE) {
    if (!bundled.length) throw new Error("Offline mode requires an ISM bundle. Run npm run bundle or install a release.");
    return { versions: sortVersions(bundled), source: "bundle", checkedAt: bundle?.generatedAt ?? null, stale: true };
  }
  const cached = await readIndex(INDEX_PATH).catch((err: unknown) => {
    warn("cannot read cached version index", err);
    return null;
  });
  if (!force && !snapshot && cached && Date.now() - Date.parse(cached.generatedAt) < TTL) {
    return { versions: combine(bundled, cached.versions), source: "cache", checkedAt: cached.generatedAt, stale: false };
  }

  lastAttempt = Date.now();
  try {
    const discovered = await fetchTags();
    const checkedAt = new Date().toISOString();
    await writeAtomic(INDEX_PATH, JSON.stringify({ source: SOURCE, generatedAt: checkedAt, versions: discovered }))
      .catch((err: unknown) => warn("cannot persist version index", err));
    return { versions: combine(bundled, discovered), source: "upstream", checkedAt, stale: false };
  } catch (err) {
    warn("cannot refresh upstream ISM releases", err);
    const lastKnown = snapshot?.source !== "bundle" ? snapshot : undefined;
    const versions = combine(bundled, lastKnown?.versions ?? cached?.versions ?? []);
    if (!versions.length) throw err;
    return {
      versions,
      source: lastKnown || cached ? "cache" : "bundle",
      checkedAt: lastKnown?.checkedAt ?? cached?.generatedAt ?? bundle?.generatedAt ?? null,
      stale: true,
    };
  }
}

export async function listVersions(force = false): Promise<VersionList> {
  if (!Number.isFinite(TTL) || TTL < 0) throw new Error("ISM_MCP_TAGS_TTL_MS must be a nonnegative number");
  if (pendingVersions) return pendingVersions;
  const checkedAt = snapshot?.checkedAt ? Date.parse(snapshot.checkedAt) : 0;
  if (snapshot && (
    OFFLINE ||
    Date.now() - lastAttempt < REFRESH_BACKOFF ||
    (!force && !snapshot.stale && Date.now() - checkedAt < TTL)
  )) return snapshot;
  pendingVersions = refreshVersions(force).then((result) => snapshot = result)
    .finally(() => { pendingVersions = undefined; });
  return pendingVersions;
}

export async function listProfiles(version: IsmVersion): Promise<readonly ProfileName[] | null> {
  const known = availableProfiles(version);
  if (known || !version.bundled) return known;
  const present = await Promise.all(PROFILE_NAMES.map(async (profile) => {
    try {
      await stat(join(BUNDLE_DIR, bundlePath(version, profileFile(profile))));
      return profile;
    } catch (err) {
      if (missing(err)) return undefined;
      throw err;
    }
  }));
  return present.filter((profile) => profile !== undefined);
}

async function readCatalog(version: IsmVersion, file: string, key: string): Promise<LoadedCatalog> {
  if (version.files && !Object.hasOwn(version.files, file)) {
    throw new Error(`${file} is not available in ISM ${version.id}.`);
  }
  if (version.bundled) {
    const compressed = await readOptional(join(BUNDLE_DIR, bundlePath(version, file)));
    if (compressed) {
      const bytes = await decompress(compressed, { maxOutputLength: MAX_DOCUMENT_BYTES });
      await verifyFile(version, file, bytes);
      return catalogs.set(key, parseCatalog(decode.decode(bytes), file), bytes.length);
    }
    if (version.files) throw new Error(`Bundle is missing ${file} for ISM ${version.id}.`);
  }

  const cachePath = join(CACHE_DIR, key);
  try {
    const cached = await readOptional(cachePath);
    if (cached) {
      if (cached.length > MAX_DOCUMENT_BYTES) throw new Error("Cached catalog exceeds size limit");
      return catalogs.set(key, parseCatalog(decode.decode(cached), file), cached.length);
    }
  } catch (err) {
    if (OFFLINE) throw err;
    warn(`cannot use cached data for ${version.tag}/${file}`, err);
  }
  if (OFFLINE) throw new Error(`Offline: ${file} is not bundled or cached for ISM ${version.id}.`);

  const response = await fetch(`${RAW}/${version.sha}/${file}`, {
    headers: { "User-Agent": "ism-mcp" }, signal: AbortSignal.timeout(10_000), redirect: "error",
  });
  if (!response.ok) throw new Error(`Upstream returned HTTP ${response.status} for ISM ${version.id}/${file}.`);
  const bytes = await readBytes(response.body);
  const doc = parseCatalog(decode.decode(bytes), file);
  await writeAtomic(cachePath, bytes).catch((err: unknown) => warn("cannot persist catalog", err));
  return catalogs.set(key, doc, bytes.length);
}

export async function loadCatalog(version: IsmVersion, profile?: ProfileName): Promise<LoadedCatalog> {
  const file = profile ? profileFile(profile) : CATALOG_FILE;
  const key = `${version.sha}__${file}`;
  const loaded = catalogs.get(key);
  if (loaded) return loaded;
  const pending = pendingCatalogs.get(key);
  if (pending) return pending;
  const task = readCatalog(version, file, key).finally(() => { pendingCatalogs.delete(key); });
  pendingCatalogs.set(key, task);
  return task;
}

export async function getCacheInfo() {
  const bundle = await loadBundle();
  const entries = await readdir(CACHE_DIR).catch((err: unknown) => {
    if (missing(err)) return [];
    throw err;
  });
  return {
    cacheDir: CACHE_DIR,
    cacheEntries: entries.length,
    bundleDir: BUNDLE_DIR,
    bundleAvailable: bundle !== null,
    bundledVersions: bundle?.versions.length ?? 0,
    offline: OFFLINE,
    memoryCached: { catalogsAndProfiles: catalogs.size },
  };
}
