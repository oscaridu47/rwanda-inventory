export type SecurityHeaderOptions = {
  supabaseUrl?: string;
  isDevelopment?: boolean;
  reportOnly?: boolean;
  nonce?: string;
  isApi?: boolean;
};

export type SecurityHeaderEntry = {
  key: string;
  value: string;
};

const VALID_NONCE_PATTERN = /^[A-Za-z0-9+/=_-]{16,128}$/;

/**
 * Generates a fresh 128-bit cryptographically secure base64 nonce using Web Crypto
 * (compatible with both Next.js Edge and Node.js runtimes).
 */
export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);

  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function sanitizeCspNonce(nonce?: string): string | null {
  if (!nonce || typeof nonce !== "string") {
    return null;
  }
  const trimmed = nonce.trim();
  return VALID_NONCE_PATTERN.test(trimmed) ? trimmed : null;
}

function parseOrigin(urlValue?: string): { httpOrigin: string; wsOrigin: string } | null {
  if (!urlValue) {
    return null;
  }

  try {
    const parsed = new URL(urlValue);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    const wsProtocol = parsed.protocol === "https:" ? "wss:" : "ws:";
    return {
      httpOrigin: `${parsed.protocol}//${parsed.host}`,
      wsOrigin: `${wsProtocol}//${parsed.host}`,
    };
  } catch {
    return null;
  }
}

/**
 * Builds a strict nonce-based Content Security Policy (F-SEC-04) tailored to
 * RwandaInventory's verified dependencies:
 * - Per-request nonce + 'strict-dynamic' for scripts (zero 'unsafe-inline', zero 'unsafe-eval' in prod)
 * - Nonce-restricted stylesheets in production (zero 'unsafe-inline' in style-src)
 * - Pinned Supabase Auth, PostgREST, Storage signed URLs, and Realtime WebSocket origins
 * - Local blob: URLs for camera streams and media upload previews
 * - Strict frame-ancestors 'none' and object-src 'none'
 * - Locked-down default-src 'none' policy for JSON /api/* endpoints
 */
export function buildContentSecurityPolicy(options: SecurityHeaderOptions = {}): string {
  const isDev = Boolean(options.isDevelopment);

  if (options.isApi) {
    const apiDirectives = [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "object-src 'none'",
    ];
    if (!isDev) {
      apiDirectives.push("upgrade-insecure-requests");
    }
    return apiDirectives.join("; ");
  }

  const supabaseOrigins = parseOrigin(options.supabaseUrl);
  const cleanNonce = sanitizeCspNonce(options.nonce);

  const scriptSrc = cleanNonce
    ? ["'self'", `'nonce-${cleanNonce}'`, "'strict-dynamic'"]
    : ["'self'"];
  if (isDev) {
    scriptSrc.push("'unsafe-eval'");
  }

  const styleSrc = isDev
    ? ["'self'", "'unsafe-inline'"]
    : cleanNonce
      ? ["'self'", `'nonce-${cleanNonce}'`]
      : ["'self'"];

  const connectSrc = ["'self'"];
  const imgSrc = ["'self'", "data:", "blob:"];
  const mediaSrc = ["'self'", "blob:"];

  if (supabaseOrigins) {
    connectSrc.push(supabaseOrigins.httpOrigin, supabaseOrigins.wsOrigin);
    imgSrc.push(supabaseOrigins.httpOrigin);
    mediaSrc.push(supabaseOrigins.httpOrigin);
  }

  if (isDev) {
    connectSrc.push("ws://localhost:*", "ws://127.0.0.1:*", "http://localhost:*", "http://127.0.0.1:*");
  }

  const directives = [
    "default-src 'self'",
    `script-src ${scriptSrc.join(" ")}`,
    `style-src ${styleSrc.join(" ")}`,
    `img-src ${imgSrc.join(" ")}`,
    `media-src ${mediaSrc.join(" ")}`,
    "font-src 'self' data:",
    `connect-src ${connectSrc.join(" ")}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ];

  if (!isDev) {
    directives.push("upgrade-insecure-requests");
  }

  return directives.join("; ");
}

/**
 * Returns non-CSP security headers safe to emit statically from next.config.ts
 * without colliding with per-request nonce CSP headers emitted by proxy.ts.
 */
export function buildStaticSecurityHeaders(
  options: Pick<SecurityHeaderOptions, "isDevelopment"> = {},
): SecurityHeaderEntry[] {
  const isDev = Boolean(options.isDevelopment);

  const headers: SecurityHeaderEntry[] = [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    // Keep camera=(self) enabled for ZXing BarcodeScanner on same origin
    {
      key: "Permissions-Policy",
      value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=()",
    },
    { key: "X-DNS-Prefetch-Control", value: "off" },
    { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
    { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
  ];

  if (!isDev) {
    headers.push({
      key: "Strict-Transport-Security",
      value: "max-age=63072000; includeSubDomains; preload",
    });
  }

  return headers;
}

export function buildSecurityHeaders(
  options: SecurityHeaderOptions = {},
): SecurityHeaderEntry[] {
  const cspValue = buildContentSecurityPolicy(options);
  const cspHeaderName = options.reportOnly
    ? "Content-Security-Policy-Report-Only"
    : "Content-Security-Policy";

  return [
    { key: cspHeaderName, value: cspValue },
    ...buildStaticSecurityHeaders(options),
  ];
}
