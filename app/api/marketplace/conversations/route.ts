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
        namespace: "marketplace-conversations",
        limit: 30,
        windowMs: 5 * 60_000,
        sensitive: true,
      },
    );
    if (!rateResult.allowed) {
      return errorResponse(
        rateResult.backend === "unavailable"
          ? "Rate-limit protection is temporarily unavailable. Please try again shortly."
          : "Too many conversation requests. Please wait a few minutes and try again.",
        rateResult.backend === "unavailable" ? 503 : 429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const parsedBody = await parseJsonBodyWithLimit(request, 8 * 1024);
    if (!parsedBody.ok) {
      return errorResponse(parsedBody.error, parsedBody.status);
    }

    const fieldCheck = rejectUnexpectedFields(parsedBody.data, ["listingId"]);
    if (!fieldCheck.ok) {
      return errorResponse(fieldCheck.error, fieldCheck.status);
    }

    const listingId = parsedBody.data.listingId;
    if (!isValidUuid(listingId)) {
      return errorResponse("A valid Marketplace listing is required.", 400);
    }

    const adminClient = createAdminSupabaseClient();

    const { data: listing, error: listingError } = await adminClient
      .from("marketplace_listings")
      .select("id,business_id,is_published")
      .eq("id", listingId)
      .maybeSingle();
    if (listingError) {
      logSafeServerError("Marketplace conversation listing lookup failed", listingError);
      return errorResponse("Unable to verify the listing.", 500);
    }
    if (!listing || !listing.is_published) {
      return errorResponse("This listing is not available for messaging.", 404);
    }

    const { data: business, error: businessError } = await adminClient
      .from("businesses")
      .select("status,payment_status,subscription_end_date")
      .eq("id", listing.business_id)
      .maybeSingle();
    if (businessError) {
      logSafeServerError("Marketplace conversation business lookup failed", businessError);
      return errorResponse("Unable to verify seller eligibility.", 500);
    }
    // Uniform 404 avoids disclosing whether a hidden/expired listing exists.
    if (!isBusinessSubscriptionActive(business)) {
      return errorResponse("This listing is not available for messaging.", 404);
    }

    const { data: existing, error: existingError } = await adminClient
      .from("marketplace_conversations")
      .select("id")
      .eq("listing_id", listing.id)
      .eq("buyer_user_id", authResult.user.id)
      .maybeSingle();
    if (existingError) {
      logSafeServerError("Marketplace conversation lookup failed", existingError);
      return errorResponse("Unable to load the conversation.", 500);
    }
    if (existing) {
      return NextResponse.json(
        { conversationId: existing.id },
        { headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)) },
      );
    }

    // Block any active member of the seller business (owner or employee) from messaging their own shop.
    const { data: sameBusinessMember, error: sameBusinessMemberError } = await adminClient
      .from("business_members")
      .select("business_id,status")
      .eq("business_id", listing.business_id)
      .eq("user_id", authResult.user.id)
      .eq("active", true)
      .maybeSingle();
    if (sameBusinessMemberError) {
      logSafeServerError(
        "Marketplace buyer membership lookup failed",
        sameBusinessMemberError,
      );
      return errorResponse("Unable to verify the buyer account.", 500);
    }
    if (sameBusinessMember && (sameBusinessMember.status ?? "active") === "active") {
      return errorResponse(
        "Members of a business cannot start conversations with their own listings.",
        403,
      );
    }

    const { data: sellers, error: sellerError } = await adminClient
      .from("business_members")
      .select("user_id,status")
      .eq("business_id", listing.business_id)
      .eq("role", "owner")
      .eq("active", true)
      .neq("user_id", authResult.user.id)
      .order("user_id", { ascending: true })
      .limit(5);
    if (sellerError) {
      logSafeServerError("Marketplace seller lookup failed", sellerError);
      return errorResponse("Unable to verify the seller.", 500);
    }
    const seller = (sellers ?? []).find(
      (candidate) => (candidate.status ?? "active") === "active",
    );
    if (!seller) {
      return errorResponse(
        "No eligible seller account is available for this conversation.",
        409,
      );
    }

    const requestClient = await createVerifiedUserSupabaseClient(authResult);

    const { data: inserted, error: insertError } = await requestClient
      .from("marketplace_conversations")
      .upsert(
        {
          listing_id: listing.id,
          buyer_user_id: authResult.user.id,
          seller_business_id: listing.business_id,
          seller_user_id: seller.user_id,
        },
        {
          onConflict: "listing_id,buyer_user_id",
          ignoreDuplicates: true,
        },
      )
      .select("id")
      .maybeSingle();
    if (insertError) {
      logSafeServerError("Marketplace conversation creation failed", insertError);
      return errorResponse("Unable to start a conversation.", 500);
    }
    if (inserted) {
      return NextResponse.json(
        { conversationId: inserted.id },
        {
          status: 201,
          headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)),
        },
      );
    }

    const { data: concurrent, error: concurrentError } = await requestClient
      .from("marketplace_conversations")
      .select("id")
      .eq("listing_id", listing.id)
      .eq("buyer_user_id", authResult.user.id)
      .maybeSingle();
    if (concurrentError || !concurrent) {
      logSafeServerError("Marketplace conversation race lookup failed", concurrentError);
      return errorResponse("Unable to retrieve the conversation.", 500);
    }
    return NextResponse.json(
      { conversationId: concurrent.id },
      { headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)) },
    );
  } catch (error) {
    logSafeServerError("POST /api/marketplace/conversations error", error);
    return errorResponse("Unexpected server error.", 500);
  }
}
