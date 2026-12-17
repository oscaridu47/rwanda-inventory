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

test("all 13 ordered production migrations are preserved (historical 1-10 and Part 2.7 11-13)", () => {
  const migDir = path.join(ROOT, "supabase/migrations");
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();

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
    "20261204100000_part2_5_timezone_privileges_and_status_hardening.sql",
    "20261213120000_part2_7_hosted_upgrade_reconciliation.sql",
    "20261213140000_part2_7_review_corrections.sql",
    "20261213160000_part2_7_protect_business_admin_role_guc.sql",
  ];

  for (const name of expected) {
    assert.ok(files.includes(name), `Missing expected migration: ${name}`);
  }
});

test("Migrations 10-13 (Part 2.5 & Part 2.7) enforce timezone safety, fail-closed RLS audit, base-unit sales, and role-GUC trigger hardening", () => {
  const m10 = readText("supabase/migrations/20261204100000_part2_5_timezone_privileges_and_status_hardening.sql");
  const m11 = readText("supabase/migrations/20261213120000_part2_7_hosted_upgrade_reconciliation.sql");
  const m12 = readText("supabase/migrations/20261213140000_part2_7_review_corrections.sql");
  const m13 = readText("supabase/migrations/20261213160000_part2_7_protect_business_admin_role_guc.sql");

  // Part 2.5 timezone default standardization and MVCC-safe Marketplace visibility
  assert.match(m10, /set default pg_catalog\.now\(\)/i);
  assert.match(m10, /products_finite_bounds_chk/);

  // Part 2.7 reconciliation resets all 14 tables via $priv_reset$ and re-grants least-privilege access
  assert.match(m11, /revoke all on table %I\.%I from public, anon, authenticated/);
  assert.match(m11, /\('public', 'sales'\)/);
  assert.match(m11, /\('public', 'stock_movements'\)/);
  assert.match(m11, /\('public', 'expenses'\)/);
  assert.match(m11, /grant select on table public\.sales to authenticated;/);
  assert.match(m11, /grant select on table public\.stock_movements to authenticated;/);
  assert.match(m11, /grant select on table public\.expenses to authenticated;/);
  assert.match(m11, /grant update \(name\) on table public\.businesses to authenticated;/);

  // Part 2.7 review corrections enforce fail-closed RLS check & base-unit stock movement fix
  assert.match(m12, /sale_items_unit_factor_positive_chk/);
  assert.match(m12, /relrowsecurity/i);
  assert.match(m12, /create or replace function public\.record_sale\(/i);

  // Part 2.7 final role-GUC hardening on private.protect_business_admin_fields()
  const m13CodeOnly = m13.replace(/--.*$/gm, "");
  assert.match(m13CodeOnly, /create or replace function private\.protect_business_admin_fields\(\)/i);
  assert.match(m13CodeOnly, /pg_catalog\.current_setting\('role', true\)/);
  assert.match(m13CodeOnly, /using errcode = '42501'/);
  assert.equal(/security\s+definer/i.test(m13CodeOnly), false, "Migration 13 protect_business_admin_fields must remain SECURITY INVOKER");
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
  const editStart = addProductPage.indexOf("EDIT MODE");
  const editEnd = addProductPage.indexOf("const existingCfg =", editStart);
  assert.ok(
    editStart >= 0 && editEnd > editStart,
    "Expected EDIT MODE update block to exist in app/products/add/page.tsx",
  );
  const editSection = addProductPage.slice(editStart, editEnd);
  assert.match(editSection, /\.from\("products"\)/);
  assert.match(editSection, /\.update\(/);
  assert.equal(editSection.includes("quantity:"), false, "Product edit update must not overwrite stock quantity");

  const salesNewPage = readText("app/sales/new/page.tsx");
  const newSaleStart = salesNewPage.indexOf("const items = cart.map(");
  const newSaleEnd = salesNewPage.indexOf("setCart([]);", newSaleStart);
  assert.ok(
    newSaleStart >= 0 && newSaleEnd > newSaleStart,
    "Expected record_sale call window to exist in app/sales/new/page.tsx",
  );
  const recordSaleCall = salesNewPage.slice(newSaleStart, newSaleEnd);
  assert.match(recordSaleCall, /"record_sale"/);
  assert.equal(recordSaleCall.includes("unit_price:"), false, "record_sale client (sales/new) must not send client-controlled unit_price");
  assert.match(recordSaleCall, /p_idempotency_key/);

  const salesPage = readText("app/sales/page.tsx");
  const singleSaleStart = salesPage.indexOf('"record_sale"');
  const singleSaleEnd = salesPage.indexOf('setQuantity("");', singleSaleStart);
  assert.ok(
    singleSaleStart >= 0 && singleSaleEnd > singleSaleStart,
    "Expected record_sale call window to exist in app/sales/page.tsx",
  );
  const singleSaleCall = salesPage.slice(singleSaleStart, singleSaleEnd);
  assert.equal(singleSaleCall.includes("unit_price:"), false, "record_sale client (sales) must not send client-controlled unit_price");
  assert.match(singleSaleCall, /p_idempotency_key/);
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
  assert.match(proxySource, /pathname\s*===\s*"\/"/);
  assert.match(proxySource, /"\/products"/);
  assert.match(proxySource, /"\/sales"/);
  assert.match(proxySource, /"\/expenses"/);
  assert.match(proxySource, /"\/admin\/dashboard"/);
  assert.match(proxySource, /"\/marketplace\/messages"/);
  assert.match(proxySource, /"\/marketplace"/);
  assert.match(proxySource, /"\/auth"/);
  assert.match(proxySource, /"\/auth\/reset-password"/);
  assert.equal(proxySource.includes("getSession("), false, "proxy.ts must not trust getSession() for server identity");
});
