export type SecurityHeaderOptions = {
  supabaseUrl?: string;
  isDevelopment?: boolean;
  reportOnly?: boolean;
};

export type SecurityHeaderEntry = {
  key: string;
  value: string;
};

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
 * Builds a Content Security Policy tailored to RwandaInventory's real dependencies:
 * - Next.js 16 App Router scripts and styles
 * - Supabase Auth, PostgREST, Storage signed URLs, and Realtime WebSockets
 * - Local blob: URLs for camera streams and media upload previews
 * - Strict frame-ancestors 'none' and object-src 'none'
 */
export function buildContentSecurityPolicy(options: SecurityHeaderOptions = {}): string {
  const isDev = Boolean(options.isDevelopment);
  const supabaseOrigins = parseOrigin(options.supabaseUrl);

  const scriptSrc = ["'self'", "'unsafe-inline'"];
  if (isDev) {
    scriptSrc.push("'unsafe-eval'");
  }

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
    "style-src 'self' 'unsafe-inline'",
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

export function buildSecurityHeaders(
  options: SecurityHeaderOptions = {},
): SecurityHeaderEntry[] {
  const isDev = Boolean(options.isDevelopment);
  const cspValue = buildContentSecurityPolicy(options);
  const cspHeaderName = options.reportOnly
    ? "Content-Security-Policy-Report-Only"
    : "Content-Security-Policy";

  const headers: SecurityHeaderEntry[] = [
    { key: cspHeaderName, value: cspValue },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    // Keep camera=(self) enabled for ZXing BarcodeScanner on same origin
    {
      key: "Permissions-Policy",
      value: "camera=(self), microphone=(), geolocation=(), payment=(), usb=()",
    },
    { key: "X-DNS-Prefetch-Control", value: "off" },
  ];

  if (!isDev) {
    headers.push({
      key: "Strict-Transport-Security",
      value: "max-age=63072000; includeSubDomains; preload",
    });
  }

  return headers;
}
