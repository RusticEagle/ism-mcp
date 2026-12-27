export const MCP_HTTP_OPTIONS = {
  enableJsonResponse: true,
  maxRequestBodySize: 256 * 1024,
};

export function originAllowlist(value = ""): Set<string> {
  return new Set(value.split(",").map((origin) => origin.trim()).filter(Boolean).map((origin) => {
    const url = new URL(origin);
    if (url.origin !== origin || !["http:", "https:"].includes(url.protocol)) {
      throw new Error("MCP_ALLOWED_ORIGINS must contain exact http or https origins.");
    }
    return origin;
  }));
}

export function corsHeaders(origin: string | null): Record<string, string> {
  return {
    Vary: "Origin",
    ...(origin ? {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
      "Access-Control-Expose-Headers": "MCP-Protocol-Version, Mcp-Session-Id",
      "Access-Control-Max-Age": "600",
    } : {}),
  };
}

export function createRequestLimiter(maxConcurrent: number, requestsPerMinute = 120) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let active = 0;

  return (key: string): (() => void) | undefined => {
    if (active >= maxConcurrent) return undefined;
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + 60_000 };
    }
    if (bucket.count >= requestsPerMinute) return undefined;
    buckets.delete(key);
    buckets.set(key, bucket);
    if (buckets.size > 1024) {
      const oldest = buckets.keys().next();
      if (!oldest.done) buckets.delete(oldest.value);
    }
    bucket.count++;
    active++;
    return () => { active--; };
  };
}
