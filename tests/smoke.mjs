import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  bundlePath, CATALOG_FILE, contentHash, profileFile, SOURCE,
} from "../dist/data.js";
import worker from "../workers/mcp-worker.mjs";
import pkg from "../package.json" with { type: "json" };

const profile = "ISM_PROTECTED";
const profileFilename = profileFile(profile);
const older = { tag: "v2025.1.1", id: "2025.1.1", date: "2025-01-01", sha: "1".repeat(40), files: {} };
const newer = { tag: "v2025.2.1", id: "2025.2.1", date: "2025-02-01", sha: "2".repeat(40), files: {} };
const manifest = { source: SOURCE, generatedAt: "2025-02-01T00:00:00.000Z", versions: [newer, older] };
const control = (id, label) => ({
  id,
  title: `Control ${id}`,
  props: [{ name: "label", value: label }, { name: "applicability", value: "P" }],
  parts: [{ name: "statement", prose: "Keep an inventory.", parts: [{ name: "item", prose: "Review it monthly." }] }],
});
const gov = control("ism-principle-gov-01", "GOV-01");
const root = await mkdtemp(join(tmpdir(), "ism-mcp-test-"));

async function fixture(version, file, groups) {
  const contents = new TextEncoder().encode(JSON.stringify({
    catalog: { uuid: "test", metadata: { title: "Test catalog", version: version.id }, groups },
  }));
  version.files[file] = { bytes: contents.length, sha256: await contentHash(contents) };
  const path = join(root, bundlePath(version, file));
  await mkdir(join(root, "versions", version.sha), { recursive: true });
  await writeFile(path, gzipSync(contents));
}

await fixture(older, CATALOG_FILE, [{ title: "Old section", controls: [gov, control("retired", "OLD-01")] }]);
await fixture(newer, CATALOG_FILE, [{
  title: "New section",
  controls: [
    { ...gov, controls: [control("new", "NEW-01")] },
    control("duplicate-1", "DUP"),
    control("duplicate-2", "DUP"),
  ],
}]);
await fixture(newer, profileFilename, [{ title: "Profile section", controls: [gov, control("new", "NEW-01")] }]);
await writeFile(join(root, "index.json"), JSON.stringify(manifest));
const fixtureEnv = { ISM_MCP_OFFLINE: "1", ISM_MCP_DATA_DIR: root, ISM_MCP_CACHE_DIR: join(root, "cache") };
const client = () => new Client({ name: "ism-mcp-test", version: "1.0.0" });
const acquire = () => ({ "Content-Type": "application/json", Accept: "application/json, text/event-stream" });
const entrypoint = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const tool = async (c, name, args = {}) => {
  const result = await c.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, result.content[0]?.text);
  return JSON.parse(result.content[0].text);
};

