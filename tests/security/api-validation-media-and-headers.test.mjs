import test from "node:test";
import assert from "node:assert/strict";
import {
  detectValidatedMedia,
  isValidEmail,
  isValidUsername,
  isValidUuid,
  parseJsonBodyWithLimit,
  sanitizeMarketplaceListingInput,
} from "../../app/lib/security/validation.ts";
import {
  buildRateLimitHeaders,
  checkRateLimit,
  resetMemoryRateLimiterForTests,
} from "../../app/lib/security/rate-limit.ts";
import {
  buildContentSecurityPolicy,
  buildSecurityHeaders,
} from "../../app/lib/security/headers.ts";

function buildFtypBox(majorBrand, compatibleBrands = []) {
  const size = 16 + compatibleBrands.length * 4;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write("ftyp", 4, "ascii");
  buf.write(majorBrand, 8, "ascii");
  buf.writeUInt32BE(0, 12);
  compatibleBrands.forEach((brand, index) => {
    buf.write(brand, 16 + index * 4, "ascii");
  });
  return buf;
}

test("media validation accepts genuine JPEG, PNG, WebP, MP4, and WebM files", () => {
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  assert.deepEqual(detectValidatedMedia(jpeg), {
    kind: "photo",
    contentType: "image/jpeg",
    extension: "jpg",
  });

  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
  assert.deepEqual(detectValidatedMedia(png), {
    kind: "photo",
    contentType: "image/png",
    extension: "png",
  });

  const webp = Buffer.concat([
    Buffer.from("RIFF", "ascii"),
    Buffer.from([0x24, 0x00, 0x00, 0x00]),
    Buffer.from("WEBP", "ascii"),
  ]);
  assert.deepEqual(detectValidatedMedia(webp), {
    kind: "photo",
    contentType: "image/webp",
    extension: "webp",
  });

  const mp4 = buildFtypBox("isom", ["iso2", "avc1", "mp41"]);
  assert.deepEqual(detectValidatedMedia(mp4), {
    kind: "video",
    contentType: "video/mp4",
    extension: "mp4",
  });

  const webm = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]),
    Buffer.from("webm", "ascii"),
    Buffer.alloc(16),
  ]);
  assert.deepEqual(detectValidatedMedia(webm), {
    kind: "video",
    contentType: "video/webm",
    extension: "webm",
  });
});

test("media validation rejects disguised ISO-BMFF (.heic, .m4a, .mov, .3gp), MKV, HTML, and SVG payloads", () => {
  // Loose ftyp checks previously accepted these as video/mp4
  assert.equal(detectValidatedMedia(buildFtypBox("heic", ["mif1"])), null);
  assert.equal(detectValidatedMedia(buildFtypBox("M4A ", ["mp42"])), null);
  assert.equal(detectValidatedMedia(buildFtypBox("qt  ", ["qt  "])), null);
  assert.equal(detectValidatedMedia(buildFtypBox("3gp4", ["isom"])), null);

  // Matroska container without webm DocType
  const mkv = Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x88]),
    Buffer.from("matroska", "ascii"),
    Buffer.alloc(16),
  ]);
  assert.equal(detectValidatedMedia(mkv), null);

  // SVG / HTML script injection attempts
  assert.equal(detectValidatedMedia(Buffer.from("<svg onload=alert(1)>")), null);
  assert.equal(detectValidatedMedia(Buffer.from("<html><script>alert(1)</script></html>")), null);
});

test("JSON body parser enforces Content-Type, object shape, and payload size limit", async () => {
  const wrongType = new Request("http://localhost/api/test", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ ok: true }),
  });
  const res1 = await parseJsonBodyWithLimit(wrongType, 1024);
  assert.equal(res1.ok, false);
  assert.equal(res1.status, 415);

  const oversized = new Request("http://localhost/api/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: "x".repeat(2048) }),
  });
  const res2 = await parseJsonBodyWithLimit(oversized, 512);
  assert.equal(res2.ok, false);
  assert.equal(res2.status, 413);

  const arrayBody = new Request("http://localhost/api/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([1, 2, 3]),
  });
  const res3 = await parseJsonBodyWithLimit(arrayBody, 1024);
  assert.equal(res3.ok, false);
  assert.equal(res3.status, 400);

  const validBody = new Request("http://localhost/api/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ listingId: "123e4567-e89b-42d3-a456-426614174000" }),
  });
  const res4 = await parseJsonBodyWithLimit(validBody, 1024);
  assert.equal(res4.ok, true);
});

