import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerOfflineTsTestLoader } from "./helpers/offline-ts-loader.mjs";

registerOfflineTsTestLoader();

const permissions = await import("../../app/lib/permissions.ts");

const ROOT = process.cwd();

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function walkFiles(dir, results = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, results);
    else results.push(full);
  }
  return results;
}

test("permission matrix: 20 unique permissions, strict least-privilege defaults for staff/worker, and owner/admin completeness", () => {
  const all = permissions.getAllPermissions();
  assert.equal(all.length, 20);
  assert.equal(new Set(all).size, 20);

  // Owner always holds all 20 permissions even when customPermissions = []
  // Admin default matrix holds all 20 permissions (and obeys strict revocation when customPermissions = [])
  for (const perm of all) {
    assert.equal(permissions.hasPermission("owner", perm, []), true);
    assert.equal(permissions.hasPermission("admin", perm), true);
    assert.equal(permissions.hasPermission("admin", perm, []), false);
  }

  const staffDefaults = permissions.getPermissions("staff");
  const workerDefaults = permissions.getPermissions("worker");

  const privilegedPerms = [
    "products.create",
    "products.edit",
    "products.delete",
    "reports.view",
    "expenses.delete",
    "accounts.view",
    "accounts.create",
    "accounts.manage",
    "settings.manage",
  ];

  for (const perm of privilegedPerms) {
    assert.equal(staffDefaults.includes(perm), false, `staff default must not include ${perm}`);
    assert.equal(workerDefaults.includes(perm), false, `worker default must not include ${perm}`);
  }

  // roleHasAllPermissions / roleHasAnyPermission respect explicit revocation
  assert.equal(permissions.roleHasAllPermissions("manager", ["sales.create", "reports.view"]), true);
  assert.equal(permissions.roleHasAnyPermission("manager", ["sales.create", "reports.view"], []), false);
});

