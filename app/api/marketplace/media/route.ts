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
  detectValidatedMedia,
  isBusinessSubscriptionActive,
  isValidUuid,
  MARKETPLACE_LIMITS,
  parseJsonBodyWithLimit,
} from "@/app/lib/security/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BUCKET = "marketplace-media";
const MAX_SERVER_PROXY_UPLOAD_BYTES = 4 * 1024 * 1024;
const MAX_MULTIPART_OVERHEAD_BYTES = 64 * 1024;
const MAX_HEADER_SAMPLE_BYTES = 512;
const SIGNED_URL_TTL_SECONDS = 5 * 60;
const VERIFICATION_URL_TTL_SECONDS = 60;

type EligibleOwner = {
  businessId: string;
};

type ExistingMediaRow = {
  media_kind: string;
  sort_order: number | null;
};

function jsonError(
  message: string,
  status: number,
  headers?: Record<string, string>,
) {
  return NextResponse.json(
    { error: message },
    { status, headers: mergePrivateApiHeaders(headers) },
  );
}

async function requireEligibleOwnerByUserId(
  userId: string,
  businessId: string,
  notOwnedStatus: 403 | 404 = 404,
  notOwnedMessage: string = "Listing is unavailable for media management.",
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
    logSafeServerError("Marketplace media membership lookup failed", memberError);
    return jsonError("Unable to verify business ownership.", 500);
  }
  if (!membership || (membership.status ?? "active") !== "active") {
    return jsonError(notOwnedMessage, notOwnedStatus);
  }

  const { data: business, error: businessError } = await adminClient
    .from("businesses")
    .select("id,status,payment_status,subscription_end_date")
    .eq("id", businessId)
    .maybeSingle();

  if (businessError) {
    logSafeServerError("Marketplace media business lookup failed", businessError);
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

function getNextSortOrder(existingMedia: ExistingMediaRow[]): number {
  let maxOrder = -1;
  for (const item of existingMedia) {
    const order = Number(item.sort_order);
    if (Number.isSafeInteger(order) && order > maxOrder) {
      maxOrder = order;
    }
  }
  return maxOrder + 1;
}

function decodeHeaderSampleBase64(raw: unknown): Uint8Array | null {
  if (typeof raw !== "string") {
    return null;
  }
  const clean = raw.trim();
  if (!clean || clean.length > 1024 || !/^[A-Za-z0-9+/=]+$/.test(clean)) {
    return null;
  }
  const decoded = Buffer.from(clean, "base64");
  if (decoded.byteLength < 12 || decoded.byteLength > MAX_HEADER_SAMPLE_BYTES) {
    return null;
  }
  return new Uint8Array(decoded);
}

async function verifyUploadedStorageObject(
  adminClient: ReturnType<typeof createAdminSupabaseClient>,
  objectPath: string,
): Promise<
  | { ok: true; headerBytes: Uint8Array; totalBytes: number }
  | { ok: false; status: number; error: string }
> {
  const { data: signed, error: signError } = await adminClient.storage
    .from(BUCKET)
    .createSignedUrl(objectPath, VERIFICATION_URL_TTL_SECONDS);

  if (signError || !signed?.signedUrl) {
    return {
      ok: false,
      status: 404,
      error: "Uploaded media file was not found in storage.",
    };
  }

  const response = await fetch(signed.signedUrl, {
    method: "GET",
    headers: {
      Range: `bytes=0-${MAX_HEADER_SAMPLE_BYTES - 1}`,
    },
    cache: "no-store",
  });

  if (!response.ok && response.status !== 206) {
    return {
      ok: false,
      status: 404,
      error: "Uploaded media file could not be verified in storage.",
    };
  }

  const headerBytes = new Uint8Array(await response.arrayBuffer());
  let totalBytes = headerBytes.byteLength;

  const contentRange = response.headers.get("content-range");
  if (contentRange) {
    const match = /\/(\d+)$/.exec(contentRange.trim());
    if (match) {
      totalBytes = Number(match[1]);
    }
  } else {
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isSafeInteger(contentLength) && contentLength > 0) {
      totalBytes = contentLength;
    }
  }

  if (!Number.isSafeInteger(totalBytes) || totalBytes < 1) {
    return {
      ok: false,
      status: 400,
      error: "Uploaded media file size could not be verified.",
    };
  }

  return { ok: true, headerBytes, totalBytes };
}

