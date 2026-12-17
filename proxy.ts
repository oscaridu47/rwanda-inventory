import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import {
  buildSecurityHeaders,
  generateCspNonce,
  type SecurityHeaderEntry,
} from "./app/lib/security/headers";

const PUBLIC_EXACT_PATHS = new Set([
  "/auth",
  "/auth/confirm",
  "/auth/reset-password",
  "/admin",
  "/marketplace",
]);

const PUBLIC_PREFIX_PATHS = [
  "/marketplace/listing/",
  "/marketplace/business/",
];

const PROTECTED_PREFIX_PATHS = [
  "/accounts",
  "/admin/dashboard",
  "/barcode",
  "/expenses",
  "/packaging",
  "/products",
  "/register",
  "/reports",
  "/sales",
  "/settings",
  "/stock",
  "/subscription",
  "/marketplace/messages",
];

export function isProtectedPagePath(pathname: string): boolean {
  if (pathname === "/") {
    return true;
  }

  if (PUBLIC_EXACT_PATHS.has(pathname)) {
    return false;
  }

  if (PUBLIC_PREFIX_PATHS.some((prefix) => pathname.startsWith(prefix))) {
    return false;
  }

  if (
    PROTECTED_PREFIX_PATHS.some(
      (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
    )
  ) {
    return true;
  }

  // Fail closed: any newly added page route not explicitly listed as public
  // requires server-verified authentication by default.
  return true;
}

function applySecurityHeaders(
  response: NextResponse,
  headers: SecurityHeaderEntry[],
): NextResponse {
  for (const { key, value } of headers) {
    response.headers.set(key, value);
  }

  return response;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const supabaseUrl =
    process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const isDevelopment = process.env.NODE_ENV !== "production";
  const reportOnly = process.env.CSP_REPORT_ONLY === "true";

  // Never HTML-redirect API routes; they perform JSON auth & return 401/403 directly.
  if (pathname.startsWith("/api/")) {
    const apiHeaders = buildSecurityHeaders({
      supabaseUrl,
      isDevelopment,
      reportOnly,
      isApi: true,
    });
    const apiResponse = applySecurityHeaders(NextResponse.next(), apiHeaders);
    apiResponse.headers.set("Cache-Control", "private, no-store, max-age=0");
    apiResponse.headers.set("Pragma", "no-cache");
    return apiResponse;
  }

  // Generate a fresh per-request cryptographic nonce for strict CSP (F-SEC-04).
  // Both x-nonce and Content-Security-Policy must be forwarded on request headers
  // so Next.js 16 SSR extracts the nonce and attaches it to framework/hydration scripts.
  const nonce = generateCspNonce();
  const pageSecurityHeaders = buildSecurityHeaders({
    supabaseUrl,
    isDevelopment,
    reportOnly,
    nonce,
  });
  const cspHeaderEntry = pageSecurityHeaders[0];

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", nonce);
  requestHeaders.set(cspHeaderEntry.key, cspHeaderEntry.value);

  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  let response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  let authenticatedUserId: string | null = null;

  if (supabaseUrl && publishableKey) {
    try {
      const supabase = createServerClient(supabaseUrl, publishableKey, {
        cookies: {
          getAll() {
            return request.cookies.getAll();
          },
          setAll(cookiesToSet) {
            for (const { name, value } of cookiesToSet) {
              request.cookies.set(name, value);
            }
            const refreshedCookieHeader = request.cookies.toString();
            if (refreshedCookieHeader) {
              requestHeaders.set("cookie", refreshedCookieHeader);
            } else {
              requestHeaders.delete("cookie");
            }
            response = NextResponse.next({
              request: {
                headers: requestHeaders,
              },
            });
            for (const { name, value, options } of cookiesToSet) {
              response.cookies.set(name, value, options);
            }
          },
        },
      });

      // Always validate identity via auth.getUser() on the server (never getSession alone).
      const {
        data: { user },
        error,
      } = await supabase.auth.getUser();

      if (!error && user) {
        authenticatedUserId = user.id;
      }
    } catch {
      // Fail closed on authentication verification failure.
      authenticatedUserId = null;
    }
  }

  if (isProtectedPagePath(pathname) && !authenticatedUserId) {
    const loginPath = pathname.startsWith("/admin/dashboard")
      ? "/admin"
      : "/auth";
    const redirectUrl = new URL(loginPath, request.url);
    if (pathname !== "/" && loginPath === "/auth") {
      const targetWithSearch = `${pathname}${request.nextUrl.search}`;
      redirectUrl.searchParams.set("next", targetWithSearch);
    }

    const redirectResponse = NextResponse.redirect(redirectUrl);
    for (const cookie of response.cookies.getAll()) {
      redirectResponse.cookies.set(cookie);
    }

    return applySecurityHeaders(redirectResponse, pageSecurityHeaders);
  }

  return applySecurityHeaders(response, pageSecurityHeaders);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
