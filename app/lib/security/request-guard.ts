const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const PRIVATE_NO_STORE_HEADERS: Readonly<Record<string, string>> =
  Object.freeze({
    "Cache-Control": "private, no-store, max-age=0",
    Pragma: "no-cache",
    Vary: "Authorization, Cookie",
  });

export function mergePrivateApiHeaders(
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  return {
    ...PRIVATE_NO_STORE_HEADERS,
    ...(extraHeaders ?? {}),
  };
}

export type OriginCheckResult =
  | { ok: true }
  | { ok: false; status: 403; error: string };

function normalizeOrigin(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    const parsed = new URL(value.trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function getExpectedRequestOrigins(request: Request): Set<string> {
  const allowed = new Set<string>();

  const requestUrlOrigin = normalizeOrigin(request.url);
  if (requestUrlOrigin) {
    allowed.add(requestUrlOrigin);
  }

  const forwardedHost = request.headers
    .get("x-forwarded-host")
    ?.split(",")[0]
    ?.trim();
  const hostHeader = forwardedHost || request.headers.get("host")?.trim();
  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();

  if (hostHeader && !/[\s/\\@]/.test(hostHeader)) {
    const proto =
      forwardedProto === "http" || forwardedProto === "https"
        ? forwardedProto
        : requestUrlOrigin?.startsWith("http://")
          ? "http"
          : "https";
    const derived = normalizeOrigin(`${proto}://${hostHeader}`);
    if (derived) {
      allowed.add(derived);
    }
  }

  const configuredSiteOrigin = normalizeOrigin(process.env.NEXT_PUBLIC_SITE_URL);
  if (configuredSiteOrigin) {
    allowed.add(configuredSiteOrigin);
  }

  return allowed;
}

/**
 * Enforces CSRF / same-origin protection on state-changing API mutations:
 * - Always rejects explicit cross-site Sec-Fetch-Site headers.
 * - Whenever Origin or Referer is supplied, requires an exact match to the request origin.
 * - For cookie-only mutations (no Authorization: Bearer header), requires at least one
 *   trustworthy same-origin signal (Origin, Referer, or Sec-Fetch-Site: same-origin/none)
 *   so ambient browser cookies cannot be abused by cross-site forms/fetch requests.
 */
export function assertSameOriginRequest(request: Request): OriginCheckResult {
  const method = request.method.toUpperCase();
  if (!MUTATING_METHODS.has(method)) {
    return { ok: true };
  }

  const secFetchSite = request.headers
    .get("sec-fetch-site")
    ?.trim()
    .toLowerCase();

  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return {
      ok: false,
      status: 403,
      error: "Cross-site requests are not permitted.",
    };
  }

  const expectedOrigins = getExpectedRequestOrigins(request);
  const originHeader = request.headers.get("origin");
  const refererHeader = request.headers.get("referer");

  if (originHeader) {
    const parsedOrigin = normalizeOrigin(originHeader);
    if (!parsedOrigin || !expectedOrigins.has(parsedOrigin)) {
      return {
        ok: false,
        status: 403,
        error: "Invalid request origin.",
      };
    }
    return { ok: true };
  }

  if (refererHeader) {
    const parsedRefererOrigin = normalizeOrigin(refererHeader);
    if (!parsedRefererOrigin || !expectedOrigins.has(parsedRefererOrigin)) {
      return {
        ok: false,
        status: 403,
        error: "Invalid request referer.",
      };
    }
    return { ok: true };
  }

  const hasBearerAuth = /^Bearer\s+\S+/i.test(
    request.headers.get("authorization") ?? "",
  );
  if (hasBearerAuth) {
    return { ok: true };
  }

  // Cookie-authenticated mutation with neither Origin, Referer, nor same-origin fetch metadata
  if (secFetchSite === "same-origin") {
    return { ok: true };
  }

  return {
    ok: false,
    status: 403,
    error: "Missing Origin header for authenticated request.",
  };
}

export function rejectUnexpectedFields(
  body: Record<string, unknown>,
  allowedKeys: readonly string[],
): { ok: true } | { ok: false; status: 400; error: string } {
  const allowed = new Set(allowedKeys);
  const unexpected = Object.keys(body).filter((key) => !allowed.has(key));
  if (unexpected.length > 0) {
    return {
      ok: false,
      status: 400,
      error: "Request contains unsupported fields.",
    };
  }
  return { ok: true };
}

/**
 * Logs operational server error metadata safely without printing user credentials,
 * bearer tokens, cookies, or private message bodies.
 */
export function logSafeServerError(context: string, error: unknown): void {
  const safeDetails: Record<string, string | number | undefined> = {};
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.code === "string" || typeof record.code === "number") {
      safeDetails.code = record.code;
    }
    if (typeof record.status === "number") {
      safeDetails.status = record.status;
    }
    if (typeof record.name === "string") {
      safeDetails.name = record.name;
    }
  }
  console.error(`[security-api] ${context}`, safeDetails);
}
