import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerOfflineTsTestLoader } from "../unit/helpers/offline-ts-loader.mjs";

registerOfflineTsTestLoader();

const accessControl = await import("../../app/lib/security/access-control.ts");
const recoveryToken = await import("../../app/lib/security/recovery-token.ts");
const requestGuard = await import("../../app/lib/security/request-guard.ts");
const rateLimit = await import("../../app/lib/security/rate-limit.ts");
const securityHeaders = await import("../../app/lib/security/headers.ts");

const ROOT = process.cwd();

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

// ============================================================================
// 1. AUTHENTICATION: REDIRECT SANITIZATION, SIGNED RECOVERY TOKENS & CALLBACKS
// ============================================================================

test("auth: sanitizeRelativeRedirectPath blocks open redirects, protocol-relative URLs, backslashes, control chars, and auth loops", () => {
  assert.equal(accessControl.sanitizeRelativeRedirectPath("/products?page=2"), "/products?page=2");
  assert.equal(accessControl.sanitizeRelativeRedirectPath("/marketplace/listing/123"), "/marketplace/listing/123");

  const maliciousInputs = [
    "https://evil.example/phish",
    "http://evil.example",
    "//evil.example/steal",
    "/\\evil.example",
    "/products\\..\\admin",
    "javascript:alert(1)",
    "/ok\r\nSet-Cookie: evil=1",
    "/ok\u0000null",
    "   ",
    null,
    undefined,
  ];

  for (const input of maliciousInputs) {
    assert.equal(
      accessControl.sanitizeRelativeRedirectPath(input, { fallback: "/register" }),
      "/register",
      `Expected malicious redirect "${String(input)}" to fall back safely`,
    );
  }

  // Auth-loop prevention when disallowAuthPaths=true
  assert.equal(
    accessControl.sanitizeRelativeRedirectPath("/auth?next=/", {
      fallback: "/register",
      disallowAuthPaths: true,
    }),
    "/register",
  );
  assert.equal(
    accessControl.sanitizeRelativeRedirectPath("/auth/reset-password", {
      fallback: "/register",
      disallowAuthPaths: true,
    }),
    "/register",
  );
  // Explicit recovery callback still allows /auth/reset-password when disallowAuthPaths=false
  assert.equal(
    accessControl.sanitizeRelativeRedirectPath("/auth/reset-password", {
      fallback: "/auth/reset-password",
      disallowAuthPaths: false,
    }),
    "/auth/reset-password",
  );
});

test("auth: HMAC-signed recovery cookie rejects forged, expired, wrong-user, and unsigned cookies", () => {
  const secret = "isolated-unit-test-hmac-secret-material";
  const nowMs = 1_750_000_000_000;
  const userA = "11111111-1111-4111-8111-111111111111";
  const userB = "22222222-2222-4222-8222-222222222222";

  const validToken = recoveryToken.createSignedRecoveryCookieValue(userA, {
    nowMs,
    secret,
  });

  // Valid within TTL for exact user
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(validToken, userA, {
      nowMs: nowMs + 60_000,
      secret,
    }),
    true,
  );

  // Wrong user rejected
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(validToken, userB, {
      nowMs: nowMs + 60_000,
      secret,
    }),
    false,
  );

  // Expired token rejected
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(validToken, userA, {
      nowMs: nowMs + accessControl.RECOVERY_SESSION_TTL_SECONDS * 1000 + 1,
      secret,
    }),
    false,
  );

  // Tampered timestamp or signature rejected
  const [uid, exp, sig] = validToken.split(".");
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(
      `${uid}.${Number(exp) + 999999}.${sig}`,
      userA,
      { nowMs, secret },
    ),
    false,
  );
  const flippedSig = (sig[0] === "a" ? "b" : "a") + sig.slice(1);
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(`${uid}.${exp}.${flippedSig}`, userA, {
      nowMs,
      secret,
    }),
    false,
  );

  // Unsigned / legacy format rejected
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(`${userA}:${nowMs + 60_000}`, userA, {
      nowMs,
      secret,
    }),
    false,
  );
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(null, userA, { nowMs, secret }),
    false,
  );
});

