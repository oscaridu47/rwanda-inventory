export type RateLimitConfig = {
  namespace: string;
  limit: number;
  windowMs: number;
  /**
   * When true, a configured distributed backend outage or explicit
   * RATE_LIMIT_REQUIRE_DISTRIBUTED=true fails closed instead of silently
   * bypassing distributed limits.
   */
  sensitive?: boolean;
};

export type RateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
  backend: "upstash" | "memory" | "unavailable";
  degraded?: boolean;
};

type MemoryEntry = {
  count: number;
  resetAtMs: number;
};

const MAX_MEMORY_ENTRIES = 5000;
const memoryStore = new Map<string, MemoryEntry>();
let warnedProductionMemoryFallback = false;

const UPSTASH_ATOMIC_LIMIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {count, ttl}
`.trim();

function pruneMemoryStore(nowMs: number): void {
  if (memoryStore.size < MAX_MEMORY_ENTRIES) {
    return;
  }

  for (const [key, entry] of memoryStore.entries()) {
    if (entry.resetAtMs <= nowMs) {
      memoryStore.delete(key);
    }
  }

  // Hard cap: evict oldest keys first (Map preserves insertion order) to prevent memory DoS.
  while (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryStore.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    memoryStore.delete(oldestKey);
  }
}

function sanitizeIpToken(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    return null;
  }
  // Accept IPv4, IPv6, or bracketed/mapped addresses only (no spaces or control chars).
  if (!/^[0-9a-fA-F:.]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Extracts client IP strictly from trusted hosting-platform headers:
 * - Vercel sets `x-vercel-forwarded-for` at the edge (cannot be forged by clients).
 * - Cloudflare sets `cf-connecting-ip` at the edge.
 * - Vercel / reverse proxies set `x-real-ip`.
 * Arbitrary client-spoofable `x-forwarded-for` is NOT trusted in production so
 * attackers cannot rotate headers to bypass rate limits.
 */
export function getClientIp(request: Request): string {
  const vercelForwarded = request.headers.get("x-vercel-forwarded-for");
  if (vercelForwarded) {
    const first = sanitizeIpToken(vercelForwarded.split(",")[0]);
    if (first) {
      return first;
    }
  }

  const cfIp = sanitizeIpToken(request.headers.get("cf-connecting-ip"));
  if (cfIp) {
    return cfIp;
  }

  const realIp = sanitizeIpToken(request.headers.get("x-real-ip"));
  if (realIp) {
    return realIp;
  }

  if (process.env.NODE_ENV !== "production") {
    const devForwarded = request.headers.get("x-forwarded-for");
    if (devForwarded) {
      const first = sanitizeIpToken(devForwarded.split(",")[0]);
      if (first) {
        return first;
      }
    }
  }

  return "untrusted-ip";
}

/**
 * Builds a tamper-resistant rate-limit key:
 * - Authenticated routes key strictly on verified `userId` so rotating IP headers
 *   can never bypass per-user limits and unrelated users behind shared NAT are unaffected.
 * - Unauthenticated routes fall back to the platform-verified client IP.
 */
export function buildRateLimitKey(options: {
  userId?: string | null;
  request?: Request;
}): string {
  const userId = options.userId?.trim();
  if (userId) {
    return `user:${userId.slice(0, 64)}`;
  }
  const ip = options.request ? getClientIp(options.request) : "untrusted-ip";
  return `ip:${ip}`;
}

export type UpstashConfigValidation =
  | { configured: true; restUrl: string; restToken: string }
  | { configured: false; reason: "missing" | "invalid_url" };

/**
 * Validates Upstash Redis REST configuration without ever exposing secret values.
 */
export function validateUpstashConfig(
  env: Record<string, string | undefined> = process.env,
): UpstashConfigValidation {
  const restUrl = env.UPSTASH_REDIS_REST_URL?.trim() ?? "";
  const restToken = env.UPSTASH_REDIS_REST_TOKEN?.trim() ?? "";

  if (!restUrl || !restToken) {
    return { configured: false, reason: "missing" };
  }

  try {
    const parsed = new URL(restUrl);
    if (parsed.protocol !== "https:") {
      return { configured: false, reason: "invalid_url" };
    }
  } catch {
    return { configured: false, reason: "invalid_url" };
  }

  return { configured: true, restUrl, restToken };
}

function checkMemoryRateLimit(
  bucketKey: string,
  config: RateLimitConfig,
  nowMs: number,
  degraded: boolean = false,
): RateLimitResult {
  pruneMemoryStore(nowMs);

  const existing = memoryStore.get(bucketKey);
  if (!existing || existing.resetAtMs <= nowMs) {
    const resetAtMs = nowMs + config.windowMs;
    memoryStore.set(bucketKey, { count: 1, resetAtMs });
    return {
      allowed: true,
      limit: config.limit,
      remaining: Math.max(0, config.limit - 1),
      resetAtMs,
      retryAfterSeconds: Math.ceil(config.windowMs / 1000),
      backend: "memory",
      degraded,
    };
  }

  existing.count += 1;
  const remaining = Math.max(0, config.limit - existing.count);
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil((existing.resetAtMs - nowMs) / 1000),
  );

  return {
    allowed: existing.count <= config.limit,
    limit: config.limit,
    remaining,
    resetAtMs: existing.resetAtMs,
    retryAfterSeconds,
    backend: "memory",
    degraded,
  };
}

async function checkUpstashRateLimit(
  bucketKey: string,
  config: RateLimitConfig,
  nowMs: number,
  restUrl: string,
  restToken: string,
): Promise<RateLimitResult | null> {
  try {
    const endpoint = restUrl.replace(/\/+$/, "");
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${restToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        "EVAL",
        UPSTASH_ATOMIC_LIMIT_SCRIPT,
        "1",
        bucketKey,
        String(config.windowMs),
      ]),
      cache: "no-store",
    });

    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as { result?: unknown };
    const tuple = Array.isArray(payload?.result) ? payload.result : null;
    const count = Number(tuple?.[0] ?? 0);
    const pttl = Number(tuple?.[1] ?? config.windowMs);

    if (!Number.isFinite(count) || count <= 0) {
      return null;
    }

    const safePttl =
      Number.isFinite(pttl) && pttl > 0 ? pttl : config.windowMs;
    const resetAtMs = nowMs + safePttl;

    return {
      allowed: count <= config.limit,
      limit: config.limit,
      remaining: Math.max(0, config.limit - count),
      resetAtMs,
      retryAfterSeconds: Math.max(1, Math.ceil(safePttl / 1000)),
      backend: "upstash",
      degraded: false,
    };
  } catch {
    return null;
  }
}

function buildFailClosedResult(
  config: RateLimitConfig,
  nowMs: number,
): RateLimitResult {
  const retryAfterSeconds = Math.max(5, Math.min(60, Math.ceil(config.windowMs / 1000)));
  return {
    allowed: false,
    limit: config.limit,
    remaining: 0,
    resetAtMs: nowMs + retryAfterSeconds * 1000,
    retryAfterSeconds,
    backend: "unavailable",
    degraded: true,
  };
}

/**
 * Distributed-ready rate limiter:
 * - Uses atomic Lua EVAL on Upstash Redis REST when UPSTASH_REDIS_REST_URL and
 *   UPSTASH_REDIS_REST_TOKEN are configured.
 * - Fails closed on sensitive endpoints when a configured distributed backend errors
 *   or when RATE_LIMIT_REQUIRE_DISTRIBUTED=true is enabled without Redis configured.
 * - Falls back to a hard-capped, bounded process-local store in dev/test or
 *   single-instance hosts with explicit degradation signaling.
 */
export async function checkRateLimit(
  identifier: string,
  config: RateLimitConfig,
  nowMs: number = Date.now(),
): Promise<RateLimitResult> {
  const safeId = identifier.trim().slice(0, 128) || "anonymous";
  const bucketKey = `rl:${config.namespace}:${safeId}`;

  const upstashConfig = validateUpstashConfig();
  const requireDistributed =
    process.env.RATE_LIMIT_REQUIRE_DISTRIBUTED?.trim().toLowerCase() === "true";

  if (upstashConfig.configured) {
    const distributedResult = await checkUpstashRateLimit(
      bucketKey,
      config,
      nowMs,
      upstashConfig.restUrl,
      upstashConfig.restToken,
    );
    if (distributedResult) {
      return distributedResult;
    }

    if (config.sensitive || requireDistributed) {
      console.error(
        `[rate-limit] Distributed Upstash check failed for sensitive namespace "${config.namespace}"; failing closed.`,
      );
      return buildFailClosedResult(config, nowMs);
    }

    return checkMemoryRateLimit(bucketKey, config, nowMs, true);
  }

  if (requireDistributed && config.sensitive) {
    console.error(
      `[rate-limit] Distributed rate limiter required for "${config.namespace}" but UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN are not configured; failing closed.`,
    );
    return buildFailClosedResult(config, nowMs);
  }

  const isProd = process.env.NODE_ENV === "production";
  if (isProd && !warnedProductionMemoryFallback) {
    warnedProductionMemoryFallback = true;
    console.warn(
      "[rate-limit] UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not configured; using bounded process-local fallback (not shared across serverless instances).",
    );
  }

  return checkMemoryRateLimit(bucketKey, config, nowMs, isProd);
}

export function buildRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(Math.ceil(result.resetAtMs / 1000)),
  };

  if (!result.allowed) {
    headers["Retry-After"] = String(result.retryAfterSeconds);
  }

  return headers;
}

export function resetMemoryRateLimiterForTests(): void {
  memoryStore.clear();
  warnedProductionMemoryFallback = false;
}