async function checkMcp(c) {
  assert.equal(c.getServerVersion().version, pkg.version);
  const [tools, resources, prompts] = await Promise.all([c.listTools(), c.listResourceTemplates(), c.listPrompts()]);
  assert.ok(tools.tools.some(({ name }) => name === "compare_versions"));
  assert.equal(resources.resourceTemplates.length, 3);
  assert.equal(prompts.prompts.length, 2);
  const releases = await tool(c, "list_versions");
  assert.equal(releases.latest, newer.id);
  assert.equal(releases.dataSource, "bundle");
  assert.equal(releases.stale, true);
  assert.equal((await tool(c, "get_version_metadata")).sha, newer.sha);
  assert.equal((await tool(c, "list_groups")).groups[0].controlCount, 4);
  const list = await tool(c, "list_controls", { limit: 1, applicability: "P" });
  assert.deepEqual([list.total, list.returned, list.nextOffset], [4, 1, 1]);
  const search = await tool(c, "search_controls", { query: "review it monthly", limit: 1, includeStatement: true });
  assert.match(search.items[0].statement, /Review it monthly/);

  for (const controlId of ["", "01", "dup"]) {
    const invalid = await c.callTool({ name: "get_control", arguments: { controlId } });
    assert.equal(invalid.isError, true, `ID ${JSON.stringify(controlId)} must not resolve`);
  }
  const detail = await tool(c, "get_control", { controlId: gov.id.toUpperCase() });
  assert.equal(detail.id, gov.id);
  assert.equal(detail.raw, undefined);
  assert.equal((await tool(c, "get_control", { controlId: "GOV-01", includeRaw: true })).raw.id, gov.id);
  const batch = await tool(c, "get_controls", { controlIds: [gov.id, "GOV-01", "DUP"], deduplicate: true });
  assert.equal(batch.matched, 1);
  assert.deepEqual(batch.unmatched, ["DUP"]);

  const profiles = await tool(c, "list_profiles");
  assert.deepEqual(profiles.profiles.filter((p) => p.available).map((p) => p.name), [profile]);
  assert.ok((await tool(c, "list_profiles", { version: older.id })).profiles.every((p) => p.available === false));
  const first = await tool(c, "get_profile_controls", { profile, limit: 1, includeStatement: true });
  const last = await tool(c, "get_profile_controls", { profile, limit: 1, offset: first.nextOffset });
  const end = await tool(c, "get_profile_controls", { profile, offset: 100 });
  assert.deepEqual([first.total, first.nextOffset, last.nextOffset], [2, 1, null]);
  assert.match(first.items[0].statement, /Keep an inventory/);
  assert.deepEqual([end.returned, end.items.length, end.nextOffset], [0, 0, null]);

  const diff = await tool(c, "compare_versions", { from: older.id, to: newer.id, offset: 3, limit: 2 });
  assert.deepEqual(diff.summary, { added: 3, removed: 1, modified: 1, unchanged: 0 });
  assert.equal(diff.removed[0].id, "retired");
  assert.equal(diff.modified[0].changes.sectionChanged, true);
  assert.deepEqual(diff.modified[0].afterSection, ["New section"]);
  assert.equal(diff.nextOffset, null);
  const catalog = await c.readResource({ uri: `ism://catalog/${newer.id}` });
  assert.equal(JSON.parse(catalog.contents[0].text).catalog.metadata.version, newer.id);
  const resource = await c.readResource({ uri: `ism://catalog/${newer.id}/control/GOV-01` });
  assert.match(resource.contents[0].text, /GOV-01/);
  const resolved = await c.readResource({ uri: `ism://profile/${newer.id}/${profile}` });
  assert.equal(JSON.parse(resolved.contents[0].text).catalog.groups[0].title, "Profile section");
  const prompt = await c.getPrompt({ name: "ism_compliance_check", arguments: { profile, systemDescription: "A service." } });
  assert.match(prompt.messages[0].content.text, /nextOffset.*Insufficient evidence/s);
}

test("stdio uses the supplied offline bundle", async (t) => {
  const c = client();
  t.after(() => c.close());
  await c.connect(new StdioClientTransport({
    command: process.execPath, args: [entrypoint, "--stdio"], env: fixtureEnv,
  }));
  await checkMcp(c);
  assert.equal((await tool(c, "cache_info")).offline, true);
});

test("Node HTTP supports two clients and rejects invalid origins", { timeout: 15_000 }, async (t) => {
  const child = spawn(process.execPath, [entrypoint, "--http"], {
    env: { ...process.env, ...fixtureEnv, PORT: "0", HOST: "127.0.0.1", MCP_ALLOWED_ORIGINS: "https://client.example" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const stopped = once(child, "exit");
  t.after(async () => { child.kill("SIGTERM"); await stopped; });
  const base = await new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+)\/mcp/.exec(stderr);
      if (match) resolve(match[1]);
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`HTTP process exited with ${code}: ${stderr}`)));
  });
  const mcp = new URL("/mcp", base);
  const a = client();
  const b = client();
  t.after(() => Promise.all([a.close(), b.close()]));
  await Promise.all([a.connect(new StreamableHTTPClientTransport(mcp)), b.connect(new StreamableHTTPClientTransport(mcp))]);
  await checkMcp(a);
  assert.equal((await tool(b, "get_control", { controlId: "GOV-01" })).id, gov.id);
  assert.equal((await fetch(mcp, { method: "OPTIONS", headers: { Origin: "https://bad.example" } })).status, 403);
  const preflight = await fetch(mcp, { method: "OPTIONS", headers: { Origin: "https://client.example" } });
  assert.equal(preflight.headers.get("Access-Control-Allow-Origin"), "https://client.example");
  assert.equal((await fetch(mcp)).status, 405);
  const overLimit = await fetch(mcp, { method: "POST", headers: acquire(), body: JSON.stringify("a".repeat(300_000)) });
  assert.equal(overLimit.status, 413);
  assert.equal((await fetch(new URL("/health", base))).status, 200);
});