test("auth: validateRecoverySecretConfig rejects weak RECOVERY_COOKIE_SECRET, enforces dedicated isolation, and fails closed in production", () => {
  // 1. Weak dedicated secret (< 32 chars) rejected even when SUPABASE_SECRET_KEY exists
  assert.deepEqual(
    recoveryToken.validateRecoverySecretConfig({
      NODE_ENV: "production",
      RECOVERY_COOKIE_SECRET: "too-short-secret",
      SUPABASE_SECRET_KEY: "s".repeat(48),
    }),
    { ok: false, reason: "dedicated_secret_too_short" },
  );

  // 2. Missing both secrets in production fails closed
  assert.deepEqual(
    recoveryToken.validateRecoverySecretConfig({
      NODE_ENV: "production",
    }),
    { ok: false, reason: "missing_in_production" },
  );

  // 3. Dedicated >= 32-char secret preferred over SUPABASE_SECRET_KEY
  const dedicatedSecret = "d".repeat(48);
  const supabaseSecret = "s".repeat(48);
  const dedicatedCheck = recoveryToken.validateRecoverySecretConfig({
    NODE_ENV: "production",
    RECOVERY_COOKIE_SECRET: dedicatedSecret,
    SUPABASE_SECRET_KEY: supabaseSecret,
  });
  assert.equal(dedicatedCheck.ok, true);
  if (dedicatedCheck.ok) {
    assert.equal(dedicatedCheck.source, "dedicated");
  }

  // 4. Token signed with SUPABASE_SECRET_KEY fails verification when dedicated secret is active
  const nowMs = 1_750_000_000_000;
  const uid = "33333333-3333-4333-8333-333333333333";
  const oldToken = recoveryToken.createSignedRecoveryCookieValue(uid, {
    nowMs,
    secret: supabaseSecret,
  });
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(oldToken, uid, {
      nowMs: nowMs + 1000,
      secret: dedicatedSecret,
    }),
    false,
  );

  // 5. Short explicit secret throws on sign and returns false on verify
  assert.throws(() =>
    recoveryToken.createSignedRecoveryCookieValue(uid, { nowMs, secret: "short" }),
  );
  assert.equal(
    recoveryToken.verifySignedRecoveryCookieValue(oldToken, uid, {
      nowMs: nowMs + 1000,
      secret: "short",
    }),
    false,
  );
});

