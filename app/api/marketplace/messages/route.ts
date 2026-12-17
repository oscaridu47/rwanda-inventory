import { NextRequest, NextResponse } from "next/server";
import {
  createAdminSupabaseClient,
  createVerifiedUserSupabaseClient,
  getVerifiedServerUser,
} from "@/app/lib/supabase/server";
import {
  buildRateLimitHeaders,
  buildRateLimitKey,
  checkRateLimit,
} from "@/app/lib/security/rate-limit";
import {
  assertSameOriginRequest,
  logSafeServerError,
  mergePrivateApiHeaders,
  rejectUnexpectedFields,
} from "@/app/lib/security/request-guard";
import {
  isBusinessSubscriptionActive,
  isValidUuid,
  MARKETPLACE_LIMITS,
  parseJsonBodyWithLimit,
} from "@/app/lib/security/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function errorResponse(
  message: string,
  status: number,
  headers?: Record<string, string>,
) {
  return NextResponse.json(
    { error: message },
    { status, headers: mergePrivateApiHeaders(headers) },
  );
}

export async function POST(request: NextRequest) {
  try {
    const originCheck = assertSameOriginRequest(request);
    if (!originCheck.ok) {
      return errorResponse(originCheck.error, originCheck.status);
    }

    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return errorResponse(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      buildRateLimitKey({ userId: authResult.user.id, request }),
      {
        namespace: "marketplace-messages-write",
        limit: 20,
        windowMs: 60_000,
        sensitive: true,
      },
    );
    if (!rateResult.allowed) {
      return errorResponse(
        rateResult.backend === "unavailable"
          ? "Messaging rate-limit protection is temporarily unavailable. Please try again shortly."
          : "You are sending messages too quickly. Please wait a moment and try again.",
        rateResult.backend === "unavailable" ? 503 : 429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const parsedBody = await parseJsonBodyWithLimit(request, 16 * 1024);
    if (!parsedBody.ok) {
      return errorResponse(parsedBody.error, parsedBody.status);
    }

    const fieldCheck = rejectUnexpectedFields(parsedBody.data, [
      "conversationId",
      "body",
    ]);
    if (!fieldCheck.ok) {
      return errorResponse(fieldCheck.error, fieldCheck.status);
    }

    const conversationId = parsedBody.data.conversationId;
    if (!isValidUuid(conversationId)) {
      return errorResponse("A valid conversation ID is required.", 400);
    }

    const rawBody =
      typeof parsedBody.data.body === "string" ? parsedBody.data.body : "";
    const cleanBody = rawBody.trim();
    if (!cleanBody || cleanBody.length > MARKETPLACE_LIMITS.messageMax) {
      return errorResponse(
        `Message must be between 1 and ${MARKETPLACE_LIMITS.messageMax} characters.`,
        400,
      );
    }

    const adminClient = createAdminSupabaseClient();

    const { data: conversation, error: conversationError } = await adminClient
      .from("marketplace_conversations")
      .select("id,buyer_user_id,seller_business_id")
      .eq("id", conversationId)
      .maybeSingle();

    if (conversationError) {
      logSafeServerError("Marketplace message conversation lookup failed", conversationError);
      return errorResponse("Unable to verify the conversation.", 500);
    }
    if (!conversation) {
      return errorResponse("Conversation not found or access denied.", 404);
    }

    const isBuyer = conversation.buyer_user_id === authResult.user.id;
    let isSellerOwner = false;

    if (!isBuyer) {
      const { data: ownerMembership, error: ownerError } = await adminClient
        .from("business_members")
        .select("business_id,status")
        .eq("business_id", conversation.seller_business_id)
        .eq("user_id", authResult.user.id)
        .eq("role", "owner")
        .eq("active", true)
        .maybeSingle();

      if (ownerError) {
        logSafeServerError("Marketplace message owner lookup failed", ownerError);
        return errorResponse("Unable to verify conversation access.", 500);
      }

      isSellerOwner = Boolean(
        ownerMembership && (ownerMembership.status ?? "active") === "active",
      );
    }

    // Uniform 404 prevents unauthorized callers from probing conversation IDs.
    if (!isBuyer && !isSellerOwner) {
      return errorResponse("Conversation not found or access denied.", 404);
    }

    const { data: sellerBusiness, error: businessError } = await adminClient
      .from("businesses")
      .select("status,payment_status,subscription_end_date")
      .eq("id", conversation.seller_business_id)
      .maybeSingle();

    if (businessError) {
      logSafeServerError("Marketplace message seller eligibility check failed", businessError);
      return errorResponse("Unable to verify seller eligibility.", 500);
    }
    if (!isBusinessSubscriptionActive(sellerBusiness)) {
      return errorResponse(
        "This conversation is currently read-only because the seller business is not active.",
        403,
      );
    }

    // Execute insert through the caller's verified JWT so PostgreSQL RLS and
    // database-level rate limiting also enforce defense-in-depth.
    const requestClient = await createVerifiedUserSupabaseClient(authResult);
    const { data: message, error: insertError } = await requestClient
      .from("marketplace_messages")
      .insert({
        conversation_id: conversation.id,
        sender_user_id: authResult.user.id,
        body: cleanBody,
      })
      .select("id,conversation_id,sender_user_id,body,created_at,read_at")
      .single();

    if (insertError || !message) {
      logSafeServerError("Marketplace message insert failed", insertError);
      const isDbRateLimit =
        insertError?.code === "P0001" &&
        insertError.message?.toLowerCase().includes("too quickly");
      return errorResponse(
        isDbRateLimit
          ? "You are sending messages too quickly. Please wait a moment and try again."
          : "Message could not be sent.",
        isDbRateLimit ? 429 : 400,
      );
    }

    return NextResponse.json(
      { message },
      {
        status: 201,
        headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)),
      },
    );
  } catch (error) {
    logSafeServerError("POST /api/marketplace/messages unexpected error", error);
    return errorResponse("Unexpected server error.", 500);
  }
}
