import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import pkg from "../package.json" with { type: "json" };
import {
  bundlePath, BundleSchema, CatalogCache, CATALOG_FILE, parseCatalog,
  profileFile, readBytes, sortVersions, verifyFile,
} from "../dist/data.js";
import { corsHeaders, createRequestLimiter, MCP_HTTP_OPTIONS, originAllowlist } from "../dist/http.js";
import { createIsmServer } from "../dist/server.js";

const cache = new CatalogCache(16 * 1024 * 1024);
const enter = createRequestLimiter(16);
let versionList;

async function fetchAsset(env, path) {
  const response = await env.ASSETS.fetch(new Request(`https://assets.local/${path}`));
  if (!response.ok) throw new Error(`Bundled asset ${path} returned HTTP ${response.status}.`);
  return response;
}

async function listVersions(env) {
  if (versionList) return versionList;
  const response = await fetchAsset(env, "data/index.json");
  const manifest = BundleSchema.parse(JSON.parse(new TextDecoder().decode(await readBytes(response.body, 1024 * 1024))));
  versionList = {
    versions: sortVersions(manifest.versions.map((version) => ({ ...version, bundled: true }))),
    source: "bundle",
    stale: true,
    checkedAt: manifest.generatedAt,
  };
  return versionList;
}

async function loadCatalog(env, version, profile, pending) {
  const file = profile ? profileFile(profile) : CATALOG_FILE;
  if (version.files && !Object.hasOwn(version.files, file)) {
    throw new Error(`${file} is not available in ISM ${version.id}.`);
  }
  const key = `${version.sha}:${file}`;
  const hit = cache.get(key);
  if (hit) return hit;
  if (!pending.has(key)) pending.set(key, readCatalog(env, version, file, key));
  return pending.get(key);
}

async function readCatalog(env, version, file, key) {
  const response = await fetchAsset(env, `data/${bundlePath(version, file)}`);
  const raw = await readBytes(response.body);
  const bytes = raw[0] === 0x1f && raw[1] === 0x8b
    ? await readBytes(new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip")))
    : raw;
  await verifyFile(version, file, bytes);
  return cache.set(key, parseCatalog(new TextDecoder("utf-8", { fatal: true }).decode(bytes), file), bytes.length);
}

function reply(message, status, headers) {
  return new Response(message, { status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if ((url.pathname === "/health" || url.pathname === "/healthz") && request.method === "GET") {
      return Response.json({ status: "ok", transport: "web-standard-http", path: "/mcp", version: pkg.version }, {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (url.pathname !== "/mcp" && url.pathname !== "/mcp/") return env.ASSETS.fetch(request);

    const origin = request.headers.get("origin");
    try {
      if (origin !== null && origin !== url.origin && !originAllowlist(env.MCP_ALLOWED_ORIGINS).has(origin)) {
        return reply("Origin not allowed", 403, { Vary: "Origin" });
      }
      const headers = corsHeaders(origin);
      if (request.method === "OPTIONS") return reply(null, 204, headers);
      if (request.method !== "POST") return reply("Method not allowed", 405, { ...headers, Allow: "POST, OPTIONS" });
      const release = enter(request.headers.get("cf-connecting-ip") ?? "unknown");
      if (!release) return reply("Request limit exceeded", 429, { ...headers, "Retry-After": "60" });

      try {
        const pending = new Map();
        const server = createIsmServer({
          listVersions: () => listVersions(env),
          loadCatalog: (version, profile) => loadCatalog(env, version, profile, pending),
        }, pkg.version);
        const transport = new WebStandardStreamableHTTPServerTransport(MCP_HTTP_OPTIONS);
        try {
          await server.connect(transport);
          const response = await transport.handleRequest(request);
          const responseHeaders = new Headers(response.headers);
          for (const [name, value] of Object.entries(headers)) responseHeaders.set(name, value);
          return new Response(response.body, { status: response.status, headers: responseHeaders });
        } finally {
          await server.close();
        }
      } finally {
        release();
      }
    } catch (err) {
      console.error("[ism-mcp] Worker request failed:", err);
      return reply("Internal server error", 500, { Vary: "Origin" });
    }
  },
};
