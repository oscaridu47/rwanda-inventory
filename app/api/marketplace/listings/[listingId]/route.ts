import { NextRequest, NextResponse } from "next/server";
import {
  createAdminSupabaseClient,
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
} from "@/app/lib/security/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BUCKET = "marketplace-media";

function errorResponse(
  message: string,
  status: number,
  headers?: Record<string, string>,
) {
  return NextResponse.json({ error: message }, { status, headers });
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ listingId: string }> },
) {
  try {
    const { listingId } = await context.params;
    if (!isValidUuid(listingId)) {
      return errorResponse("A valid listing ID is required.", 400);
    }

    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return errorResponse(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      `${authResult.user.id}:${getClientIp(request)}`,
      { namespace: "marketplace-listings-write", limit: 20, windowMs: 5 * 60_000 },
    );
    if (!rateResult.allowed) {
      return errorResponse(
        "Too many listing modification requests. Please try again later.",
        429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const adminClient = createAdminSupabaseClient();

    const { data: listing, error: listingError } = await adminClient
      .from("marketplace_listings")
      .select("id,business_id")
      .eq("id", listingId)
      .maybeSingle();
    if (listingError) {
      console.error("Marketplace listing deletion lookup failed:", listingError);
      return errorResponse("Unable to load the listing.", 500);
    }
    if (!listing) {
      return errorResponse("Listing was not found.", 404);
    }

    // Authorize strictly by stable business_id (never by mutable business name)
    const { data: membership, error: membershipError } = await adminClient
      .from("business_members")
      .select("business_id,status")
      .eq("business_id", listing.business_id)
      .eq("user_id", authResult.user.id)
      .eq("role", "owner")
      .eq("active", true)
      .maybeSingle();
    if (membershipError) {
      console.error("Marketplace listing deletion membership lookup failed:", membershipError);
      return errorResponse("Unable to verify business ownership.", 500);
    }
    if (!membership || (membership.status ?? "active") !== "active") {
      return errorResponse(
        "Only an active business owner can remove this listing.",
        403,
      );
    }

    const { data: business, error: businessError } = await adminClient
      .from("businesses")
      .select("status,payment_status,subscription_end_date")
      .eq("id", listing.business_id)
      .maybeSingle();
    if (businessError) {
      console.error("Marketplace listing deletion business lookup failed:", businessError);
      return errorResponse("Unable to verify business eligibility.", 500);
    }
    if (!isBusinessSubscriptionActive(business)) {
      return errorResponse(
        "The business is not eligible to remove this listing.",
        403,
      );
    }

    const { data: media, error: mediaError } = await adminClient
      .from("marketplace_listing_media")
      .select("object_path")
      .eq("listing_id", listing.id)
      .eq("business_id", listing.business_id);
    if (mediaError) {
      console.error("Marketplace listing deletion media lookup failed:", mediaError);
      return errorResponse("Unable to load listing media.", 500);
    }

    const objectPaths = (media ?? []).map((item) => item.object_path);
    if (objectPaths.length > 0) {
      const { error: storageError } = await adminClient.storage
        .from(BUCKET)
        .remove(objectPaths);
      if (storageError) {
        console.error("Marketplace listing deletion storage cleanup failed:", storageError);
        return errorResponse(
          "Listing media could not be removed. The listing was not deleted.",
          500,
        );
      }
    }

    const { data: deleted, error: deleteError } = await adminClient
      .from("marketplace_listings")
      .delete()
      .eq("id", listing.id)
      .eq("business_id", listing.business_id)
      .select("id")
      .maybeSingle();
    if (deleteError || !deleted) {
      console.error("Marketplace listing metadata deletion failed:", deleteError);
      return errorResponse(
        "Listing media was removed but the listing could not be deleted. Retry once; contact support if it persists.",
        500,
      );
    }

    return NextResponse.json(
      { success: true },
      { headers: buildRateLimitHeaders(rateResult) },
    );
  } catch (error) {
    console.error("DELETE /api/marketplace/listings/[listingId] error:", error);
    return errorResponse("Unexpected server error.", 500);
  }
}