test("Worker matches the common MCP contract without OAuth", async (t) => {
  const env = {
    ASSETS: {
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (!path.startsWith("/data/")) return new Response("Not found", { status: 404 });
        const text = await readFile(join(root, path.slice("/data/".length)));
        return new Response(text);
      },
    },
  };
  const base = new URL("https://ism.example");
  const direct = (path, init) => worker.fetch(new Request(new URL(path, base), init), env);
  const c = client();
  const b = client();
  t.after(() => Promise.all([c.close(), b.close()]));
  const transport = () => new StreamableHTTPClientTransport(new URL("/mcp", base), {
    fetch: (url, init) => worker.fetch(new Request(url, init), env),
  });
  await Promise.all([c.connect(transport()), b.connect(transport())]);
  await checkMcp(c);
  assert.equal((await tool(b, "list_versions")).latest, newer.id);
  assert.equal((await direct("/mcp", { method: "OPTIONS", headers: { Origin: "null" } })).status, 403);
  assert.equal((await direct("/register", { method: "POST" })).status, 404);
  assert.equal((await direct("/.well-known/oauth-authorization-server")).status, 404);
  assert.equal((await direct("/mcp", { method: "POST", headers: acquire(), body: JSON.stringify("a".repeat(300_000)) })).status, 413);
});

test("live discovery keeps the last good snapshot on failure and uses commit-addressed data", async (t) => {
  const original = { ...process.env };
  const originalFetch = globalThis.fetch;
  const liveSha = "3".repeat(40);
  const requests = [];
  let networkAvailable = true;
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const key of ["ISM_MCP_OFFLINE", "ISM_MCP_DATA_DIR", "ISM_MCP_CACHE_DIR"]) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  });
  Object.assign(process.env, fixtureEnv, { ISM_MCP_OFFLINE: "0" });
  globalThis.fetch = async (url) => {
    requests.push(url);
    if (!networkAvailable) throw new Error("Fixture network outage");
    if (url.startsWith("https://api.github.com/")) {
      return Response.json([{ name: newer.tag, commit: { sha: liveSha } }]);
    }
    assert.ok(url.endsWith(`/${liveSha}/${CATALOG_FILE}`));
    return Response.json({ catalog: { uuid: "live", metadata: { version: newer.id, title: "Live catalog" } } });
  };
  const { listVersions, loadCatalog } = await import("../dist/sources.js");
  const live = (await listVersions()).versions[0];
  assert.equal(live.sha, liveSha);
  const [a, b] = await Promise.all([loadCatalog(live), loadCatalog(live)]);
  assert.equal(a, b);
  assert.equal(a.doc.catalog.uuid, "live");
  assert.equal(requests.filter((url) => url.includes("raw.githubusercontent.com")).length, 1);
  networkAvailable = false;
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 61_000);
  const fallback = await listVersions(true);
  assert.deepEqual([fallback.versions[0].sha, fallback.source, fallback.stale], [liveSha, "cache", true]);
});

test("bundler does not publish a manifest for a missing mandatory catalog", async () => {
  const dataDir = join(root, "incomplete");
  const bundler = new URL("../scripts/fetch-data.mjs", import.meta.url).href;
  const code = `
    globalThis.fetch = async (url) => url.startsWith("https://api.github.com/")
      ? Response.json([${JSON.stringify({ name: newer.tag, commit: { sha: newer.sha } })}])
      : new Response(null, { status: 404 });
    await import(${JSON.stringify(bundler)});
  `;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
    encoding: "utf8",
    env: { ...process.env, ISM_MCP_DATA_DIR: dataDir, ISM_MCP_EXPECTED_TAG: newer.tag },
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 1);
  assert.match(run.stderr, /ISM_catalog\.json returned HTTP 404/);
  await assert.rejects(readFile(join(dataDir, "index.json")), { code: "ENOENT" });
});

test.after(() => rm(root, { recursive: true, force: true }));
