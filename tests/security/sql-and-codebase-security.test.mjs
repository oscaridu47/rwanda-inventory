import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function walkFiles(dir, results = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", ".next", ".git"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, results);
    else results.push(full);
  }
  return results;
}

test("all 6 pre-existing migrations are preserved and 3 ordered Phase A Part 2 migrations exist", () => {
  const migDir = path.join(ROOT, "supabase/migrations");
  const files = fs.readdirSync(migDir).sort();

  const expected = [
    "20261001000000_baseline_core_schema.sql",
    "20261015000000_marketplace_listings.sql",
    "20261016000000_marketplace_media_and_messaging.sql",
    "20261031110000_platform_admin_and_core_table_security_hardening.sql",
    "20261031120000_unify_platform_admin_authorization.sql",
    "20261031130000_enforce_business_approval_and_status_security.sql",
    "20261201100000_phase_a_part2_helpers_and_rls_hardening.sql",
    "20261201110000_phase_a_part2_financial_stock_and_onboarding_hardening.sql",
    "20261201120000_phase_a_part2_marketplace_and_storage_hardening.sql",
  ];

  for (const name of expected) {
    assert.ok(files.includes(name), `Missing expected migration: ${name}`);
  }
});

test("Migration chain dependency order & function return-type conflicts are repaired without DROP CASCADE", () => {
  const m1 = readText("supabase/migrations/20261001000000_baseline_core_schema.sql");
  const m6 = readText("supabase/migrations/20261031130000_enforce_business_approval_and_status_security.sql");

  // M1 defines private.platform_admin and all 4 canonical private helpers before M5/M6 reference them
  assert.match(m1, /create table if not exists private\.platform_admin/);
  assert.match(m1, /create function private\.is_platform_admin\(\)/);
  assert.match(m1, /create or replace function private\.is_business_member\(/);
  assert.match(m1, /create or replace function private\.is_business_owner\(/);
  assert.match(m1, /create or replace function private\.has_business_permission\(/);

  // M6 explicitly drops conflicting jsonb signatures without CASCADE before recreating them
  assert.match(m6, /drop function if exists public\.record_stock_movement\(uuid, uuid, numeric, text, text\);/);
  assert.match(m6, /drop function if exists public\.delete_expense\(uuid, uuid\);/);
  assert.equal(/drop function[\s\S]{0,120}\bcascade\b/i.test(m6), false, "M6 must not use DROP FUNCTION ... CASCADE");
});

test("Migration 1 (helpers & RLS) enforces subscription expiry, strict revocation, and column-level revokes", () => {
  const sql = readText(
    "supabase/migrations/20261201100000_phase_a_part2_helpers_and_rls_hardening.sql",
  );
  const m8 = readText(
    "supabase/migrations/20261201110000_phase_a_part2_financial_stock_and_onboarding_hardening.sql",
  );
  const m9 = readText(
    "supabase/migrations/20261201120000_phase_a_part2_marketplace_and_storage_hardening.sql",
  );

  // Unified active + paid + unexpired check using timezone-safe pg_catalog.now()
  assert.match(sql, /b\.status = 'active'[\s\S]*b\.payment_status = 'paid'[\s\S]*b\.subscription_end_date > pg_catalog\.now\(\)/);

  // Ensure no timestamptz assignment/default/comparison in Migrations 7-9 uses timezone('utc', now())
  assert.equal(sql.includes("timezone('utc'"), false, "Migration 7 must use pg_catalog.now() for timestamptz");
  assert.equal(m9.includes("timezone('utc'"), false, "Migration 9 must use pg_catalog.now() for timestamptz");
  const m8UtcMatches = m8.match(/timezone\('utc', pg_catalog\.now\(\)\)\)::[a-z]+/g) ?? [];
  const m8AllUtcMatches = m8.match(/timezone\('utc', pg_catalog\.now\(\)\)/g) ?? [];
  assert.equal(
    m8UtcMatches.length,
    m8AllUtcMatches.length,
    "Migration 8 must use timezone('utc', pg_catalog.now()) ONLY for explicit ::date extractions",
  );

  // Permission helper returns strict array membership (no fallthrough to role defaults)
  assert.match(sql, /if v_perms is not null and pg_catalog\.jsonb_typeof\(v_perms\) = 'array' then\s+return v_perms \? p_permission;/);

  // Quantity protection trigger uses session_user (never vulnerable current_user bypass)
  assert.match(sql, /rwandainventory\.allow_stock_mutation/);
  assert.match(sql, /session_user not in \('postgres', 'supabase_admin'\)/);

  // products column grants omit buying_price from SELECT and quantity/unit from UPDATE
  const prodSelectMatch = sql.match(/grant select \(([^)]*?)\) on table public\.products to authenticated;/);
  assert.ok(prodSelectMatch, "products column-level SELECT grant must exist");
  assert.equal(prodSelectMatch[1].includes("buying_price"), false);

  const prodUpdateMatch = sql.match(/grant update \(([^)]*?)\) on table public\.products to authenticated;/);
  assert.ok(prodUpdateMatch, "products column-level UPDATE grant must exist");
  assert.equal(prodUpdateMatch[1].includes("quantity"), false);
  assert.equal(/\bunit\b/.test(prodUpdateMatch[1]), false);

  // sale_items column SELECT omits buying_price & base_buying_price
  const saleItemsSelectMatch = sql.match(/grant select \(([^)]*?)\) on table public\.sale_items to authenticated;/);
  assert.ok(saleItemsSelectMatch, "sale_items column-level SELECT grant must exist");
  assert.equal(saleItemsSelectMatch[1].includes("buying_price"), false);

  // Direct writes revoked from financial ledger tables
  assert.match(sql, /revoke all on table public\.sales from public, anon, authenticated;/);
  assert.match(sql, /revoke all on table public\.stock_movements from public, anon, authenticated;/);
  assert.match(sql, /revoke all on table public\.expenses from public, anon, authenticated;/);
});

