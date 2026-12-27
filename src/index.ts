#!/usr/bin/env node
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { corsHeaders, createRequestLimiter, MCP_HTTP_OPTIONS, originAllowlist } from "./http.js";
import { createIsmServer } from "./server.js";
import { getCacheInfo, listProfiles, listVersions, loadCatalog } from "./sources.js";

const { version }: { version: string } = createRequire(import.meta.url)("../package.json");
const source = { listVersions, loadCatalog, listProfiles };

function pickTransport(): "stdio" | "http" {
  if (process.argv.includes("--http")) return "http";
  if (process.argv.includes("--stdio")) return "stdio";
  const mode = process.env.MCP_TRANSPORT?.toLowerCase();
  if (mode === "stdio") return "stdio";
  if (mode === "http" || mode === "streamable-http" || mode === "streamablehttp") return "http";
  return process.env.PORT || process.env.WEBSITES_PORT ? "http" : "stdio";
}

function startHttp(): void {
  const port = Number(process.env.PORT ?? process.env.WEBSITES_PORT ?? 8080);
  const host = process.env.HOST ?? "127.0.0.1";
  const path = process.env.MCP_HTTP_PATH ?? "/mcp";
  if (!/^\/[A-Za-z0-9/_-]+$/.test(path) || path.startsWith("//")) {
    throw new Error("MCP_HTTP_PATH must be an absolute URL path without a query or fragment.");
  }
  const origins = originAllowlist(process.env.MCP_ALLOWED_ORIGINS);
  const enter = createRequestLimiter(32);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!req.url?.startsWith("/") || req.url.startsWith("//")) {
      res.writeHead(400).end("Invalid request target");
      return;
    }
    const { pathname } = new URL(req.url, "http://localhost");
    if ((pathname === "/health" || pathname === "/healthz") && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ status: "ok", transport: "http", path, version }));
      return;
    }
    if (pathname === "/" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
        .end(`ism-mcp v${version} — MCP Streamable HTTP endpoint at ${path}\n`);
      return;
    }
    if (pathname !== path) {
      res.writeHead(404).end("Not found");
      return;
    }
    const origin = req.headers.origin ?? null;
    if (origin !== null && !origins.has(origin)) {
      res.writeHead(403, { Vary: "Origin" }).end("Origin not allowed");
      return;
    }
    for (const [name, value] of Object.entries(corsHeaders(origin))) res.setHeader(name, value);
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST, OPTIONS" }).end("Method not allowed");
      return;
    }

    const release = enter(req.socket.remoteAddress ?? "unknown");
    if (!release) {
      res.writeHead(429, { "Retry-After": "60" }).end("Request limit exceeded");
      return;
    }
    try {
      const server = createIsmServer(source, version);
      const transport = new StreamableHTTPServerTransport(MCP_HTTP_OPTIONS);
      try {
        await server.connect(transport);
        await transport.handleRequest(req, res);
      } finally {
        await server.close();
      }
    } finally {
      release();
    }
  }

  const http = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, res) => {
    void handle(req, res).catch((err: unknown) => {
      console.error("[ism-mcp] HTTP request failed:", err);
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end("Internal server error");
    });
  });
  http.on("error", (err) => {
    console.error("[ism-mcp] HTTP server failed:", err);
    process.exitCode = 1;
  });
  http.listen(port, host, () => {
    const address = http.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    console.error(`[ism-mcp] listening on http://${host}:${actualPort}${path}`);
  });
  const shutdown = () => { http.close(); };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

async function main(): Promise<void> {
  if (pickTransport() === "http") {
    startHttp();
  } else {
    await createIsmServer({ ...source, cacheInfo: getCacheInfo }, version)
      .connect(new StdioServerTransport());
  }
}

main().catch((err: unknown) => {
  console.error("[ism-mcp] fatal:", err);
  process.exitCode = 1;
});
