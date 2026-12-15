import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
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
  detectValidatedMedia,
  isBusinessSubscriptionActive,
  isValidUuid,
  MARKETPLACE_LIMITS,
} from "@/app/lib/security/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BUCKET = "marketplace-media";
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const SIGNED_URL_TTL_SECONDS = 5 * 60;

type EligibleOwner = {
  businessId: string;
};

function jsonError(
  message: string,
  status: number,
  headers?: Record<string, string>,
) {
  return NextResponse.json({ error: message }, { status, headers });
}

async function requireEligibleOwnerByUserId(
  userId: string,
  businessId: string,
): Promise<EligibleOwner | NextResponse> {
  const adminClient = createAdminSupabaseClient();

  const { data: membership, error: memberError } = await adminClient
    .from("business_members")
    .select("business_id,role,active,status")
    .eq("business_id", businessId)
    .eq("user_id", userId)
    .eq("role", "owner")
    .eq("active", true)
    .maybeSingle();

  if (memberError) {
    console.error("Marketplace media membership lookup failed:", memberError);
    return jsonError("Unable to verify business ownership.", 500);
  }
  if (!membership || (membership.status ?? "active") !== "active") {
    return jsonError(
      "Only an active business owner can manage listing media.",
      403,
    );
  }

  const { data: business, error: businessError } = await adminClient
    .from("businesses")
    .select("id,status,payment_status,subscription_end_date")
    .eq("id", businessId)
    .maybeSingle();

  if (businessError) {
    console.error("Marketplace media business lookup failed:", businessError);
    return jsonError("Unable to verify business eligibility.", 500);
  }
  if (!business || !isBusinessSubscriptionActive(business)) {
    return jsonError(
      "The business is not eligible to manage Marketplace media.",
      403,
    );
  }

  return { businessId: business.id };
}

function isResponse(
  value: EligibleOwner | NextResponse,
): value is NextResponse {
  return value instanceof NextResponse;
}

