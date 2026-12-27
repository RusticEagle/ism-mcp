import { z } from "zod";
import { flattenCatalog, type FlatControl } from "./store.js";
import { PROFILE_NAMES, type OscalCatalogDoc, type ProfileName } from "./types.js";

export const SOURCE = "https://github.com/AustralianCyberSecurityCentre/ism-oscal";
export const CATALOG_FILE = "ISM_catalog.json";
export const MAX_DOCUMENT_BYTES = 16 * 1024 * 1024;
export const SHA_PATTERN = /^[a-f0-9]{40}$/;

export function releaseDate(tag: string): string | null {
  const match = /^v(\d{4})\.(\d{1,2})\.(\d{1,2})$/.exec(tag);
  if (!match) return null;
  const date = `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date
    ? date
    : null;
}

const fileSchema = z.object({
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
});
export const VersionSchema = z.object({
  tag: z.string(),
  id: z.string(),
  sha: z.string().regex(SHA_PATTERN),
  date: z.string(),
  bundled: z.boolean().optional(),
  files: z.partialRecord(z.enum([
    CATALOG_FILE,
    ...PROFILE_NAMES.flatMap((name) => [profileFile(name), profileFile(name, false)]),
  ]), fileSchema).optional(),
}).refine((v) => releaseDate(v.tag) === v.date && v.id === v.tag.slice(1), "Invalid ISM release tag or date")
  .refine((v) => !v.files || Object.hasOwn(v.files, CATALOG_FILE), "Missing mandatory catalog");
export const BundleSchema = z.object({
  generatedAt: z.iso.datetime(),
  source: z.literal(SOURCE),
  versions: z.array(VersionSchema).min(1),
});
export type IsmVersion = z.infer<typeof VersionSchema>;
export interface VersionList {
  versions: IsmVersion[];
  source: "upstream" | "cache" | "bundle";
  checkedAt: string | null;
  stale: boolean;
}

export function sortVersions(versions: IsmVersion[]): IsmVersion[] {
  return versions.sort((a, b) => b.date.localeCompare(a.date) || b.tag.localeCompare(a.tag));
}

export function selectVersion(versions: IsmVersion[], input?: string): IsmVersion {
  if (!versions.length) throw new Error("No ISM releases are available.");
  if (input === undefined || input === "latest") return versions[0];
  const found = versions.find((v) => v.tag === input || v.id === input);
  if (!found) throw new Error(`Unknown ISM version "${input}". Use list_versions to see available releases.`);
  return found;
}

export function profileFile(profile: ProfileName, resolved = true): string {
  return resolved
    ? `${profile}-baseline-resolved-profile_catalog.json`
    : `${profile}-baseline_profile.json`;
}

export function bundlePath(version: IsmVersion, file: string): string {
  return `versions/${version.files ? version.sha : version.tag}/${file}.gz`;
}

export async function readBytes(stream: ReadableStream<Uint8Array> | null, limit = MAX_DOCUMENT_BYTES): Promise<Uint8Array<ArrayBuffer>> {
  if (!stream) throw new Error("Missing response body");
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error(`Response exceeds ${limit} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function contentHash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
}

export async function verifyFile(version: IsmVersion, file: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  const expected = version.files?.[file];
  if (version.files && (!expected || bytes.byteLength !== expected.bytes || (await contentHash(bytes)) !== expected.sha256)) {
    throw new Error(`ISM bundle integrity check failed for ${version.tag}/${file}`);
  }
}

export function parseUpstreamTags(tags: unknown): IsmVersion[] {
  const records = z.array(z.object({ name: z.string(), commit: z.object({ sha: z.string() }) })).parse(tags);
  return records.flatMap(({ name, commit }) => {
    const date = releaseDate(name);
    return date && SHA_PATTERN.test(commit.sha)
      ? [{ tag: name, id: name.slice(1), date, sha: commit.sha }]
      : [];
  });
}

export function availableProfiles(version: IsmVersion): ProfileName[] | null {
  const files = version.files;
  return files ? PROFILE_NAMES.filter((profile) => Object.hasOwn(files, profileFile(profile))) : null;
}

const metadata = z.object({ title: z.string(), version: z.string() }).passthrough();
const prop = z.object({ name: z.string(), value: z.string() }).passthrough();
const part = z.object({
  name: z.string(),
  prose: z.string().optional(),
  get parts() { return z.array(part).optional(); },
}).passthrough();
const control = z.object({
  id: z.string().min(1),
  title: z.string(),
  props: z.array(prop).optional(),
  parts: z.array(part).optional(),
  get controls() { return z.array(control).optional(); },
}).passthrough();
const group = z.object({
  title: z.string(),
  controls: z.array(control).optional(),
  get groups() { return z.array(group).optional(); },
}).passthrough();
const catalogSchema = z.object({
  catalog: z.object({
    uuid: z.string(),
    metadata,
    groups: z.array(group).optional(),
    controls: z.array(control).optional(),
  }).passthrough(),
}).passthrough();
const profileSchema = z.object({
  profile: z.object({ uuid: z.string(), metadata, imports: z.array(z.unknown()).min(1) }),
});

export function parseCatalog(text: string, file: string): OscalCatalogDoc {
  const doc: unknown = JSON.parse(text);
  const result = catalogSchema.safeParse(doc);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new Error(`Invalid OSCAL catalog ${file}: ${issue.path.join(".")} ${issue.message}`);
  }
  return result.data;
}

export function validateDocument(text: string, file: string): void {
  if (!file.endsWith("-baseline_profile.json")) {
    parseCatalog(text, file);
  } else if (!profileSchema.safeParse(JSON.parse(text)).success) {
    throw new Error(`Invalid OSCAL profile ${file}`);
  }
}

export interface LoadedCatalog {
  doc: OscalCatalogDoc;
  flat: FlatControl[];
  byId: Map<string, FlatControl | null>;
  byLabel: Map<string, FlatControl | null>;
}

function addUnique(map: Map<string, FlatControl | null>, key: string, control: FlatControl): void {
  map.set(key, map.has(key) ? null : control);
}

export class CatalogCache {
  private entries = new Map<string, { value: LoadedCatalog; bytes: number }>();
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  get size(): number { return this.entries.size; }

  get(key: string): LoadedCatalog | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.value;
  }

  set(key: string, doc: OscalCatalogDoc, bytes: number): LoadedCatalog {
    const flat = flattenCatalog(doc.catalog);
    const byId = new Map<string, FlatControl | null>();
    const byLabel = new Map<string, FlatControl | null>();
    for (const c of flat) {
      addUnique(byId, c.id.toLowerCase(), c);
      addUnique(byLabel, c.label.toLowerCase(), c);
    }
    const value = { doc, flat, byId, byLabel };
    const old = this.entries.get(key);
    if (old) this.bytes -= old.bytes;
    this.entries.delete(key);
    if (bytes > this.maxBytes) return value;
    for (const [oldKey, entry] of this.entries) {
      if (this.bytes + bytes <= this.maxBytes) break;
      this.entries.delete(oldKey);
      this.bytes -= entry.bytes;
    }
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    return value;
  }
}
