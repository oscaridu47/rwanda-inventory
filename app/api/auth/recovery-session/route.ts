import { NextRequest, NextResponse } from "next/server";
import { getVerifiedServerUser } from "@/app/lib/supabase/server";
import { RECOVERY_COOKIE_NAME } from "@/app/lib/security/access-control";
import { verifySignedRecoveryCookieValue } from "@/app/lib/security/recovery-token";
import {
  assertSameOriginRequest,
  PRIVATE_NO_STORE_HEADERS,
} from "@/app/lib/security/request-guard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Confirms whether the current verified user entered password reset through a
 * validated recovery link (/auth/confirm) rather than an ordinary signed-in session.
 */
export async function GET(request: NextRequest) {
  const authResult = await getVerifiedServerUser(request);
  if (!authResult.ok) {
    return NextResponse.json(
      { valid: false },
      { status: 200, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  const recoveryCookie = request.cookies.get(RECOVERY_COOKIE_NAME)?.value;
  const valid = verifySignedRecoveryCookieValue(recoveryCookie, authResult.user.id);

  return NextResponse.json(
    { valid },
    { status: 200, headers: PRIVATE_NO_STORE_HEADERS },
  );
}

/**
 * Clears the short-lived recovery marker cookie once password update completes.
 */
export async function DELETE(request: NextRequest) {
  const originCheck = assertSameOriginRequest(request);
  if (!originCheck.ok) {
    return NextResponse.json(
      { error: originCheck.error },
      { status: originCheck.status, headers: PRIVATE_NO_STORE_HEADERS },
    );
  }

  const response = NextResponse.json(
    { cleared: true },
    { status: 200, headers: PRIVATE_NO_STORE_HEADERS },
  );
  response.cookies.set(RECOVERY_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: 0,
  });
  return response;
}