export async function POST(request: NextRequest) {
  try {
    // 1. Validate Content-Type and Content-Length BEFORE buffering multipart upload in RAM
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      return jsonError("Content-Type must be multipart/form-data.", 415);
    }

    const contentLengthHeader = request.headers.get("content-length");
    if (!contentLengthHeader) {
      return jsonError(
        "A Content-Length header is required for uploads.",
        411,
      );
    }
    const contentLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(contentLength) || contentLength < 1) {
      return jsonError("Invalid upload request length.", 400);
    }
    if (
      contentLength >
      MARKETPLACE_LIMITS.maxVideoBytes + MAX_MULTIPART_OVERHEAD_BYTES
    ) {
      return jsonError("The upload request is too large.", 413);
    }

    // 2. Verify caller authentication & apply rate limiting BEFORE reading request body
    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      `${authResult.user.id}:${getClientIp(request)}`,
      { namespace: "marketplace-media-upload", limit: 25, windowMs: 10 * 60_000 },
    );
    if (!rateResult.allowed) {
      return jsonError(
        "Too many media uploads. Please wait a few minutes before uploading again.",
        429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const formData = await request.formData();
    const listingIds = formData.getAll("listingId");
    const kinds = formData.getAll("kind");
    const files = formData.getAll("file");
    const listingId = listingIds[0];
    const declaredKind = kinds[0];
    const file = files[0];

    if (
      listingIds.length !== 1 ||
      kinds.length !== 1 ||
      files.length !== 1 ||
      !isValidUuid(listingId) ||
      (declaredKind !== "photo" && declaredKind !== "video") ||
      !(file instanceof File)
    ) {
      return jsonError("A valid listing and media file are required.", 400);
    }

    const maxBytes =
      declaredKind === "photo"
        ? MARKETPLACE_LIMITS.maxPhotoBytes
        : MARKETPLACE_LIMITS.maxVideoBytes;
    if (file.size < 1 || file.size > maxBytes) {
      return jsonError(
        declaredKind === "photo"
          ? "Each photo must be 8 MB or smaller."
          : "The video must be 40 MB or smaller.",
        413,
      );
    }

    const adminClient = createAdminSupabaseClient();

    const { data: listing, error: listingError } = await adminClient
      .from("marketplace_listings")
      .select("id,business_id,is_published")
      .eq("id", listingId)
      .maybeSingle();

    if (listingError) {
      console.error("Marketplace media listing lookup failed:", listingError);
      return jsonError("Unable to load listing.", 500);
    }
    if (!listing) {
      return jsonError("Listing is unavailable for media management.", 404);
    }

    // Authorize strictly via stable listing.business_id
    const owner = await requireEligibleOwnerByUserId(
      authResult.user.id,
      listing.business_id,
    );
    if (isResponse(owner)) {
      return owner;
    }

    const { data: existingMedia, error: countError } = await adminClient
      .from("marketplace_listing_media")
      .select("media_kind")
      .eq("listing_id", listingId);
    if (countError) {
      console.error("Marketplace media count failed:", countError);
      return jsonError("Unable to validate listing media limits.", 500);
    }

    const photoCount = existingMedia.filter(
      (item) => item.media_kind === "photo",
    ).length;
    const videoCount = existingMedia.filter(
      (item) => item.media_kind === "video",
    ).length;
    if (
      (declaredKind === "photo" && photoCount >= MARKETPLACE_LIMITS.maxPhotos) ||
      (declaredKind === "video" && videoCount >= MARKETPLACE_LIMITS.maxVideos)
    ) {
      return jsonError(
        declaredKind === "photo"
          ? `A listing can have at most ${MARKETPLACE_LIMITS.maxPhotos} photos.`
          : "A listing can have at most one video.",
        400,
      );
    }

    // Inspect magic bytes strictly (including MP4 ISO-BMFF brands & WebM DocType)
    const headerChunk = new Uint8Array(await file.slice(0, 256).arrayBuffer());
    const detected = detectValidatedMedia(headerChunk);
    if (!detected || detected.kind !== declaredKind) {
      return jsonError(
        "The file content does not match an allowed photo or video type.",
        415,
      );
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.byteLength < 1 || bytes.byteLength > maxBytes) {
      return jsonError("The file size exceeds the allowed limit.", 413);
    }

    const mediaId = randomUUID();
    const path = `${listing.business_id}/${listing.id}/${mediaId}.${detected.extension}`;
    const { error: uploadError } = await adminClient.storage
      .from(BUCKET)
      .upload(path, bytes, {
        contentType: detected.contentType,
        upsert: false,
      });

    if (uploadError) {
      console.error("Marketplace media upload failed:", uploadError);
      return jsonError("Media upload failed.", 500);
    }

    const requestClient = await createVerifiedUserSupabaseClient(authResult);

    const { data: metadata, error: metadataError } = await requestClient
      .rpc("register_marketplace_media", {
        p_id: mediaId,
        p_listing_id: listing.id,
        p_business_id: listing.business_id,
        p_object_path: path,
        p_media_kind: detected.kind,
        p_content_type: detected.contentType,
        p_byte_size: bytes.byteLength,
        p_sort_order: existingMedia.length,
      })
      .single();

    if (metadataError || !metadata) {
      const { error: cleanupError } = await adminClient.storage
        .from(BUCKET)
        .remove([path]);
      if (cleanupError) {
        console.error("Marketplace media cleanup failed:", cleanupError);
      }
      console.error("Marketplace media metadata insert failed:", metadataError);
      return jsonError(
        cleanupError
          ? "Media upload could not be finalized. Please contact support with the time of this upload."
          : "Media upload could not be finalized. Please retry.",
        500,
      );
    }

    const { data: signed, error: signedError } = await adminClient.storage
      .from(BUCKET)
      .createSignedUrl(path, SIGNED_URL_TTL_SECONDS);
    if (signedError) {
      console.error("Marketplace media signing failed:", signedError);
      return NextResponse.json(
        { media: metadata },
        { status: 201, headers: buildRateLimitHeaders(rateResult) },
      );
    }

    return NextResponse.json(
      { media: metadata, signedUrl: signed.signedUrl },
      { status: 201, headers: buildRateLimitHeaders(rateResult) },
    );
  } catch (error) {
    console.error("POST /api/marketplace/media error:", error);
    return jsonError("Unexpected server error.", 500);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      `${authResult.user.id}:${getClientIp(request)}`,
      { namespace: "marketplace-media-delete", limit: 30, windowMs: 10 * 60_000 },
    );
    if (!rateResult.allowed) {
      return jsonError(
        "Too many media removal requests. Please try again later.",
        429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const mediaId = request.nextUrl.searchParams.get("id");
    if (!isValidUuid(mediaId)) {
      return jsonError("A valid media ID is required.", 400);
    }

    const adminClient = createAdminSupabaseClient();

    const { data: mediaRow, error: mediaError } = await adminClient
      .from("marketplace_listing_media")
      .select("id,business_id,listing_id,object_path")
      .eq("id", mediaId)
      .maybeSingle();
    if (mediaError) {
      console.error("Marketplace media lookup failed:", mediaError);
      return jsonError("Unable to load listing media.", 500);
    }
    if (!mediaRow) {
      return jsonError("Listing media was not found.", 404);
    }

    const owner = await requireEligibleOwnerByUserId(
      authResult.user.id,
      mediaRow.business_id,
    );
    if (isResponse(owner)) {
      return owner;
    }

    const { data: listing, error: listingError } = await adminClient
      .from("marketplace_listings")
      .select("id,business_id")
      .eq("id", mediaRow.listing_id)
      .eq("business_id", owner.businessId)
      .maybeSingle();
    if (listingError || !listing) {
      console.error("Marketplace media listing lookup failed:", listingError);
      return jsonError("Unable to verify listing ownership.", 500);
    }

    const requestClient = await createVerifiedUserSupabaseClient(authResult);

    const { data: deletedRow, error: deleteError } = await requestClient
      .from("marketplace_listing_media")
      .delete()
      .eq("id", mediaRow.id)
      .eq("listing_id", mediaRow.listing_id)
      .eq("business_id", owner.businessId)
      .select("id")
      .maybeSingle();
    if (deleteError || !deletedRow) {
      console.error("Marketplace media metadata deletion failed:", deleteError);
      return jsonError("Media metadata could not be removed.", 500);
    }

    const { error: removeError } = await adminClient.storage
      .from(BUCKET)
      .remove([mediaRow.object_path]);
    if (removeError) {
      console.error("Marketplace media object removal failed:", removeError);
      return jsonError(
        "Media metadata was removed, but the storage file could not be deleted.",
        500,
      );
    }

    return NextResponse.json(
      { success: true },
      { headers: buildRateLimitHeaders(rateResult) },
    );
  } catch (error) {
    console.error("DELETE /api/marketplace/media error:", error);
    return jsonError("Unexpected server error.", 500);
  }
}
