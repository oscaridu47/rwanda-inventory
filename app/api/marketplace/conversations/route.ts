import { NextRequest, NextResponse } from "next/server";
import {
  createAdminSupabaseClient,
  createVerifiedUserSupabaseClient,
  getVerifiedServerUser,
} from "@/app/lib/supabase/server";
import {
  buildRateLimitHeaders,
  checkRateLimit,
  getClientIp,
} from "@/app/lib/security/rate-limit";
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
  return NextResponse.json({ error: message }, { status, headers });
}

export async function POST(request: NextRequest) {
  try {
    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return errorResponse(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      `${authResult.user.id}:${getClientIp(request)}`,
      { namespace: "marketplace-conversations", limit: 30, windowMs: 5 * 60_000 },
    );
    if (!rateResult.allowed) {
      return errorResponse(
        "Too many conversation requests. Please wait a few minutes and try again.",
        429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const parsedBody = await parseJsonBodyWithLimit(request, 8 * 1024);
    if (!parsedBody.ok) {
      return errorResponse(parsedBody.error, parsedBody.status);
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
      console.error("Marketplace conversation listing lookup failed:", listingError);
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
      console.error("Marketplace conversation business lookup failed:", businessError);
      return errorResponse("Unable to verify seller eligibility.", 500);
    }
    if (!isBusinessSubscriptionActive(business)) {
      return errorResponse(
        "This seller is not currently eligible for Marketplace messaging.",
        403,
      );
    }

    const { data: existing, error: existingError } = await adminClient
      .from("marketplace_conversations")
      .select("id")
      .eq("listing_id", listing.id)
      .eq("buyer_user_id", authResult.user.id)
      .maybeSingle();
    if (existingError) {
      console.error("Marketplace conversation lookup failed:", existingError);
      return errorResponse("Unable to load the conversation.", 500);
    }
    if (existing) {
      return NextResponse.json(
        { conversationId: existing.id },
        { headers: buildRateLimitHeaders(rateResult) },
      );
    }

    const { data: buyerOwner, error: buyerOwnerError } = await adminClient
      .from("business_members")
      .select("business_id,status")
      .eq("business_id", listing.business_id)
      .eq("user_id", authResult.user.id)
      .eq("role", "owner")
      .eq("active", true)
      .maybeSingle();
    if (buyerOwnerError) {
      console.error("Marketplace buyer ownership lookup failed:", buyerOwnerError);
      return errorResponse("Unable to verify the buyer account.", 500);
    }
    if (buyerOwner && (buyerOwner.status ?? "active") === "active") {
      return errorResponse(
        "Business owners cannot start conversations with their own listings.",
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
      console.error("Marketplace seller lookup failed:", sellerError);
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
      console.error("Marketplace conversation creation failed:", insertError);
      return errorResponse("Unable to start a conversation.", 500);
    }
    if (inserted) {
      return NextResponse.json(
        { conversationId: inserted.id },
        { status: 201, headers: buildRateLimitHeaders(rateResult) },
      );
    }

    const { data: concurrent, error: concurrentError } = await requestClient
      .from("marketplace_conversations")
      .select("id")
      .eq("listing_id", listing.id)
      .eq("buyer_user_id", authResult.user.id)
      .maybeSingle();
    if (concurrentError || !concurrent) {
      console.error("Marketplace conversation race lookup failed:", concurrentError);
      return errorResponse("Unable to retrieve the conversation.", 500);
    }
    return NextResponse.json(
      { conversationId: concurrent.id },
      { headers: buildRateLimitHeaders(rateResult) },
    );
  } catch (error) {
    console.error("POST /api/marketplace/conversations error:", error);
    return errorResponse("Unexpected server error.", 500);
  }
}
