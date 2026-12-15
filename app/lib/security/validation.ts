export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128;

export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const MARKETPLACE_LIMITS = {
  productNameMin: 2,
  productNameMax: 120,
  descriptionMax: 1200,
  categoryMin: 2,
  categoryMax: 60,
  priceMinRwf: 1,
  priceMaxRwf: 1_000_000_000,
  messageMax: 4000,
  maxPhotos: 5,
  maxVideos: 1,
  maxPhotoBytes: 8 * 1024 * 1024,
  maxVideoBytes: 40 * 1024 * 1024,
} as const;

export function isValidUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value.trim());
}

export function isValidEmail(value: string): boolean {
  const clean = value.trim().toLowerCase();
  return clean.length >= 5 && clean.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean);
}

export function isValidUsername(value: string): boolean {
  return /^[a-z0-9._-]{3,32}$/.test(value);
}

export type PasswordValidationResult =
  | { valid: true }
  | { valid: false; error: string };

/**
 * Enforces the new-password policy for account signups, password resets,
 * and new employee creation without locking out existing users on login.
 */
export function validateNewPassword(password: string): PasswordValidationResult {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) {
    return {
      valid: false,
      error: `Password must be at least ${MIN_PASSWORD_LENGTH} characters long.`,
    };
  }

  if (password.length > MAX_PASSWORD_LENGTH) {
    return {
      valid: false,
      error: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`,
    };
  }

  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasDigit = /\d/.test(password);

  if (!hasLower || !hasUpper || !hasDigit) {
    return {
      valid: false,
      error:
        "Password must include at least one uppercase letter, one lowercase letter, and one number.",
    };
  }

  return { valid: true };
}

export type BusinessSubscriptionSnapshot = {
  status?: string | null;
  payment_status?: string | null;
  paymentStatus?: string | null;
  subscription_end_date?: string | null;
  subscriptionEndDate?: string | null;
};

export type BusinessEligibilityResult =
  | { eligible: true }
  | {
      eligible: false;
      reason:
        | "not_found"
        | "pending"
        | "rejected"
        | "suspended"
        | "unpaid"
        | "expired"
        | "inactive";
      message: string;
    };

/**
 * Mirrors private.business_is_active() in PostgreSQL:
 * status === "active", payment_status === "paid", and subscription_end_date
 * is either null or in the future.
 */
export function evaluateBusinessEligibility(
  business: BusinessSubscriptionSnapshot | null | undefined,
  nowMs: number = Date.now(),
): BusinessEligibilityResult {
  if (!business) {
    return {
      eligible: false,
      reason: "not_found",
      message: "Your business account could not be verified.",
    };
  }

  const status = (business.status ?? "").trim().toLowerCase();
  if (status === "pending") {
    return {
      eligible: false,
      reason: "pending",
      message: "Your business is still pending platform administrator approval.",
    };
  }
  if (status === "rejected") {
    return {
      eligible: false,
      reason: "rejected",
      message: "Your business registration has been rejected.",
    };
  }
  if (status === "suspended") {
    return {
      eligible: false,
      reason: "suspended",
      message: "Your business account is currently suspended.",
    };
  }
  if (status !== "active") {
    return {
      eligible: false,
      reason: "inactive",
      message: "Your business account is not active.",
    };
  }

  const paymentStatus = (
    business.payment_status ??
    business.paymentStatus ??
    ""
  )
    .trim()
    .toLowerCase();

  if (paymentStatus !== "paid") {
    return {
      eligible: false,
      reason: "unpaid",
      message: "Your business subscription payment is not active.",
    };
  }

  const rawEndDate =
    business.subscription_end_date ?? business.subscriptionEndDate ?? null;

  if (rawEndDate) {
    const endMs = Date.parse(rawEndDate);
    if (!Number.isFinite(endMs) || endMs <= nowMs) {
      return {
        eligible: false,
        reason: "expired",
        message: "Your business subscription has expired. Please renew to continue.",
      };
    }
  }

  return { eligible: true };
}

export function isBusinessSubscriptionActive(
  business: BusinessSubscriptionSnapshot | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  return evaluateBusinessEligibility(business, nowMs).eligible;
}

export type DetectedMedia = {
  kind: "photo" | "video";
  contentType:
    | "image/jpeg"
    | "image/png"
    | "image/webp"
    | "video/mp4"
    | "video/webm";
  extension: "jpg" | "png" | "webp" | "mp4" | "webm";
};

const ALLOWED_MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "mp4v",
  "M4V ",
  "dash",
  "msnv",
]);

const DISALLOWED_ISO_MAJOR_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "heim",
  "heis",
  "mif1",
  "msf1",
  "avif",
  "avis",
  "M4A ",
  "M4B ",
  "qt  ",
  "3gp4",
  "3gp5",
  "3gp6",
  "3g2a",
]);

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end && i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

/**
 * Validates file signatures strictly from raw bytes without trusting browser MIME
 * types or file extensions. Rejects non-MP4 ISO-BMFF containers (.heic, .m4a, .mov, .3gp)
 * and non-WebM Matroska files.
 */
export function detectValidatedMedia(bytes: Uint8Array): DetectedMedia | null {
  if (bytes.length < 4) {
    return null;
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { kind: "photo", contentType: "image/jpeg", extension: "jpg" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { kind: "photo", contentType: "image/png", extension: "png" };
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    asciiSlice(bytes, 0, 4) === "RIFF" &&
    asciiSlice(bytes, 8, 12) === "WEBP"
  ) {
    return { kind: "photo", contentType: "image/webp", extension: "webp" };
  }

  // Strict MP4 ISO-BMFF ftyp box validation
  if (bytes.length >= 16 && asciiSlice(bytes, 4, 8) === "ftyp") {
    const boxSize = readUint32BE(bytes, 0);
    if (boxSize >= 16 && boxSize <= Math.min(bytes.length, 256) && boxSize % 4 === 0) {
      const majorBrand = asciiSlice(bytes, 8, 12);
      if (DISALLOWED_ISO_MAJOR_BRANDS.has(majorBrand)) {
        return null;
      }

      if (ALLOWED_MP4_BRANDS.has(majorBrand)) {
        return { kind: "video", contentType: "video/mp4", extension: "mp4" };
      }

      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        const brand = asciiSlice(bytes, offset, offset + 4);
        if (ALLOWED_MP4_BRANDS.has(brand)) {
          return { kind: "video", contentType: "video/mp4", extension: "mp4" };
        }
      }
    }
    return null;
  }

  // Strict WebM EBML header + "webm" DocType check
  if (
    bytes.length >= 16 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    const headerScan = asciiSlice(bytes, 4, Math.min(bytes.length, 64));
    if (headerScan.includes("webm")) {
      return { kind: "video", contentType: "video/webm", extension: "webm" };
    }
    return null;
  }

  return null;
}

export async function parseJsonBodyWithLimit(
  request: Request,
  maxBytes: number = 32 * 1024,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string; status: number }> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    return {
      ok: false,
      error: "Content-Type must be application/json.",
      status: 415,
    };
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      return { ok: false, error: "Invalid Content-Length header.", status: 400 };
    }
    if (contentLength > maxBytes) {
      return { ok: false, error: "Request body is too large.", status: 413 };
    }
  }

  try {
    const raw = await request.text();
    const byteLength = new TextEncoder().encode(raw).byteLength;
    if (byteLength > maxBytes) {
      return { ok: false, error: "Request body is too large.", status: 413 };
    }

    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Request body must be a JSON object.", status: 400 };
    }

    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "Invalid JSON request body.", status: 400 };
  }
}

export function sanitizeMarketplaceListingInput(input: {
  productName: string;
  description: string;
  category: string;
  priceRwf: number;
}): { ok: true; productName: string; description: string; category: string; priceRwf: number } | { ok: false; error: string } {
  const productName = input.productName.trim();
  const description = input.description.trim();
  const category = input.category.trim();
  const priceRwf = input.priceRwf;

  if (
    productName.length < MARKETPLACE_LIMITS.productNameMin ||
    productName.length > MARKETPLACE_LIMITS.productNameMax
  ) {
    return {
      ok: false,
      error: `Product name must be between ${MARKETPLACE_LIMITS.productNameMin} and ${MARKETPLACE_LIMITS.productNameMax} characters.`,
    };
  }

  if (description.length > MARKETPLACE_LIMITS.descriptionMax) {
    return {
      ok: false,
      error: `Description must be ${MARKETPLACE_LIMITS.descriptionMax} characters or fewer.`,
    };
  }

  if (
    category.length < MARKETPLACE_LIMITS.categoryMin ||
    category.length > MARKETPLACE_LIMITS.categoryMax
  ) {
    return {
      ok: false,
      error: `Category must be between ${MARKETPLACE_LIMITS.categoryMin} and ${MARKETPLACE_LIMITS.categoryMax} characters.`,
    };
  }

  if (
    !Number.isSafeInteger(priceRwf) ||
    priceRwf < MARKETPLACE_LIMITS.priceMinRwf ||
    priceRwf > MARKETPLACE_LIMITS.priceMaxRwf
  ) {
    return {
      ok: false,
      error: `Enter a whole-number price between ${MARKETPLACE_LIMITS.priceMinRwf} and ${MARKETPLACE_LIMITS.priceMaxRwf.toLocaleString()} RWF.`,
    };
  }

  return { ok: true, productName, description, category, priceRwf };
}
