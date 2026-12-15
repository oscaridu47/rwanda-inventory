export type RateLimitConfig = {
  namespace: string;
  limit: number;
  windowMs: number;
};

export type RateLimitResult = {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAtMs: number;
  retryAfterSeconds: number;
  backend: "upstash" | "memory";
};

type MemoryEntry = {
  count: number;
  resetAtMs: number;
};

const memoryStore = new Map<string, MemoryEntry>();
let warnedProductionMemoryFallback = false;

function pruneExpiredMemoryEntries(nowMs: number): void {
  if (memoryStore.size < 2000) {
    return;
  }

  for (const [key, entry] of memoryStore.entries()) {
    if (entry.resetAtMs <= nowMs) {
      memoryStore.delete(key);
    }
  }
}

export function getClientIp(request: Request): string {
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) {
      return first.slice(0, 64);
    }
  }

  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) {
    return realIp.slice(0, 64);
  }

  return "unknown";
}

function checkMemoryRateLimit(
  bucketKey: string,
  config: RateLimitConfig,
  nowMs: number,
): RateLimitResult {
  pruneExpiredMemoryEntries(nowMs);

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
    const endpoint = `${restUrl.replace(/\/+$/, "")}/pipeline`;
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${restToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        ["INCR", bucketKey],
        ["PTTL", bucketKey],
      ]),
      cache: "no-store",
    });

    if (!response.ok) {
      return null;
    }

    const payload = (await response.json()) as Array<{ result?: unknown }>;
    const count = Number(payload?.[0]?.result ?? 0);
    let pttl = Number(payload?.[1]?.result ?? -1);

    if (!Number.isFinite(count) || count <= 0) {
      return null;
    }

    if (!Number.isFinite(pttl) || pttl < 0) {
      pttl = config.windowMs;
      await fetch(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${restToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify([["PEXPIRE", bucketKey, String(config.windowMs)]]),
        cache: "no-store",
      });
    }

    const resetAtMs = nowMs + pttl;
    return {
      allowed: count <= config.limit,
      limit: config.limit,
      remaining: Math.max(0, config.limit - count),
      resetAtMs,
      retryAfterSeconds: Math.max(1, Math.ceil(pttl / 1000)),
      backend: "upstash",
    };
  } catch {
    return null;
  }
}

/**
 * Distributed-ready rate limiter:
 * - Uses Upstash Redis REST when UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN
 *   are configured (recommended for multi-instance production deployments).
 * - Falls back to process-local memory for development, tests, or single-instance hosts.
 */
export async function checkRateLimit(
  identifier: string,
  config: RateLimitConfig,
  nowMs: number = Date.now(),
): Promise<RateLimitResult> {
  const safeId = identifier.trim().slice(0, 128) || "anonymous";
  const bucketKey = `rl:${config.namespace}:${safeId}`;

  const upstashUrl = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const upstashToken = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();

  if (upstashUrl && upstashToken) {
    const distributedResult = await checkUpstashRateLimit(
      bucketKey,
      config,
      nowMs,
      upstashUrl,
      upstashToken,
    );
    if (distributedResult) {
      return distributedResult;
    }
  } else if (
    process.env.NODE_ENV === "production" &&
    !warnedProductionMemoryFallback
  ) {
    warnedProductionMemoryFallback = true;
    console.warn(
      "[rate-limit] UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not configured; using process-local memory fallback (not shared across multiple server instances).",
    );
  }

  return checkMemoryRateLimit(bucketKey, config, nowMs);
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
}
