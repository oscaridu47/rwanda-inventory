import { type EmailOtpType } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/app/lib/supabase/server";
import {
  RECOVERY_COOKIE_NAME,
  RECOVERY_SESSION_TTL_SECONDS,
  sanitizeRelativeRedirectPath,
} from "@/app/lib/security/access-control";
import { createSignedRecoveryCookieValue } from "@/app/lib/security/recovery-token";
import {
  buildRateLimitHeaders,
  buildRateLimitKey,
  checkRateLimit,
} from "@/app/lib/security/rate-limit";
import {
  logSafeServerError,
  mergePrivateApiHeaders,
} from "@/app/lib/security/request-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_OTP_TYPES = new Set<EmailOtpType>([
  "signup",
  "email",
  "recovery",
  "invite",
  "email_change",
]);

function isAllowedOtpType(value: string | null): value is EmailOtpType {
  return Boolean(value && ALLOWED_OTP_TYPES.has(value as EmailOtpType));
}

function redirectWithNoStore(
  request: NextRequest,
  relativePath: string,
  extraHeaders?: Record<string, string>,
): NextResponse {
  const safeTarget = sanitizeRelativeRedirectPath(relativePath, {
    fallback: "/auth?error=confirmation_failed",
  });
  const response = NextResponse.redirect(new URL(safeTarget, request.url));
  const headers = mergePrivateApiHeaders(extraHeaders);
  for (const [key, value] of Object.entries(headers)) {
    response.headers.set(key, value);
  }
  return response;
}

/**
 * Handles Supabase Auth email confirmation, invite, and password recovery callbacks:
 * - Supports PKCE `?code=...` exchange via `@supabase/ssr` cookie-backed server client.
 * - Supports cross-device `?token_hash=...&type=...` verification via `auth.verifyOtp()`.
 * - Prevents open redirects via strict relative-path sanitization.
 * - Sets a short-lived HttpOnly recovery marker cookie ONLY on verified recovery flows.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const rawType = searchParams.get("type")?.trim().toLowerCase() ?? null;
  const code = searchParams.get("code")?.trim() ?? "";
  const tokenHash = searchParams.get("token_hash")?.trim() ?? "";
  const rawNext = searchParams.get("next");

  const isRecoveryFlow =
    rawType === "recovery" ||
    (!rawType && rawNext?.trim().startsWith("/auth/reset-password") === true);

  const defaultSuccessTarget = isRecoveryFlow
    ? "/auth/reset-password"
    : "/register";
  const failureTarget = isRecoveryFlow
    ? "/auth/reset-password?error=invalid_or_expired"
    : "/auth?error=confirmation_failed";

  const rateResult = await checkRateLimit(
    buildRateLimitKey({ request }),
    {
      namespace: "auth-confirm",
      limit: 30,
      windowMs: 5 * 60_000,
    },
  );
  if (!rateResult.allowed) {
    return redirectWithNoStore(
      request,
      failureTarget,
      buildRateLimitHeaders(rateResult),
    );
  }

  const safeNext = sanitizeRelativeRedirectPath(rawNext, {
    fallback: defaultSuccessTarget,
    disallowAuthPaths: !isRecoveryFlow,
  });

  if (!code && !(tokenHash && isAllowedOtpType(rawType))) {
    return redirectWithNoStore(request, failureTarget);
  }

  try {
    const supabase = await createServerSupabaseClient();
    let verifiedUserId: string | null = null;

    if (tokenHash && isAllowedOtpType(rawType)) {
      const { data, error } = await supabase.auth.verifyOtp({
        type: rawType,
        token_hash: tokenHash,
      });
      if (error || !data.user) {
        logSafeServerError("GET /auth/confirm verifyOtp failed", error);
        return redirectWithNoStore(request, failureTarget);
      }
      verifiedUserId = data.user.id;
    } else if (code) {
      const { data, error } = await supabase.auth.exchangeCodeForSession(code);
      if (error || !data.user) {
        logSafeServerError("GET /auth/confirm exchangeCodeForSession failed", error);
        return redirectWithNoStore(request, failureTarget);
      }
      if (isRecoveryFlow && !data.user.recovery_sent_at) {
        return redirectWithNoStore(request, failureTarget);
      }
      verifiedUserId = data.user.id;
    }

    if (!verifiedUserId) {
      return redirectWithNoStore(request, failureTarget);
    }

    const response = redirectWithNoStore(
      request,
      safeNext,
      buildRateLimitHeaders(rateResult),
    );

    if (isRecoveryFlow) {
      response.cookies.set(
        RECOVERY_COOKIE_NAME,
        createSignedRecoveryCookieValue(verifiedUserId),
        {
          httpOnly: true,
          sameSite: "lax",
          secure: process.env.NODE_ENV === "production",
          path: "/",
          maxAge: RECOVERY_SESSION_TTL_SECONDS,
        },
      );
    }

    return response;
  } catch (error) {
    logSafeServerError("GET /auth/confirm unexpected error", error);
    return redirectWithNoStore(request, failureTarget);
  }
}
