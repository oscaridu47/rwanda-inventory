import { NextRequest, NextResponse } from "next/server";
import {
  createAdminSupabaseClient,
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
} from "@/app/lib/security/request-guard";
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
  return NextResponse.json(
    { error: message },
    { status, headers: mergePrivateApiHeaders(headers) },
  );
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ listingId: string }> },
) {
  try {
    const originCheck = assertSameOriginRequest(request);
    if (!originCheck.ok) {
      return errorResponse(originCheck.error, originCheck.status);
    }

    const { listingId } = await context.params;
    if (!isValidUuid(listingId)) {
      return errorResponse("A valid listing ID is required.", 400);
    }

    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return errorResponse(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      buildRateLimitKey({ userId: authResult.user.id, request }),
      {
        namespace: "marketplace-listings-write",
        limit: 20,
        windowMs: 5 * 60_000,
        sensitive: true,
      },
    );
    if (!rateResult.allowed) {
      return errorResponse(
        rateResult.backend === "unavailable"
          ? "Rate-limit protection is temporarily unavailable. Please try again shortly."
          : "Too many listing modification requests. Please try again later.",
        rateResult.backend === "unavailable" ? 503 : 429,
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
      logSafeServerError("Marketplace listing deletion lookup failed", listingError);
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
      logSafeServerError(
        "Marketplace listing deletion membership lookup failed",
        membershipError,
      );
      return errorResponse("Unable to verify business ownership.", 500);
    }
    // Uniform 404 prevents unauthorized callers from enumerating hidden listing IDs.
    if (!membership || (membership.status ?? "active") !== "active") {
      return errorResponse("Listing was not found.", 404);
    }

    const { data: business, error: businessError } = await adminClient
      .from("businesses")
      .select("status,payment_status,subscription_end_date")
      .eq("id", listing.business_id)
      .maybeSingle();
    if (businessError) {
      logSafeServerError(
        "Marketplace listing deletion business lookup failed",
        businessError,
      );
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
      logSafeServerError("Marketplace listing deletion media lookup failed", mediaError);
      return errorResponse("Unable to load listing media.", 500);
    }

    // Delete the listing row first via server-authorized adminClient (scoped to verified
    // business_id) so a partial Storage failure never leaves a live listing with broken media
    // and direct client DELETE can remain revoked at the database layer.
    const { data: deleted, error: deleteError } = await adminClient
      .from("marketplace_listings")
      .delete()
      .eq("id", listing.id)
      .eq("business_id", listing.business_id)
      .select("id")
      .maybeSingle();
    if (deleteError || !deleted) {
      logSafeServerError("Marketplace listing metadata deletion failed", deleteError);
      return errorResponse("The listing could not be deleted. Please try again.", 500);
    }

    const objectPaths = (media ?? []).map((item) => item.object_path);
    if (objectPaths.length > 0) {
      const { error: storageError } = await adminClient.storage
        .from(BUCKET)
        .remove(objectPaths);
      if (storageError) {
        logSafeServerError(
          "Marketplace listing deletion storage cleanup warning",
          storageError,
        );
      }
    }

    return NextResponse.json(
      { success: true },
      { headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)) },
    );
  } catch (error) {
    logSafeServerError("DELETE /api/marketplace/listings/[listingId] error", error);
    return errorResponse("Unexpected server error.", 500);
  }
}
