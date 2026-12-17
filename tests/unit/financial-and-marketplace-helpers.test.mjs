import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { registerOfflineTsTestLoader } from "./helpers/offline-ts-loader.mjs";

registerOfflineTsTestLoader();

const marketplace = await import("../../app/lib/marketplace.ts");
const secureQueries = await import("../../app/lib/secure-queries.ts");
const permissions = await import("../../app/lib/permissions.ts");
const validation = await import("../../app/lib/security/validation.ts");

const ROOT = process.cwd();

test("marketplace parsers validate listing and media schemas strictly", () => {
  const validListing = marketplace.parseMarketplaceListing({
    id: "123e4567-e89b-42d3-a456-426614174000",
    business_id: "223e4567-e89b-42d3-a456-426614174000",
    seller_business_name: "Kigali Hardware",
    product_name: "Portland Cement 50kg",
    description: "Fresh stock ready for pickup",
    price_rwf: "12500",
    category: "Construction",
    is_published: true,
    created_at: "2026-12-15T10:00:00Z",
  });
  assert.ok(validListing);
  assert.equal(validListing.price_rwf, 12500);

  // Rejects non-positive, fractional, or malformed prices and missing fields
  assert.equal(marketplace.parseMarketplaceListing(null), null);
  assert.equal(marketplace.parseMarketplaceListing({ ...validListing, price_rwf: 0 }), null);
  assert.equal(marketplace.parseMarketplaceListing({ ...validListing, price_rwf: -100 }), null);
  assert.equal(marketplace.parseMarketplaceListing({ ...validListing, price_rwf: 100.5 }), null);
  assert.equal(marketplace.parseMarketplaceListing({ ...validListing, is_published: "true" }), null);

  const validMedia = marketplace.parseMarketplaceMedia({
    id: "323e4567-e89b-42d3-a456-426614174000",
    listing_id: validListing.id,
    business_id: validListing.business_id,
    object_path: `${validListing.business_id}/${validListing.id}/photo.jpg`,
    media_kind: "photo",
    content_type: "image/jpeg",
    byte_size: "128687",
    sort_order: 0,
    created_at: "2026-12-15T10:00:00Z",
  });
  assert.ok(validMedia);
  assert.equal(validMedia.byte_size, 128687);
  assert.equal(validMedia.media_kind, "photo");

  assert.equal(marketplace.parseMarketplaceMedia({ ...validMedia, media_kind: "audio" }), null);
  assert.equal(marketplace.parseMarketplaceMedia({ ...validMedia, byte_size: "abc" }), null);
  assert.equal(marketplace.parseMarketplaceMedia(undefined), null);
});

test("marketplace price formatting and client idempotency key helper are deterministic and well-formed", () => {
  const formatted = marketplace.formatMarketplacePrice(15000);
  assert.ok(formatted.endsWith(" RWF"));
  assert.ok(formatted.includes("15") && formatted.includes("000"));

  const key1 = secureQueries.createClientIdempotencyKey("sale");
  const key2 = secureQueries.createClientIdempotencyKey("sale");
  assert.ok(key1.startsWith("sale-"));
  assert.ok(key2.startsWith("sale-"));
  assert.notEqual(key1, key2);
  assert.ok(key1.length >= 16 && key1.length <= 128);
});

test("financial cost visibility matches role defaults and explicit permission overrides", () => {
  // Owner always retains cost visibility regardless of customPermissions array
  assert.equal(permissions.canViewFinancialCosts("owner", []), true);
  // Admin and Manager hold cost visibility under their default role matrices
  assert.equal(permissions.canViewFinancialCosts("admin"), true);
  assert.equal(permissions.canViewFinancialCosts("manager", permissions.getPermissions("manager")), true);
  assert.equal(permissions.canViewFinancialCosts("staff", permissions.getPermissions("staff")), false);
  assert.equal(permissions.canViewFinancialCosts("worker", permissions.getPermissions("worker")), false);

  // Any of reports.view, products.create, or products.edit unlocks cost visibility
  assert.equal(permissions.canViewFinancialCosts("staff", ["reports.view"]), true);
  assert.equal(permissions.canViewFinancialCosts("staff", ["products.create"]), true);
  assert.equal(permissions.canViewFinancialCosts("staff", ["products.edit"]), true);

  // Sales-only, stock-only, or expenses-only permissions must NOT unlock wholesale buying_price
  assert.equal(
    permissions.canViewFinancialCosts("staff", ["sales.view", "sales.create", "expenses.view", "stock.view"]),
    false,
  );
  // Explicit empty array [] denies cost visibility for non-owner roles
  assert.equal(permissions.canViewFinancialCosts("manager", []), false);
  assert.equal(permissions.canViewFinancialCosts("admin", []), false);
});

test("subscription eligibility rejects invalid timestamps and enforces exact status/payment/expiry rules", () => {
  const nowMs = Date.parse("2026-12-16T12:00:00Z");

  assert.equal(
    validation.evaluateBusinessEligibility(
      { status: "active", payment_status: "paid", subscription_end_date: "not-a-date" },
      nowMs,
    ).eligible,
    false,
  );
  assert.equal(
    validation.evaluateBusinessEligibility(
      { status: "active", payment_status: "unpaid", subscription_end_date: "2027-01-14T00:00:00Z" },
      nowMs,
    ).reason,
    "unpaid",
  );
  assert.equal(
    validation.evaluateBusinessEligibility(
      { status: "active", payment_status: "paid", subscription_end_date: "2026-12-16T12:00:00.001Z" },
      nowMs,
    ).eligible,
    true,
  );
  assert.equal(
    validation.evaluateBusinessEligibility(
      { status: "active", payment_status: "paid", subscription_end_date: "2026-12-16T12:00:00.000Z" },
      nowMs,
    ).eligible,
    false,
  );
});

test("record_sale SQL contract stores authoritative base-unit and package-level financial snapshots", () => {
  const migration12 = fs.readFileSync(
    path.join(ROOT, "supabase/migrations/20261213140000_part2_7_review_corrections.sql"),
    "utf8",
  );

  // Authoritative unit/base arithmetic formulas inside public.record_sale()
  assert.match(migration12, /v_base_qty\s*:=\s*pg_catalog\.round\(v_qty \* v_factor, 6\)/);
  assert.match(migration12, /v_expected_unit_price\s*:=\s*pg_catalog\.round\(v_product\.selling_price \* v_factor, 2\)/);
  assert.match(migration12, /v_buying_price\s*:=\s*pg_catalog\.round\(v_base_buying_price \* v_factor, 2\)/);
  assert.match(migration12, /v_line_total\s*:=\s*pg_catalog\.round\(v_qty \* v_unit_price, 2\)/);

  // Immutable snapshot columns written to public.sale_items
  assert.match(migration12, /base_unit,\s*unit_factor,\s*base_quantity,\s*base_buying_price,\s*base_selling_price/);

  // Stock movement ledger written in base units matching deducted v_base_qty
  assert.match(migration12, /-v_base_qty/);
});