test("Migration 2 (financial/stock/onboarding) enforces authoritative pricing, idempotency, sorted locks, and canonical stock contract", () => {
  const sql = readText(
    "supabase/migrations/20261201110000_phase_a_part2_financial_stock_and_onboarding_hardening.sql",
  );

  // Idempotency unique indexes
  assert.match(sql, /sales_business_idempotency_key_uidx/);
  assert.match(sql, /stock_movements_business_idempotency_key_uidx/);
  assert.match(sql, /expenses_business_idempotency_key_uidx/);

  // record_sale checks: business_is_active, deterministic lock order, authoritative pricing, reject unconfigured units
  assert.match(sql, /if not private\.business_is_active\(p_business_id\) then/);
  assert.match(sql, /order by p\.id asc\s+for update/);
  assert.match(sql, /Unauthorized price override: unit price does not match the authorized product price/);
  assert.match(sql, /Unit "%" is not configured for product "%"/);
  assert.match(sql, /pg_catalog\.set_config\('rwandainventory\.allow_stock_mutation', 'true', true\)/);

  // Canonical record_stock_movement contract returns BOTH { success, new_quantity } AND { product, movement }
  assert.match(sql, /'success', true,\s*'new_quantity', v_new_quantity,\s*'product', pg_catalog\.to_jsonb\(v_product\),\s*'movement', pg_catalog\.to_jsonb\(v_movement\)/);

  // create_business_with_owner derives email from auth.users and does not overwrite privileged profile fields
  assert.match(sql, /from auth\.users as u\s+where u\.id = v_uid/);
  assert.match(sql, /You already have pending business registrations awaiting approval/);
});

test("Migration 3 (Marketplace) uses stable business_id ownership and enforces active subscription", () => {
  const sql = readText(
    "supabase/migrations/20261201120000_phase_a_part2_marketplace_and_storage_hardening.sql",
  );

  assert.match(sql, /private\.is_business_owner\(p_business_id\)\s+and private\.business_is_active\(p_business_id\)/);
  assert.match(sql, /Listing business_id cannot be reassigned/);
  assert.match(sql, /drop policy if exists "Owners can upload marketplace media" on storage\.objects/);
});