test("input & Marketplace listing validation enforces exact DB-aligned bounds", () => {
  assert.equal(isValidUuid("123e4567-e89b-42d3-a456-426614174000"), true);
  assert.equal(isValidUuid("not-a-uuid"), false);
  assert.equal(isValidEmail("owner@shop.rw"), true);
  assert.equal(isValidEmail("invalid-email"), false);
  assert.equal(isValidUsername("shop_owner.1"), true);
  assert.equal(isValidUsername("UPPERCASE!"), false);

  assert.equal(
    sanitizeMarketplaceListingInput({
      productName: "A",
      description: "Valid",
      category: "Cement",
      priceRwf: 12000,
    }).ok,
    false,
  );
  assert.equal(
    sanitizeMarketplaceListingInput({
      productName: "Portland Cement 50kg",
      description: "x".repeat(1201),
      category: "Hardware",
      priceRwf: 12000,
    }).ok,
    false,
  );
  assert.equal(
    sanitizeMarketplaceListingInput({
      productName: "Portland Cement 50kg",
      description: "High quality cement",
      category: "x".repeat(61),
      priceRwf: 12000,
    }).ok,
    false,
  );
  assert.equal(
    sanitizeMarketplaceListingInput({
      productName: "Portland Cement 50kg",
      description: "High quality cement",
      category: "Construction",
      priceRwf: 0,
    }).ok,
    false,
  );
  assert.equal(
    sanitizeMarketplaceListingInput({
      productName: "Portland Cement 50kg",
      description: "High quality cement",
      category: "Construction",
      priceRwf: 11500,
    }).ok,
    true,
  );
});

test("rate limiter enforces limits, emits standard headers, and resets after window", async () => {
  resetMemoryRateLimiterForTests();
  const baseTime = 1_700_000_000_000;
  const cfg = { namespace: "test-api", limit: 2, windowMs: 60_000 };

  const first = await checkRateLimit("user-1:127.0.0.1", cfg, baseTime);
  assert.equal(first.allowed, true);
  assert.equal(first.remaining, 1);

  const second = await checkRateLimit("user-1:127.0.0.1", cfg, baseTime + 1000);
  assert.equal(second.allowed, true);
  assert.equal(second.remaining, 0);

  const third = await checkRateLimit("user-1:127.0.0.1", cfg, baseTime + 2000);
  assert.equal(third.allowed, false);
  const headers = buildRateLimitHeaders(third);
  assert.equal(headers["X-RateLimit-Limit"], "2");
  assert.equal(headers["X-RateLimit-Remaining"], "0");
  assert.ok(Number(headers["Retry-After"]) >= 1);

  // Separate user is unaffected
  const otherUser = await checkRateLimit("user-2:127.0.0.1", cfg, baseTime + 2000);
  assert.equal(otherUser.allowed, true);

  // Resets after window elapses
  const afterWindow = await checkRateLimit("user-1:127.0.0.1", cfg, baseTime + 61_000);
  assert.equal(afterWindow.allowed, true);
});

test("HTTP security headers & CSP support Supabase HTTPS/WSS, camera=(self), and frame protection", () => {
  const prodHeaders = buildSecurityHeaders({
    supabaseUrl: "https://example.supabase.co",
    isDevelopment: false,
    reportOnly: false,
  });
  const map = Object.fromEntries(prodHeaders.map((h) => [h.key, h.value]));

  assert.equal(map["X-Content-Type-Options"], "nosniff");
  assert.equal(map["X-Frame-Options"], "DENY");
  assert.equal(map["Referrer-Policy"], "strict-origin-when-cross-origin");
  assert.ok(map["Permissions-Policy"].includes("camera=(self)"));
  assert.ok(map["Strict-Transport-Security"].includes("max-age=63072000"));

  const csp = map["Content-Security-Policy"];
  assert.ok(csp.includes("connect-src 'self' https://example.supabase.co wss://example.supabase.co"));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.equal(csp.includes("'unsafe-eval'"), false);

  const reportOnlyHeaders = buildSecurityHeaders({
    supabaseUrl: "https://example.supabase.co",
    isDevelopment: false,
    reportOnly: true,
  });
  assert.ok(reportOnlyHeaders.some((h) => h.key === "Content-Security-Policy-Report-Only"));

  const devCsp = buildContentSecurityPolicy({
    supabaseUrl: "https://example.supabase.co",
    isDevelopment: true,
  });
  assert.ok(devCsp.includes("'unsafe-eval'"));
});
