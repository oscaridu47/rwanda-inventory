import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { buildSecurityHeaders } from "./app/lib/security/headers";

const PUBLIC_EXACT_PATHS = new Set([
  "/auth",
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

  return PROTECTED_PREFIX_PATHS.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

function applySecurityHeaders(response: NextResponse): NextResponse {
  const headers = buildSecurityHeaders({
    supabaseUrl:
      process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL,
    isDevelopment: process.env.NODE_ENV !== "production",
    reportOnly: process.env.CSP_REPORT_ONLY === "true",
  });

  for (const { key, value } of headers) {
    response.headers.set(key, value);
  }

  return response;
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Never HTML-redirect API routes; they perform JSON auth & return 401/403 directly.
  if (pathname.startsWith("/api/")) {
    return applySecurityHeaders(NextResponse.next());
  }

  const supabaseUrl =
    process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  let response = NextResponse.next({
    request: {
      headers: request.headers,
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
            response = NextResponse.next({
              request: {
                headers: request.headers,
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
      redirectUrl.searchParams.set("next", pathname);
    }

    const redirectResponse = NextResponse.redirect(redirectUrl);
    for (const cookie of response.cookies.getAll()) {
      redirectResponse.cookies.set(cookie);
    }

    return applySecurityHeaders(redirectResponse);
  }

  return applySecurityHeaders(response);
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