/**
 * Two-step direct-to-Storage signed upload flow:
 * 1. action: "prepare" -> validates ownership, limits, size, and header magic bytes,
 *    then mints a short-lived signed upload URL for a server-assigned immutable path.
 * 2. action: "finalize" -> inspects actual uploaded Storage header bytes & size,
 *    deletes any forged/oversized upload immediately, and registers metadata via RPC.
 *
 * Avoids Vercel's 4.5 MB serverless body limit while keeping SUPABASE_SECRET_KEY
 * strictly server-side and enforcing full server-side signature verification.
 */
async function handleSignedUploadJson(
  request: NextRequest,
  authResult: Extract<Awaited<ReturnType<typeof getVerifiedServerUser>>, { ok: true }>,
  rateHeaders: Record<string, string>,
): Promise<NextResponse> {
  const parsedBody = await parseJsonBodyWithLimit(request, 16 * 1024);
  if (!parsedBody.ok) {
    return jsonError(parsedBody.error, parsedBody.status);
  }
  const body = parsedBody.data;
  const action = body.action;

  if (action !== "prepare" && action !== "finalize") {
    return jsonError("Unsupported upload action.", 400);
  }

  if (action === "prepare") {
    const fieldCheck = rejectUnexpectedFields(body, [
      "action",
      "listingId",
      "kind",
      "fileSize",
      "headerBase64",
    ]);
    if (!fieldCheck.ok) {
      return jsonError(fieldCheck.error, fieldCheck.status);
    }

    const listingId = body.listingId;
    const declaredKind = body.kind;
    const fileSize = Number(body.fileSize);

    if (
      !isValidUuid(listingId) ||
      (declaredKind !== "photo" && declaredKind !== "video") ||
      !Number.isSafeInteger(fileSize) ||
      fileSize < 1
    ) {
      return jsonError("A valid listing, media kind, and file size are required.", 400);
    }

    const maxBytes =
      declaredKind === "photo"
        ? MARKETPLACE_LIMITS.maxPhotoBytes
        : MARKETPLACE_LIMITS.maxVideoBytes;
    if (fileSize > maxBytes) {
      return jsonError(
        declaredKind === "photo"
          ? "Each photo must be 8 MB or smaller."
          : "The video must be 40 MB or smaller.",
        413,
      );
    }

    const headerBytes = decodeHeaderSampleBase64(body.headerBase64);
    const detected = headerBytes ? detectValidatedMedia(headerBytes) : null;
    if (!detected || detected.kind !== declaredKind) {
      return jsonError(
        "The file content does not match an allowed photo or video type.",
        415,
      );
    }

    const adminClient = createAdminSupabaseClient();
    const { data: listing, error: listingError } = await adminClient
      .from("marketplace_listings")
      .select("id,business_id")
      .eq("id", listingId)
      .maybeSingle();

    if (listingError) {
      logSafeServerError("Marketplace media prepare listing lookup failed", listingError);
      return jsonError("Unable to load listing.", 500);
    }
    if (!listing) {
      return jsonError("Listing is unavailable for media management.", 404);
    }

    const owner = await requireEligibleOwnerByUserId(
      authResult.user.id,
      listing.business_id,
    );
    if (isResponse(owner)) {
      return owner;
    }

    const { data: existingMedia, error: countError } = await adminClient
      .from("marketplace_listing_media")
      .select("media_kind,sort_order")
      .eq("listing_id", listingId);
    if (countError) {
      logSafeServerError("Marketplace media prepare count failed", countError);
      return jsonError("Unable to validate listing media limits.", 500);
    }

    const rows = (existingMedia ?? []) as ExistingMediaRow[];
    const photoCount = rows.filter((item) => item.media_kind === "photo").length;
    const videoCount = rows.filter((item) => item.media_kind === "video").length;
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

    const mediaId = randomUUID();
    const objectPath = `${listing.business_id}/${listing.id}/${mediaId}.${detected.extension}`;

    const { data: signedUpload, error: signedUploadError } =
      await adminClient.storage
        .from(BUCKET)
        .createSignedUploadUrl(objectPath);

    if (signedUploadError || !signedUpload?.token) {
      logSafeServerError("Marketplace media signed upload URL creation failed", signedUploadError);
      return jsonError("Unable to authorize media upload.", 500);
    }

    return NextResponse.json(
      {
        mediaId,
        objectPath,
        token: signedUpload.token,
        signedUrl: signedUpload.signedUrl,
        contentType: detected.contentType,
        kind: detected.kind,
      },
      { status: 201, headers: mergePrivateApiHeaders(rateHeaders) },
    );
  }

  // action === "finalize"
  const fieldCheck = rejectUnexpectedFields(body, [
    "action",
    "listingId",
    "mediaId",
    "objectPath",
    "kind",
  ]);
  if (!fieldCheck.ok) {
    return jsonError(fieldCheck.error, fieldCheck.status);
  }

  const listingId = body.listingId;
  const mediaId = body.mediaId;
  const objectPath = typeof body.objectPath === "string" ? body.objectPath.trim() : "";
  const declaredKind = body.kind;

  if (
    !isValidUuid(listingId) ||
    !isValidUuid(mediaId) ||
    (declaredKind !== "photo" && declaredKind !== "video") ||
    !objectPath
  ) {
    return jsonError("Invalid media finalization payload.", 400);
  }

  const adminClient = createAdminSupabaseClient();
  const { data: listing, error: listingError } = await adminClient
    .from("marketplace_listings")
    .select("id,business_id")
    .eq("id", listingId)
    .maybeSingle();

  if (listingError) {
    logSafeServerError("Marketplace media finalize listing lookup failed", listingError);
    return jsonError("Unable to load listing.", 500);
  }
  if (!listing) {
    return jsonError("Listing is unavailable for media management.", 404);
  }

  const owner = await requireEligibleOwnerByUserId(
    authResult.user.id,
    listing.business_id,
  );
  if (isResponse(owner)) {
    return owner;
  }

  // Strictly bind objectPath to the verified business_id, listing_id, and mediaId.
  const expectedPrefix = `${listing.business_id}/${listing.id}/${mediaId}.`;
  if (!objectPath.startsWith(expectedPrefix)) {
    return jsonError("Invalid media object path.", 400);
  }
  const pathExtension = objectPath.slice(expectedPrefix.length);
  if (!["jpg", "png", "webp", "mp4", "webm"].includes(pathExtension)) {
    return jsonError("Invalid media object path.", 400);
  }

  // Re-verify actual bytes and size stored in Storage (never trust client prepare claims).
  const verifiedObject = await verifyUploadedStorageObject(adminClient, objectPath);
  if (!verifiedObject.ok) {
    return jsonError(verifiedObject.error, verifiedObject.status);
  }

  const maxBytes =
    declaredKind === "photo"
      ? MARKETPLACE_LIMITS.maxPhotoBytes
      : MARKETPLACE_LIMITS.maxVideoBytes;

  const detected = detectValidatedMedia(verifiedObject.headerBytes);
  if (
    !detected ||
    detected.kind !== declaredKind ||
    detected.extension !== pathExtension
  ) {
    await adminClient.storage.from(BUCKET).remove([objectPath]);
    return jsonError(
      "The uploaded file content does not match an allowed photo or video type.",
      415,
    );
  }

  if (verifiedObject.totalBytes < 1 || verifiedObject.totalBytes > maxBytes) {
    await adminClient.storage.from(BUCKET).remove([objectPath]);
    return jsonError("The uploaded file exceeds the allowed size limit.", 413);
  }

  const { data: existingMedia, error: countError } = await adminClient
    .from("marketplace_listing_media")
    .select("media_kind,sort_order")
    .eq("listing_id", listing.id);
  if (countError) {
    logSafeServerError("Marketplace media finalize count failed", countError);
    return jsonError("Unable to validate listing media limits.", 500);
  }

  const nextSortOrder = getNextSortOrder((existingMedia ?? []) as ExistingMediaRow[]);
  const requestClient = await createVerifiedUserSupabaseClient(authResult);

  const { data: metadata, error: metadataError } = await requestClient
    .rpc("register_marketplace_media", {
      p_id: mediaId,
      p_listing_id: listing.id,
      p_business_id: listing.business_id,
      p_object_path: objectPath,
      p_media_kind: detected.kind,
      p_content_type: detected.contentType,
      p_byte_size: verifiedObject.totalBytes,
      p_sort_order: nextSortOrder,
    })
    .single();

  if (metadataError || !metadata) {
    const { error: cleanupError } = await adminClient.storage
      .from(BUCKET)
      .remove([objectPath]);
    if (cleanupError) {
      logSafeServerError("Marketplace media finalize cleanup failed", cleanupError);
    }
    logSafeServerError("Marketplace media finalize registration failed", metadataError);
    return jsonError(
      cleanupError
        ? "Media upload could not be finalized. Please contact support with the time of this upload."
        : "Media upload could not be finalized. Please retry.",
      500,
    );
  }

  const { data: signed, error: signedError } = await adminClient.storage
    .from(BUCKET)
    .createSignedUrl(objectPath, SIGNED_URL_TTL_SECONDS);
  if (signedError || !signed?.signedUrl) {
    logSafeServerError("Marketplace media signing failed", signedError);
    return NextResponse.json(
      { media: metadata },
      { status: 201, headers: mergePrivateApiHeaders(rateHeaders) },
    );
  }

  return NextResponse.json(
    { media: metadata, signedUrl: signed.signedUrl },
    { status: 201, headers: mergePrivateApiHeaders(rateHeaders) },
  );
}