test("auth: email confirmation callback & reset-password flow enforce PKCE, verifyOtp, and recovery-session isolation", () => {
  const confirmRoute = readText("app/auth/confirm/route.ts");
  assert.match(confirmRoute, /exchangeCodeForSession/);
  assert.match(confirmRoute, /verifyOtp/);
  assert.match(confirmRoute, /sanitizeRelativeRedirectPath/);
  assert.match(confirmRoute, /createSignedRecoveryCookieValue/);
  assert.match(confirmRoute, /httpOnly:\s*true/);
  assert.match(confirmRoute, /recovery_sent_at/);
  assert.match(confirmRoute, /checkRateLimit/);

  const recoverySessionRoute = readText("app/api/auth/recovery-session/route.ts");
  assert.match(recoverySessionRoute, /getVerifiedServerUser/);
  assert.match(recoverySessionRoute, /verifySignedRecoveryCookieValue/);
  assert.match(recoverySessionRoute, /assertSameOriginRequest/);
  assert.match(recoverySessionRoute, /PRIVATE_NO_STORE_HEADERS/);

  const resetPage = readText("app/auth/reset-password/page.tsx");
  assert.match(resetPage, /\/auth\/confirm/);
  assert.match(resetPage, /\/api\/auth\/recovery-session/);
  assert.match(resetPage, /PASSWORD_RECOVERY/);
  assert.match(resetPage, /logout\(/);
  assert.match(resetPage, /clearTimeout/);

  const authPage = readText("app/auth/page.tsx");
  assert.match(authPage, /\/auth\/confirm\?next=/);
  assert.match(authPage, /\/auth\/confirm\?type=recovery&next=/);
  assert.match(authPage, /sanitizeRelativeRedirectPath/);
  assert.equal(
    /status\s*===\s*"error"\s*&&\s*authState\.user/.test(authPage),
    false,
    "app/auth/page.tsx must not fall open when authState.status === 'error'",
  );

  const adminDashboard = readText("app/admin/dashboard/page.tsx");
  assert.match(adminDashboard, /await logout\(\)/);
  assert.equal(
    adminDashboard.includes("supabase.auth.signOut("),
    false,
    "admin dashboard must use centralized logout() to clear local state",
  );
});

// ============================================================================
// 2. AUTHORIZATION: FAIL-CLOSED PERMISSIONGUARD, SESSION ISOLATION & RBAC
// ============================================================================

test("authorization: evaluatePermissionGuardDecision strictly fails closed on errors and enforces lifecycle/permission states", () => {
  const cachedOwner = {
    role: "owner",
    permissions: ["dashboard.view", "accounts.manage"],
    active: true,
  };

  // CRITICAL: status === "error" MUST NEVER allow access even if a cached owner object exists!
  const errDecision = accessControl.evaluatePermissionGuardDecision(
    {
      status: "error",
      user: cachedOwner,
      business: { status: "active" },
      message: "Temporary auth verification error",
    },
    "dashboard.view",
  );
  assert.deepEqual(errDecision, {
    action: "error",
    message: "Temporary auth verification error",
  });

  // Unauthenticated, platform_admin, onboarding, and inactive membership states
  assert.deepEqual(
    accessControl.evaluatePermissionGuardDecision(
      { status: "unauthenticated", user: null, business: null },
      "dashboard.view",
    ),
    { action: "redirect", to: "/auth" },
  );
  assert.deepEqual(
    accessControl.evaluatePermissionGuardDecision(
      { status: "platform_admin", user: null, business: null },
      "dashboard.view",
    ),
    { action: "redirect", to: "/admin/dashboard" },
  );
  assert.deepEqual(
    accessControl.evaluatePermissionGuardDecision(
      { status: "needs_onboarding", user: null, business: null },
      "dashboard.view",
    ),
    { action: "redirect", to: "/register" },
  );
  assert.deepEqual(
    accessControl.evaluatePermissionGuardDecision(
      { status: "inactive_membership", user: null, business: null },
      "dashboard.view",
    ),
    { action: "logout_and_redirect", to: "/auth" },
  );

  // Deactivated user even under authenticated status logs out immediately
  assert.deepEqual(
    accessControl.evaluatePermissionGuardDecision(
      {
        status: "authenticated",
        user: { role: "staff", permissions: ["sales.view"], active: false },
        business: { status: "active" },
      },
      "sales.view",
    ),
    { action: "logout_and_redirect", to: "/auth" },
  );

  // Business lifecycle lock screens
  for (const state of [
    "pending_approval",
    "rejected",
    "suspended",
    "subscription_expired",
  ]) {
    assert.deepEqual(
      accessControl.evaluatePermissionGuardDecision(
        { status: state, user: cachedOwner, business: { status: "active" } },
        "sales.view",
        false,
      ),
      { action: "lock", lockScreen: state },
    );
  }

  // Subscription page may explicitly opt in to allowWhenSubscriptionExpired=true
  assert.deepEqual(
    accessControl.evaluatePermissionGuardDecision(
      {
        status: "subscription_expired",
        user: cachedOwner,
        business: { status: "active" },
      },
      "dashboard.view",
      true,
    ),
    { action: "allow" },
  );

  // Staff permission enforcement respects explicit revocation
  assert.deepEqual(
    accessControl.evaluatePermissionGuardDecision(
      {
        status: "authenticated",
        user: { role: "staff", permissions: ["sales.view"], active: true },
        business: { status: "active" },
      },
      "accounts.manage",
    ),
    { action: "deny" },
  );
  assert.deepEqual(
    accessControl.evaluatePermissionGuardDecision(
      {
        status: "authenticated",
        user: { role: "staff", permissions: ["sales.view"], active: true },
        business: { status: "active" },
      },
      "sales.view",
    ),
    { action: "allow" },
  );
});

test("authorization: auth.ts, page.tsx, PermissionGuard, barcode, register, and accounts never fall open to localStorage", () => {
  const guardSrc = readText("app/components/PermissionGuard.tsx");
  assert.match(guardSrc, /evaluatePermissionGuardDecision/);
  assert.equal(
    guardSrc.includes("if (authState.user)"),
    false,
    "PermissionGuard must not bypass status === 'error' via cached authState.user",
  );

  const authLib = readText("app/lib/auth.ts");
  assert.equal(
    authLib.includes("Using cached session while offline"),
    false,
    "app/lib/auth.ts must not fall open to unsigned localStorage on verification errors",
  );
  assert.equal(
    /\.from\("profiles"\)\s*\.select\("\*"\)/.test(authLib),
    false,
    "app/lib/auth.ts must use explicit column selection on profiles",
  );
  assert.equal(
    /\.from\("businesses"\)\s*\.select\("\*"\)/.test(authLib),
    false,
    "app/lib/auth.ts must use explicit column selection on businesses",
  );

  const homePage = readText("app/page.tsx");
  assert.equal(
    /status\s*===\s*"error"[\s\S]{0,180}getCurrentUser\(/.test(homePage),
    false,
    "app/page.tsx must not render dashboard from localStorage when auth verification fails",
  );

  const barcodePage = readText("app/barcode/page.tsx");
  assert.match(barcodePage, /<PermissionGuard\b/);

  const registerPage = readText("app/register/page.tsx");
  assert.match(registerPage, /subscription_expired/);
  assert.match(registerPage, /inactive_membership/);

  const accountsPage = readText("app/accounts/page.tsx");
  assert.match(accountsPage, /function AccountsContent\(/);
  assert.match(accountsPage, /<PermissionGuard permission="accounts\.manage">\s*<AccountsContent \/>\s*<\/PermissionGuard>/);
  assert.match(accountsPage, /permissions:\s*getPermissions\("staff"\)/);
});

test("authorization: proxy.ts fails closed on unrecognized routes and applies private no-store headers to /api/*", () => {
  const proxySrc = readText("proxy.ts");
  assert.match(proxySrc, /"\/auth\/confirm"/);
  assert.match(proxySrc, /Cache-Control",\s*"private, no-store, max-age=0"/);
  assert.match(proxySrc, /\/\/ Fail closed:[\s\S]*return true;/);
  assert.match(proxySrc, /pathname\}\$\{request\.nextUrl\.search\}/);
});

// ============================================================================
// 3. API SECURITY: CSRF / ORIGIN VALIDATION, PRIVATE CACHE HEADERS & STRICT FIELDS
// ============================================================================

test("api security: assertSameOriginRequest enforces CSRF defense on mutations while permitting GET callbacks & Bearer requests", () => {
  // GET callback always allowed (never breaks Supabase OAuth/email confirmation)
  const getCallback = new Request("https://rwanda-inventory.vercel.app/auth/confirm?code=abc", {
    method: "GET",
    headers: { "sec-fetch-site": "cross-site" },
  });
  assert.deepEqual(requestGuard.assertSameOriginRequest(getCallback), { ok: true });

  // Same-origin POST allowed
  const sameOriginPost = new Request("https://rwanda-inventory.vercel.app/api/team-users", {
    method: "POST",
    headers: {
      origin: "https://rwanda-inventory.vercel.app",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.deepEqual(requestGuard.assertSameOriginRequest(sameOriginPost), { ok: true });

  // Cross-site Sec-Fetch-Site rejected even with Bearer header
  const crossSiteFetch = new Request("https://rwanda-inventory.vercel.app/api/team-users", {
    method: "POST",
    headers: {
      authorization: "Bearer test-token",
      "sec-fetch-site": "cross-site",
    },
  });
  assert.equal(requestGuard.assertSameOriginRequest(crossSiteFetch).ok, false);

  // Mismatched Origin rejected
  const evilOriginPost = new Request("https://rwanda-inventory.vercel.app/api/team-users", {
    method: "POST",
    headers: { origin: "https://attacker.example" },
  });
  assert.equal(requestGuard.assertSameOriginRequest(evilOriginPost).ok, false);

  // Mismatched Referer rejected
  const evilRefererDelete = new Request("https://rwanda-inventory.vercel.app/api/marketplace/media?id=123", {
    method: "DELETE",
    headers: { referer: "https://attacker.example/page" },
  });
  assert.equal(requestGuard.assertSameOriginRequest(evilRefererDelete).ok, false);

  // Cookie-only POST with no Origin, Referer, or Sec-Fetch-Site rejected
  const ambientCookiePost = new Request("https://rwanda-inventory.vercel.app/api/team-users", {
    method: "POST",
    headers: { cookie: "sb-auth-token=fake" },
  });
  assert.equal(requestGuard.assertSameOriginRequest(ambientCookiePost).ok, false);

  // Non-browser Bearer API client without Origin/Referer allowed
  const bearerPost = new Request("https://rwanda-inventory.vercel.app/api/marketplace/messages", {
    method: "POST",
    headers: { authorization: "Bearer valid-jwt" },
  });
  assert.deepEqual(requestGuard.assertSameOriginRequest(bearerPost), { ok: true });
});

test("api security: rejectUnexpectedFields and mergePrivateApiHeaders enforce strict payload and cache contracts", () => {
  assert.deepEqual(
    requestGuard.rejectUnexpectedFields({ listingId: "123" }, ["listingId"]),
    { ok: true },
  );
  const extra = requestGuard.rejectUnexpectedFields(
    { listingId: "123", is_platform_admin: true },
    ["listingId"],
  );
  assert.equal(extra.ok, false);
  if (!extra.ok) {
    assert.equal(extra.status, 400);
  }

  const headers = requestGuard.mergePrivateApiHeaders({ "X-RateLimit-Limit": "20" });
  assert.equal(headers["Cache-Control"], "private, no-store, max-age=0");
  assert.equal(headers.Pragma, "no-cache");
  assert.equal(headers.Vary, "Authorization, Cookie");
  assert.equal(headers["X-RateLimit-Limit"], "20");
});

test("api security: headers.ts emits strict nonce-based CSP (F-SEC-04), locked-down API CSP, COOP, CORP, HSTS, and preserves Supabase origins", () => {
  const nonceA = securityHeaders.generateCspNonce();
  const nonceB = securityHeaders.generateCspNonce();
  assert.notEqual(nonceA, nonceB, "Each request must receive a fresh cryptographic nonce");
  assert.ok(nonceA.length >= 20, "128-bit base64 nonce must be >= 20 characters");

  const prodHeaders = securityHeaders.buildSecurityHeaders({
    supabaseUrl: "https://example.supabase.co",
    isDevelopment: false,
    nonce: nonceA,
  });
  const map = Object.fromEntries(prodHeaders.map((h) => [h.key, h.value]));

  assert.equal(map["Cross-Origin-Opener-Policy"], "same-origin");
  assert.equal(map["Cross-Origin-Resource-Policy"], "same-origin");
  assert.equal(map["X-Content-Type-Options"], "nosniff");
  assert.equal(map["X-Frame-Options"], "DENY");
  assert.match(map["Strict-Transport-Security"], /max-age=63072000/);

  const csp = map["Content-Security-Policy"];
  assert.match(csp, new RegExp(`script-src 'self' 'nonce-${nonceA.replace(/[+]/g, "\\+")}' 'strict-dynamic'`));
  assert.match(csp, new RegExp(`style-src 'self' 'nonce-${nonceA.replace(/[+]/g, "\\+")}'`));
  assert.match(csp, /connect-src 'self' https:\/\/example\.supabase\.co wss:\/\/example\.supabase\.co/);
  assert.equal(csp.includes("'unsafe-inline'"), false, "Production nonce CSP must NOT allow 'unsafe-inline'");
  assert.equal(csp.includes("'unsafe-eval'"), false, "Production nonce CSP must NOT allow 'unsafe-eval'");
  assert.equal(csp.includes("frame-ancestors 'none'"), true);
  assert.equal(csp.includes("object-src 'none'"), true);
  assert.equal(csp.includes("upgrade-insecure-requests"), true);

  // Locked-down JSON API CSP
  const apiHeaders = securityHeaders.buildSecurityHeaders({
    isDevelopment: false,
    isApi: true,
  });
  const apiMap = Object.fromEntries(apiHeaders.map((h) => [h.key, h.value]));
  assert.equal(
    apiMap["Content-Security-Policy"],
    "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'; upgrade-insecure-requests",
  );

  // Static headers in next.config.ts must NOT emit a conflicting static CSP
  const staticHeaders = securityHeaders.buildStaticSecurityHeaders({ isDevelopment: false });
  assert.equal(
    staticHeaders.some((h) => h.key.toLowerCase().includes("content-security-policy")),
    false,
    "buildStaticSecurityHeaders must omit CSP so next.config.ts never conflicts with proxy.ts nonces",
  );

  // Wiring checks across proxy.ts, next.config.ts, app/layout.tsx, and PermissionGuard.tsx
  const proxySrc = readText("proxy.ts");
  assert.match(proxySrc, /generateCspNonce\(\)/);
  assert.match(proxySrc, /requestHeaders\.set\("x-nonce",\s*nonce\)/);
  assert.match(proxySrc, /requestHeaders\.set\(cspHeaderEntry\.key,\s*cspHeaderEntry\.value\)/);

  const nextConfigSrc = readText("next.config.ts");
  assert.match(nextConfigSrc, /buildStaticSecurityHeaders/);

  const layoutSrc = readText("app/layout.tsx");
  assert.match(layoutSrc, /await connection\(\)/);

  const guardSrc = readText("app/components/PermissionGuard.tsx");
  assert.equal(
    /style\s*=\s*\{\{/.test(guardSrc),
    false,
    "PermissionGuard must not rely on inline style={{...}} attributes under strict style-src nonce CSP",
  );
});

// ============================================================================
// 4. RATE LIMITING: TRUSTED IP EXTRACTION, ATOMIC UPSTASH LUA & FAIL-CLOSED
// ============================================================================

test("rate-limit: getClientIp ignores spoofed x-forwarded-for in production and buildRateLimitKey pins authenticated users", () => {
  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const spoofedReq = new Request("https://rwanda-inventory.vercel.app/api/team-users", {
      headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" },
    });
    assert.equal(rateLimit.getClientIp(spoofedReq), "untrusted-ip");

    const vercelReq = new Request("https://rwanda-inventory.vercel.app/api/team-users", {
      headers: {
        "x-forwarded-for": "9.9.9.9",
        "x-vercel-forwarded-for": "198.51.100.42",
      },
    });
    assert.equal(rateLimit.getClientIp(vercelReq), "198.51.100.42");

    // Authenticated callers key strictly on userId regardless of IP headers
    assert.equal(
      rateLimit.buildRateLimitKey({ userId: "user-abc", request: spoofedReq }),
      "user:user-abc",
    );
    assert.equal(
      rateLimit.buildRateLimitKey({ userId: "user-abc", request: vercelReq }),
      "user:user-abc",
    );
    assert.equal(
      rateLimit.buildRateLimitKey({ request: vercelReq }),
      "ip:198.51.100.42",
    );
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});

test("rate-limit: validateUpstashConfig enforces HTTPS and atomic Lua EVAL fails closed on sensitive backend outage", async () => {
  assert.deepEqual(rateLimit.validateUpstashConfig({}), {
    configured: false,
    reason: "missing",
  });
  assert.deepEqual(
    rateLimit.validateUpstashConfig({
      UPSTASH_REDIS_REST_URL: "http://insecure.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "test-token",
    }),
    { configured: false, reason: "invalid_url" },
  );
  assert.equal(
    rateLimit.validateUpstashConfig({
      UPSTASH_REDIS_REST_URL: "https://valid.upstash.io",
      UPSTASH_REDIS_REST_TOKEN: "test-token",
    }).configured,
    true,
  );

  const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
  const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const prevRequire = process.env.RATE_LIMIT_REQUIRE_DISTRIBUTED;
  const originalFetch = globalThis.fetch;

  try {
    rateLimit.resetMemoryRateLimiterForTests();

    // 1. Verify atomic Lua EVAL request sent to Upstash
    process.env.UPSTASH_REDIS_REST_URL = "https://mock-redis.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "mock-token";
    delete process.env.RATE_LIMIT_REQUIRE_DISTRIBUTED;

    let capturedBody = null;
    globalThis.fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "null"));
      return new Response(JSON.stringify({ result: [2, 45000] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const okResult = await rateLimit.checkRateLimit(
      "user:u1",
      { namespace: "test-atomic", limit: 5, windowMs: 60_000, sensitive: true },
      1_700_000_000_000,
    );
    assert.equal(okResult.allowed, true);
    assert.equal(okResult.backend, "upstash");
    assert.equal(okResult.remaining, 3);
    assert.equal(Array.isArray(capturedBody), true);
    assert.equal(capturedBody[0], "EVAL");
    assert.match(capturedBody[1], /PEXPIRE/);

    // 2. Verify sensitive endpoint FAILS CLOSED when configured Upstash returns HTTP 500
    globalThis.fetch = async () => new Response("error", { status: 500 });
    const outageResult = await rateLimit.checkRateLimit(
      "user:u1",
      { namespace: "test-outage", limit: 5, windowMs: 60_000, sensitive: true },
      1_700_000_000_000,
    );
    assert.equal(outageResult.allowed, false);
    assert.equal(outageResult.backend, "unavailable");
    assert.equal(outageResult.degraded, true);

    // 3. Multi-instance shared Upstash store simulation: two separate invocations
    // sharing one Redis store enforce the exact combined window limit across instances.
    const sharedRedisCounters = new Map();
    globalThis.fetch = async (_url, init) => {
      const args = JSON.parse(String(init?.body ?? "[]"));
      assert.equal(args[0], "EVAL");
      const key = String(args[3]);
      const windowMs = Number(args[4]);
      const nextCount = (sharedRedisCounters.get(key) ?? 0) + 1;
      sharedRedisCounters.set(key, nextCount);
      return new Response(JSON.stringify({ result: [nextCount, windowMs] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const inst1Call1 = await rateLimit.checkRateLimit(
      "user:shared-u1",
      { namespace: "multi-instance", limit: 3, windowMs: 60_000, sensitive: true },
      1_700_000_000_000,
    );
    const inst2Call2 = await rateLimit.checkRateLimit(
      "user:shared-u1",
      { namespace: "multi-instance", limit: 3, windowMs: 60_000, sensitive: true },
      1_700_000_001_000,
    );
    const inst1Call3 = await rateLimit.checkRateLimit(
      "user:shared-u1",
      { namespace: "multi-instance", limit: 3, windowMs: 60_000, sensitive: true },
      1_700_000_002_000,
    );
    const inst2Call4Blocked = await rateLimit.checkRateLimit(
      "user:shared-u1",
      { namespace: "multi-instance", limit: 3, windowMs: 60_000, sensitive: true },
      1_700_000_003_000,
    );
    assert.equal(inst1Call1.allowed, true);
    assert.equal(inst2Call2.allowed, true);
    assert.equal(inst1Call3.allowed, true);
    assert.equal(inst1Call3.remaining, 0);
    assert.equal(inst2Call4Blocked.allowed, false);
    assert.equal(inst2Call4Blocked.backend, "upstash");
    assert.equal(inst2Call4Blocked.remaining, 0);

    // 4. Verify RATE_LIMIT_REQUIRE_DISTRIBUTED=true fails closed when Upstash is missing
    delete process.env.UPSTASH_REDIS_REST_URL;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.RATE_LIMIT_REQUIRE_DISTRIBUTED = "true";
    const requiredResult = await rateLimit.checkRateLimit(
      "user:u2",
      { namespace: "test-required", limit: 5, windowMs: 60_000, sensitive: true },
      1_700_000_000_000,
    );
    assert.equal(requiredResult.allowed, false);
    assert.equal(requiredResult.backend, "unavailable");
  } finally {
    globalThis.fetch = originalFetch;
    if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
    if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    if (prevRequire === undefined) delete process.env.RATE_LIMIT_REQUIRE_DISTRIBUTED;
    else process.env.RATE_LIMIT_REQUIRE_DISTRIBUTED = prevRequire;
    rateLimit.resetMemoryRateLimiterForTests();
  }
});

// ============================================================================
// 5. ALL BUSINESS & MARKETPLACE API ROUTES: CSRF, RATE LIMIT, TENANT & MEDIA SECURITY
// ============================================================================

test("tenant isolation & API hardening: all 5 operational/Marketplace routes enforce Origin check, user-keyed rate limit, and private no-store headers", () => {
  const routes = [
    "app/api/team-users/route.ts",
    "app/api/marketplace/conversations/route.ts",
    "app/api/marketplace/messages/route.ts",
    "app/api/marketplace/listings/[listingId]/route.ts",
    "app/api/marketplace/media/route.ts",
  ];

  for (const relPath of routes) {
    const src = readText(relPath);
    assert.match(src, /assertSameOriginRequest/, `${relPath} must enforce Origin/CSRF validation`);
    assert.match(src, /getVerifiedServerUser/, `${relPath} must verify user identity server-side`);
    assert.match(src, /buildRateLimitKey/, `${relPath} must use tamper-resistant rate-limit keying`);
    assert.match(src, /sensitive:\s*true/, `${relPath} must mark mutating limits as sensitive`);
    assert.match(src, /mergePrivateApiHeaders/, `${relPath} must emit private, no-store headers`);
    assert.match(src, /logSafeServerError/, `${relPath} must use safe structured error logging`);
    assert.equal(
      src.includes("getClientIp("),
      false,
      `${relPath} must not compose raw spoofable IP strings directly`,
    );
  }
});

test("team-users hardening: exact username match, explicit permission validation, profile deactivation sync, and strict fields", () => {
  const src = readText("app/api/team-users/route.ts");
  assert.equal(src.includes('.ilike("username"'), false, "Username lookup must not use wildcard ILIKE");
  assert.match(src, /\.eq\("username",\s*username\)/);
  assert.match(src, /validateExplicitPermissions/);
  assert.match(src, /rejectUnexpectedFields/);
  assert.match(src, /callerPermissions\.includes\("accounts\.manage"\)/);
  assert.match(src, /otherActiveMemberships/);
});

test("marketplace hardening: signed direct-to-Storage upload, server-side magic-byte re-verification, rate-limited messages, and multi-owner inbox", () => {
  const mediaRoute = readText("app/api/marketplace/media/route.ts");
  assert.match(mediaRoute, /createSignedUploadUrl/);
  assert.match(mediaRoute, /verifyUploadedStorageObject/);
  assert.match(mediaRoute, /detectValidatedMedia/);
  assert.match(mediaRoute, /action === "prepare"/);
  assert.match(mediaRoute, /Range:\s*`bytes=0-/);
  assert.match(mediaRoute, /MAX_SERVER_PROXY_UPLOAD_BYTES/);
  // DELETE uses adminClient scoped to owner.businessId (compatible with revoked direct client DELETE)
  const deleteStart = mediaRoute.indexOf("export async function DELETE(");
  assert.ok(deleteStart > 0);
  const mediaDeleteSection = mediaRoute.slice(deleteStart);
  assert.match(mediaDeleteSection, /\.eq\("business_id",\s*owner\.businessId\)/);

  const listingDeleteRoute = readText("app/api/marketplace/listings/[listingId]/route.ts");
  assert.match(listingDeleteRoute, /\.from\("marketplace_listings"\)\s*\.delete\(\)\s*\.eq\("id",\s*listing\.id\)\s*\.eq\("business_id",\s*listing\.business_id\)/);

  const conversationsRoute = readText("app/api/marketplace/conversations/route.ts");
  assert.match(conversationsRoute, /sameBusinessMember/);
  assert.equal(
    conversationsRoute.includes("This seller is not currently eligible"),
    false,
    "Conversations route must return uniform 404 to prevent hidden/expired listing enumeration",
  );

  const messagesRoute = readText("app/api/marketplace/messages/route.ts");
  assert.match(messagesRoute, /createVerifiedUserSupabaseClient/);
  assert.match(messagesRoute, /isBusinessSubscriptionActive/);
  assert.match(messagesRoute, /rejectUnexpectedFields\(parsedBody\.data,\s*\[\s*"conversationId",\s*"body"/);
  assert.equal(
    /export\s+async\s+function\s+(GET|PUT|PATCH|DELETE)\b/.test(messagesRoute),
    false,
    "Messages route must only expose POST",
  );

  const marketplacePage = readText("app/marketplace/page.tsx");
  assert.match(marketplacePage, /uploadToSignedUrl/);
  assert.match(marketplacePage, /action:\s*"prepare"/);
  assert.match(marketplacePage, /action:\s*"finalize"/);

  const threadPage = readText("app/marketplace/messages/[conversationId]/page.tsx");
  assert.match(threadPage, /fetch\("\/api\/marketplace\/messages"/);
  assert.match(threadPage, /order\("created_at",\s*\{\s*ascending:\s*false\s*\}\)/);
  assert.equal(
    threadPage.includes('.from("marketplace_messages")\n        .insert('),
    false,
    "Chat page must send messages via rate-limited /api/marketplace/messages",
  );

  const inboxPage = readText("app/marketplace/messages/page.tsx");
  assert.equal(
    inboxPage.includes(".or(`buyer_user_id.eq."),
    false,
    "Inbox must rely on RLS so co-owners see seller business conversations",
  );

  const listingDetailPage = readText("app/marketplace/listing/[listingId]/page.tsx");
  assert.match(listingDetailPage, /isValidUuid\(params\.listingId\)/);
  const businessStorefrontPage = readText("app/marketplace/business/[businessId]/page.tsx");
  assert.match(businessStorefrontPage, /isValidUuid\(params\.businessId\)/);
});

// ============================================================================
// 6. DATABASE SECURITY MIGRATION 14 (LOCAL, UNEXECUTED) CONTRACTS
// ============================================================================

test("database security: Migration 14 (Phase 3.0B, local unexecuted) enforces strict DELETE revocation, message rate limit, least-privilege RLS, and trigger/RPC parity", () => {
  const m14Path = "supabase/migrations/20261216120000_part3_0b_security_hardening.sql";
  const m14 = readText(m14Path);
  const codeOnly = m14.replace(/--.*$/gm, "");

  // 1. Revokes direct client DELETE on marketplace_listings & marketplace_listing_media
  assert.match(codeOnly, /drop policy if exists "marketplace_listings_owner_delete" on public\.marketplace_listings;/i);
  assert.match(codeOnly, /revoke delete on table public\.marketplace_listings from public, anon, authenticated;/i);
  assert.match(codeOnly, /drop policy if exists "Owners can delete their listing media" on public\.marketplace_listing_media;/i);
  assert.match(codeOnly, /revoke delete on table public\.marketplace_listing_media from public, anon, authenticated;/i);

  // 2. Self-business member block + active seller required for new messages
  assert.match(codeOnly, /create or replace function private\.marketplace_can_start_conversation\(/i);
  assert.match(codeOnly, /from public\.business_members as same_shop_member/i);
  assert.match(codeOnly, /create or replace function private\.marketplace_can_send_message\(/i);
  assert.match(codeOnly, /private\.business_is_active\(conversation\.seller_business_id\)/i);

  // 3. Database-level message rate-limit trigger & covering index
  assert.match(codeOnly, /create index if not exists marketplace_messages_sender_created_idx/i);
  assert.match(codeOnly, /create or replace function private\.enforce_marketplace_message_rate_limit\(\)/i);
  assert.match(codeOnly, /pg_catalog\.pg_advisory_xact_lock\(/i);
  assert.match(codeOnly, /create trigger enforce_marketplace_message_rate_limit_before_insert/i);

  // 4. Least-privilege SELECT RLS tightening on stock_movements, sales, sale_items, get_business_sale_items
  const stockPolicyMatch = codeOnly.match(
    /create policy "stock_movements_tenant_select"[\s\S]*?;\s*/i,
  );
  assert.ok(stockPolicyMatch, "Migration 14 must recreate stock_movements_tenant_select");
  assert.equal(
    stockPolicyMatch[0].includes("'stock.view'"),
    false,
    "stock_movements_tenant_select must not grant audit-log SELECT to stock.view",
  );
  assert.match(stockPolicyMatch[0], /'stock\.history'/);

  const salesPolicyMatch = codeOnly.match(
    /create policy "sales_tenant_select"[\s\S]*?;\s*/i,
  );
  assert.ok(salesPolicyMatch, "Migration 14 must recreate sales_tenant_select");
  assert.equal(
    salesPolicyMatch[0].includes("'expenses.view'"),
    false,
    "sales_tenant_select must not grant sales SELECT to expenses.view",
  );

  const saleItemsPolicyMatch = codeOnly.match(
    /create policy "sale_items_tenant_select"[\s\S]*?;\s*/i,
  );
  assert.ok(saleItemsPolicyMatch, "Migration 14 must recreate sale_items_tenant_select");
  assert.equal(
    saleItemsPolicyMatch[0].includes("'expenses.view'"),
    false,
    "sale_items_tenant_select must not grant sale_items SELECT to expenses.view",
  );

  const saleItemsRpcMatch = codeOnly.match(
    /create or replace function public\.get_business_sale_items[\s\S]*?\$function\$;/i,
  );
  assert.ok(saleItemsRpcMatch, "Migration 14 must update public.get_business_sale_items");
  assert.equal(
    saleItemsRpcMatch[0].includes("'expenses.view'"),
    false,
    "get_business_sale_items must not authorize expenses.view",
  );

  // 5. protect_product_quantity_and_identity() upgraded to SECURITY INVOKER + role GUC
  const prodTriggerMatch = codeOnly.match(
    /create or replace function private\.protect_product_quantity_and_identity\(\)[\s\S]*?\$function\$;/i,
  );
  assert.ok(prodTriggerMatch, "Migration 14 must harden protect_product_quantity_and_identity");
  assert.match(prodTriggerMatch[0], /security invoker/i);
  assert.equal(/security\s+definer/i.test(prodTriggerMatch[0]), false);
  assert.match(prodTriggerMatch[0], /pg_catalog\.current_setting\('role', true\)/);

  // 6. Platform-admin tenant-write rejection parity in record_sale & record_stock_movement
  assert.match(codeOnly, /Platform administrators cannot record tenant business sales/);
  assert.match(codeOnly, /Platform administrators cannot modify tenant business stock/);
});