test("proxy.ts route classification enforces auth on all operational prefixes and leaves /api/* to JSON auth", () => {
  const proxySource = readText("proxy.ts");

  assert.match(proxySource, /if\s*\(pathname\.startsWith\("\/api\/"\)\)/);
  assert.match(proxySource, /if\s*\(pathname\s*===\s*"\/"\)\s*\{\s*return true;/);

  for (const protectedRoute of [
    "/accounts",
    "/admin/dashboard",
    "/barcode",
    "/expenses",
    "/packaging",
    "/products",
    "/register",
    "/reports",
    "/sales",
    "/settings",
    "/stock",
    "/subscription",
    "/marketplace/messages",
  ]) {
    assert.ok(
      proxySource.includes(`"${protectedRoute}"`),
      `proxy.ts must keep ${protectedRoute} protected`,
    );
  }

  for (const publicRoute of [
    "/auth",
    "/auth/reset-password",
    "/admin",
    "/marketplace",
    "/marketplace/listing/",
    "/marketplace/business/",
  ]) {
    assert.ok(
      proxySource.includes(`"${publicRoute}"`),
      `proxy.ts must explicitly recognize public route ${publicRoute}`,
    );
  }
});

test("tenant isolation: all 4 API routes verify user identity, rate-limit requests, and enforce business eligibility", () => {
  const apiRoutes = [
    "app/api/team-users/route.ts",
    "app/api/marketplace/listings/[listingId]/route.ts",
    "app/api/marketplace/media/route.ts",
    "app/api/marketplace/conversations/route.ts",
  ];

  for (const relPath of apiRoutes) {
    const src = readText(relPath);
    assert.match(src, /getVerifiedServerUser/, `${relPath} must use getVerifiedServerUser`);
    assert.match(src, /checkRateLimit/, `${relPath} must apply checkRateLimit`);
    assert.match(
      src,
      /evaluateBusinessEligibility|isBusinessSubscriptionActive|ensureBusinessIsActive/,
      `${relPath} must enforce active/paid/unexpired business eligibility`,
    );
    assert.equal(
      src.includes("getSession("),
      false,
      `${relPath} must never trust client getSession() for server authorization`,
    );
  }
});

test("database least-privilege contract: Part 2.7 reconciliation enforces zero anon core grants and column-level protections", () => {
  const m11 = readText("supabase/migrations/20261213120000_part2_7_hosted_upgrade_reconciliation.sql");

  assert.match(m11, /revoke all on table %I\.%I from public, anon, authenticated/);
  assert.match(m11, /revoke select \(%I\), insert \(%I\), update \(%I\), references \(%I\) on table %I\.%I from public, anon, authenticated/);

  for (const coreTable of [
    "businesses",
    "profiles",
    "business_members",
    "products",
    "packaging_configs",
    "stock_movements",
    "sales",
    "sale_items",
    "expenses",
  ]) {
    assert.ok(
      m11.includes(`('public', '${coreTable}')`),
      `Migration 11 privilege reset loop must include public.${coreTable}`,
    );
    assert.equal(
      new RegExp(`grant\\s+[^;]*on\\s+table\\s+public\\.${coreTable}\\s+to\\s+[^;]*\\banon\\b`, "i").test(m11),
      false,
      `Migration 11 must not grant anon access on core operational table public.${coreTable}`,
    );
  }

  // Financial ledgers and business_members must not grant direct client INSERT/UPDATE/DELETE
  for (const rpcOnlyTable of ["business_members", "stock_movements", "sales", "sale_items", "expenses"]) {
    assert.equal(
      new RegExp(`grant\\s+(insert|update|delete)[^;]*on\\s+table\\s+public\\.${rpcOnlyTable}\\s+to\\s+authenticated`, "i").test(m11),
      false,
      `Migration 11 must not grant direct client writes on public.${rpcOnlyTable}`,
    );
  }

  // products & sale_items authenticated SELECT grants must omit buying_price
  const prodSelect = m11.match(/grant select \(([^)]*?)\) on table public\.products to authenticated;/);
  assert.ok(prodSelect, "Migration 11 must define column-level SELECT grant on public.products");
  assert.equal(prodSelect[1].includes("buying_price"), false);

  const saleItemsSelect = m11.match(/grant select \(([^)]*?)\) on table public\.sale_items to authenticated;/);
  assert.ok(saleItemsSelect, "Migration 11 must define column-level SELECT grant on public.sale_items");
  assert.equal(saleItemsSelect[1].includes("buying_price"), false);
});

test("test-environment safety guard: no test file embeds the linked project ref, real secrets, or production credentials", () => {
  const refPath = path.join(ROOT, "supabase", ".temp", "project-ref");
  const linkedRef = fs.existsSync(refPath) ? fs.readFileSync(refPath, "utf8").trim() : "";

  const testFiles = walkFiles(path.join(ROOT, "tests")).filter((f) => /\.(mjs|js|ts|sql)$/.test(f));
  assert.ok(testFiles.length >= 8, "Expected test files to be scanned");

  for (const file of testFiles) {
    const rel = path.relative(ROOT, file);
    const content = fs.readFileSync(file, "utf8");

    if (linkedRef) {
      assert.equal(
        content.toLowerCase().includes(linkedRef.toLowerCase()),
        false,
        `Test file ${rel} must never embed the linked Supabase project reference`,
      );
    }

    assert.equal(
      /sb_secret_[A-Za-z0-9_-]{12,}/.test(content),
      false,
      `Test file ${rel} must never contain a real Supabase secret key`,
    );
    assert.equal(
      /eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9\.[A-Za-z0-9_-]{20,}/.test(content),
      false,
      `Test file ${rel} must never contain a real JWT token`,
    );
    assert.equal(
      /readFileSync\([^)]*\.env\.local/.test(content),
      false,
      `Test file ${rel} must never read .env.local`,
    );
  }
});
