import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { RECOVERY_SESSION_TTL_SECONDS } from "./access-control";

export const MIN_RECOVERY_SECRET_LENGTH = 32;

// Process-scoped fallback secret used ONLY in non-production local/test runs
// when neither RECOVERY_COOKIE_SECRET nor SUPABASE_SECRET_KEY is configured.
const EPHEMERAL_FALLBACK_SECRET = randomBytes(32).toString("hex");

export type RecoverySecretConfigResult =
  | {
      ok: true;
      source: "dedicated" | "supabase_fallback" | "ephemeral_dev";
      secret: string;
    }
  | {
      ok: false;
      reason: "dedicated_secret_too_short" | "missing_in_production";
    };

/**
 * Validates server-side recovery cookie signing secret configuration without ever
 * exposing secret values:
 * - Prefers a dedicated RECOVERY_COOKIE_SECRET (>= 32 characters).
 * - Rejects a weak/short RECOVERY_COOKIE_SECRET instead of silently accepting it.
 * - Falls back to SUPABASE_SECRET_KEY only when RECOVERY_COOKIE_SECRET is unset.
 * - Fails closed in production if no valid server secret is configured.
 */
export function validateRecoverySecretConfig(
  env: Record<string, string | undefined> = process.env,
): RecoverySecretConfigResult {
  const dedicated = env.RECOVERY_COOKIE_SECRET?.trim() ?? "";
  if (dedicated) {
    if (dedicated.length < MIN_RECOVERY_SECRET_LENGTH) {
      return { ok: false, reason: "dedicated_secret_too_short" };
    }
    return { ok: true, source: "dedicated", secret: dedicated };
  }

  const supabaseSecret = env.SUPABASE_SECRET_KEY?.trim() ?? "";
  if (supabaseSecret.length >= MIN_RECOVERY_SECRET_LENGTH) {
    return { ok: true, source: "supabase_fallback", secret: supabaseSecret };
  }

  if (env.NODE_ENV === "production") {
    return { ok: false, reason: "missing_in_production" };
  }

  return { ok: true, source: "ephemeral_dev", secret: EPHEMERAL_FALLBACK_SECRET };
}

function deriveSigningKey(explicitSecret?: string): Buffer | null {
  if (explicitSecret !== undefined) {
    const clean = explicitSecret.trim();
    if (clean.length < MIN_RECOVERY_SECRET_LENGTH) {
      return null;
    }
    return createHash("sha256")
      .update(`rwandainventory:recovery-cookie:v1:${clean}`)
      .digest();
  }

  const config = validateRecoverySecretConfig();
  if (!config.ok) {
    return null;
  }

  return createHash("sha256")
    .update(`rwandainventory:recovery-cookie:v1:${config.secret}`)
    .digest();
}

function signPayload(payload: string, key: Buffer): string {
  return createHmac("sha256", key).update(payload).digest("hex");
}

/**
 * Mints an HMAC-SHA256 signed recovery marker bound to a single verified user ID
 * and short expiry window so neither JS nor manual cookie tampering can forge a
 * password-recovery session from an ordinary login.
 * Fails closed if the server signing secret is missing or below minimum length.
 */
export function createSignedRecoveryCookieValue(
  userId: string,
  options: { nowMs?: number; secret?: string } = {},
): string {
  const key = deriveSigningKey(options.secret);
  if (!key) {
    throw new Error(
      "Recovery session signing secret is missing or does not meet minimum length requirements.",
    );
  }

  const nowMs = options.nowMs ?? Date.now();
  const expiresAtMs = nowMs + RECOVERY_SESSION_TTL_SECONDS * 1000;
  const payload = `${userId.trim()}.${expiresAtMs}`;
  const signature = signPayload(payload, key);
  return `${payload}.${signature}`;
}

/**
 * Verifies an HMAC-SHA256 signed recovery marker in constant time.
 * Fails closed (returns false) if the server secret is invalid or missing.
 */
export function verifySignedRecoveryCookieValue(
  cookieValue: string | null | undefined,
  expectedUserId: string | null | undefined,
  options: { nowMs?: number; secret?: string } = {},
): boolean {
  if (!cookieValue || !expectedUserId) {
    return false;
  }

  const key = deriveSigningKey(options.secret);
  if (!key) {
    return false;
  }

  const parts = cookieValue.trim().split(".");
  if (parts.length !== 3) {
    return false;
  }

  const [cookieUid, rawExpiresAt, providedSig] = parts;
  if (
    !cookieUid ||
    cookieUid !== expectedUserId.trim() ||
    !/^\d+$/.test(rawExpiresAt) ||
    !/^[0-9a-f]{64}$/i.test(providedSig)
  ) {
    return false;
  }

  const nowMs = options.nowMs ?? Date.now();
  const expiresAtMs = Number(rawExpiresAt);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= nowMs) {
    return false;
  }

  const payload = `${cookieUid}.${rawExpiresAt}`;
  const expectedSig = signPayload(payload, key);
  const providedBuf = Buffer.from(providedSig.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedSig, "hex");

  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return timingSafeEqual(providedBuf, expectedBuf);
}