test("API routes enforce server-verified auth, active business status, safe errors, and non-destructive employee removal", () => {
  const teamRoute = readText("app/api/team-users/route.ts");
  assert.match(teamRoute, /getVerifiedServerUser/);
  assert.match(teamRoute, /resolveCallerMembership/);
  assert.match(teamRoute, /Multiple active business memberships found/);

  // ensureBusinessIsActive called in GET, POST, PATCH, and DELETE (4 call sites + 1 definition = 5)
  const activeChecks = teamRoute.match(/ensureBusinessIsActive\(/g) ?? [];
  assert.ok(activeChecks.length >= 5, `Expected ensureBusinessIsActive in all 4 HTTP methods, found ${activeChecks.length - 1}`);

  // DELETE must NEVER call auth.admin.deleteUser (only POST rollback may clean up newly created user)
  const deleteSection = teamRoute.slice(teamRoute.indexOf("export async function DELETE("));
  assert.equal(deleteSection.includes("deleteUser("), false, "DELETE /api/team-users must not delete global auth.users");

  // Marketplace listing & media routes must not authorize via mutable seller_business_name
  const listingDeleteRoute = readText("app/api/marketplace/listings/[listingId]/route.ts");
  assert.equal(listingDeleteRoute.includes("seller_business_name"), false);
  const mediaRoute = readText("app/api/marketplace/media/route.ts");
  assert.equal(mediaRoute.includes("seller_business_name"), false);
  assert.match(mediaRoute, /detectValidatedMedia/);
});

test("Client product edit does not send stale quantity, and sales do not send client unit_price", () => {
  const addProductPage = readText("app/products/add/page.tsx");
  const editSection = addProductPage.slice(
    addProductPage.indexOf("EDIT MODE"),
    addProductPage.indexOf("const existingCfg ="),
  );
  assert.equal(editSection.includes("quantity:"), false, "Product edit update must not overwrite stock quantity");

  const salesNewPage = readText("app/sales/new/page.tsx");
  const recordSaleCall = salesNewPage.slice(
    salesNewPage.indexOf("const items = cart.map("),
    salesNewPage.indexOf('supabase.rpc(\n        "record_sale"') > -1
      ? salesNewPage.indexOf("setCart([]);")
      : salesNewPage.indexOf("setCart([]);"),
  );
  assert.equal(recordSaleCall.includes("unit_price:"), false, "record_sale client should not send client-controlled unit_price");
  assert.match(recordSaleCall, /p_idempotency_key/);
});

test("Server-only secrets remain strictly isolated from client bundles", () => {
  const appFiles = walkFiles(path.join(ROOT, "app")).filter((f) => /\.(ts|tsx)$/.test(f));
  for (const file of appFiles) {
    const content = fs.readFileSync(file, "utf8");
    const isClient = /^\s*["']use client["']/.test(content);
    if (isClient) {
      assert.equal(
        content.includes("SUPABASE_SECRET_KEY"),
        false,
        `Client file ${path.relative(ROOT, file)} must never reference SUPABASE_SECRET_KEY`,
      );
      assert.equal(
        content.includes("SUPABASE_SERVICE_ROLE_KEY"),
        false,
        `Client file ${path.relative(ROOT, file)} must never reference SUPABASE_SERVICE_ROLE_KEY`,
      );
    }
  }
});

test("proxy.ts enforces server-side auth on private pages while keeping public routes accessible", () => {
  const proxySource = readText("proxy.ts");
  assert.match(proxySource, /supabase\.auth\.getUser\(\)/);
  assert.match(proxySource, /"/);
  assert.match(proxySource, /"\/marketplace\/messages"/);
  assert.match(proxySource, /"\/marketplace"/);
  assert.match(proxySource, /"\/auth"/);
  assert.equal(proxySource.includes("getSession("), false, "proxy.ts must not trust getSession() for server identity");
});