export async function POST(request: NextRequest) {
  try {
    const originCheck = assertSameOriginRequest(request);
    if (!originCheck.ok) {
      return jsonError(originCheck.error, originCheck.status);
    }

    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      buildRateLimitKey({ userId: authResult.user.id, request }),
      {
        namespace: "marketplace-media-upload",
        limit: 40,
        windowMs: 10 * 60_000,
        sensitive: true,
      },
    );
    if (!rateResult.allowed) {
      return jsonError(
        rateResult.backend === "unavailable"
          ? "Rate-limit protection is temporarily unavailable. Please try again shortly."
          : "Too many media uploads. Please wait a few minutes before uploading again.",
        rateResult.backend === "unavailable" ? 503 : 429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const rateHeaders = buildRateLimitHeaders(rateResult);
    const contentType = (request.headers.get("content-type") ?? "").toLowerCase();

    if (contentType.includes("application/json")) {
      return handleSignedUploadJson(request, authResult, rateHeaders);
    }

    if (!contentType.includes("multipart/form-data")) {
      return jsonError(
        "Content-Type must be application/json or multipart/form-data.",
        415,
      );
    }

    // Direct multipart fallback is strictly bounded below Vercel's 4.5 MB payload cap;
    // larger photos (up to 8 MB) and videos (up to 40 MB) use the signed JSON upload flow.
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
      MAX_SERVER_PROXY_UPLOAD_BYTES + MAX_MULTIPART_OVERHEAD_BYTES
    ) {
      return jsonError(
        "Direct uploads larger than 4 MB must use the signed upload flow.",
        413,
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

    if (file.size < 1 || file.size > MAX_SERVER_PROXY_UPLOAD_BYTES) {
      return jsonError(
        "Direct uploads larger than 4 MB must use the signed upload flow.",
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
      logSafeServerError("Marketplace media listing lookup failed", listingError);
      return jsonError("Unable to load listing.", 500);
    }
    if (!listing) {
      return jsonError("Listing is unavailable for media management.", 404);
    }

    const owner = await requireEligibleOwnerByUserId(
      authResult.user.id,
      listing.business_id,
    );
    if (isResponse(owner)) {
      return owner;
    }

    const { data: existingMedia, error: countError } = await adminClient
      .from("marketplace_listing_media")
      .select("media_kind,sort_order")
      .eq("listing_id", listingId);
    if (countError) {
      logSafeServerError("Marketplace media count failed", countError);
      return jsonError("Unable to validate listing media limits.", 500);
    }

    const rows = (existingMedia ?? []) as ExistingMediaRow[];
    const photoCount = rows.filter((item) => item.media_kind === "photo").length;
    const videoCount = rows.filter((item) => item.media_kind === "video").length;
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

    const headerChunk = new Uint8Array(await file.slice(0, 256).arrayBuffer());
    const detected = detectValidatedMedia(headerChunk);
    if (!detected || detected.kind !== declaredKind) {
      return jsonError(
        "The file content does not match an allowed photo or video type.",
        415,
      );
    }

    const bytes = Buffer.from(await file.arrayBuffer());
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_SERVER_PROXY_UPLOAD_BYTES) {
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
      logSafeServerError("Marketplace media upload failed", uploadError);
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
        p_sort_order: getNextSortOrder(rows),
      })
      .single();

    if (metadataError || !metadata) {
      const { error: cleanupError } = await adminClient.storage
        .from(BUCKET)
        .remove([path]);
      if (cleanupError) {
        logSafeServerError("Marketplace media cleanup failed", cleanupError);
      }
      logSafeServerError("Marketplace media metadata insert failed", metadataError);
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
    if (signedError || !signed?.signedUrl) {
      logSafeServerError("Marketplace media signing failed", signedError);
      return NextResponse.json(
        { media: metadata },
        { status: 201, headers: mergePrivateApiHeaders(rateHeaders) },
      );
    }

    return NextResponse.json(
      { media: metadata, signedUrl: signed.signedUrl },
      { status: 201, headers: mergePrivateApiHeaders(rateHeaders) },
    );
  } catch (error) {
    logSafeServerError("POST /api/marketplace/media error", error);
    return jsonError("Unexpected server error.", 500);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const originCheck = assertSameOriginRequest(request);
    if (!originCheck.ok) {
      return jsonError(originCheck.error, originCheck.status);
    }

    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      buildRateLimitKey({ userId: authResult.user.id, request }),
      {
        namespace: "marketplace-media-delete",
        limit: 30,
        windowMs: 10 * 60_000,
        sensitive: true,
      },
    );
    if (!rateResult.allowed) {
      return jsonError(
        rateResult.backend === "unavailable"
          ? "Rate-limit protection is temporarily unavailable. Please try again shortly."
          : "Too many media removal requests. Please try again later.",
        rateResult.backend === "unavailable" ? 503 : 429,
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
      logSafeServerError("Marketplace media lookup failed", mediaError);
      return jsonError("Unable to load listing media.", 500);
    }
    if (!mediaRow) {
      return jsonError("Listing media was not found.", 404);
    }

    const owner = await requireEligibleOwnerByUserId(
      authResult.user.id,
      mediaRow.business_id,
      404,
      "Listing media was not found.",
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
      logSafeServerError("Marketplace media listing lookup failed", listingError);
      return jsonError("Unable to verify listing ownership.", 500);
    }

    // Delete via verified server-side adminClient scoped strictly to owner.businessId
    // so direct client DELETE on marketplace_listing_media can remain revoked in PostgreSQL.
    const { data: deletedRow, error: deleteError } = await adminClient
      .from("marketplace_listing_media")
      .delete()
      .eq("id", mediaRow.id)
      .eq("listing_id", mediaRow.listing_id)
      .eq("business_id", owner.businessId)
      .select("id")
      .maybeSingle();
    if (deleteError || !deletedRow) {
      logSafeServerError("Marketplace media metadata deletion failed", deleteError);
      return jsonError("Media metadata could not be removed.", 500);
    }

    const { error: removeError } = await adminClient.storage
      .from(BUCKET)
      .remove([mediaRow.object_path]);
    if (removeError) {
      logSafeServerError("Marketplace media object removal failed", removeError);
      return jsonError(
        "Media metadata was removed, but the storage file could not be deleted.",
        500,
      );
    }

    return NextResponse.json(
      { success: true },
      { headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)) },
    );
  } catch (error) {
    logSafeServerError("DELETE /api/marketplace/media error", error);
    return jsonError("Unexpected server error.", 500);
  }
}
