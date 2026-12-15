import test from "node:test";
import assert from "node:assert/strict";
import {
  canViewFinancialCosts,
  getAllPermissions,
  getPermissions,
  hasPermission,
} from "../../app/lib/permissions.ts";
import {
  evaluateBusinessEligibility,
  isBusinessSubscriptionActive,
  MIN_PASSWORD_LENGTH,
  validateNewPassword,
} from "../../app/lib/security/validation.ts";

test("permission matrix: owner always holds every permission", () => {
  for (const perm of getAllPermissions()) {
    assert.equal(hasPermission("owner", perm, []), true);
    assert.equal(hasPermission("owner", perm), true);
  }
  assert.equal(canViewFinancialCosts("owner", []), true);
});

test("permission revocation: explicit custom array [] denies all permissions without falling back to role defaults", () => {
  const managerDefaults = getPermissions("manager");
  assert.ok(managerDefaults.includes("sales.create"));
  assert.ok(managerDefaults.includes("products.edit"));
  assert.ok(managerDefaults.includes("reports.view"));

  // Revoking permissions by passing explicit empty array [] must deny access
  assert.equal(hasPermission("manager", "sales.create", []), false);
  assert.equal(hasPermission("manager", "products.edit", []), false);
  assert.equal(hasPermission("manager", "reports.view", []), false);
  assert.equal(hasPermission("staff", "sales.create", []), false);
  assert.equal(hasPermission("worker", "stock.receive", []), false);

  // Revoking only one permission keeps remaining explicit permissions intact
  const customManager = managerDefaults.filter((p) => p !== "products.edit");
  assert.equal(hasPermission("manager", "products.edit", customManager), false);
  assert.equal(hasPermission("manager", "products.view", customManager), true);
});

test("financial data privacy: cashiers and workers cannot view wholesale costs/profits", () => {
  const staffDefaults = getPermissions("staff");
  const workerDefaults = getPermissions("worker");
  const managerDefaults = getPermissions("manager");

  assert.equal(canViewFinancialCosts("staff", staffDefaults), false);
  assert.equal(canViewFinancialCosts("worker", workerDefaults), false);
  assert.equal(canViewFinancialCosts("manager", managerDefaults), true);

  // A manager whose cost-related permissions were explicitly revoked loses cost visibility
  assert.equal(
    canViewFinancialCosts("manager", ["dashboard.view", "products.view", "sales.create"]),
    false,
  );
});

test("business status and subscription eligibility matches database policy", () => {
  const nowMs = Date.parse("2026-12-01T12:00:00Z");

  assert.equal(isBusinessSubscriptionActive(null, nowMs), false);

  const pending = evaluateBusinessEligibility(
    { status: "pending", payment_status: "pending", subscription_end_date: null },
    nowMs,
  );
  assert.equal(pending.eligible, false);
  assert.equal(pending.reason, "pending");

  const rejected = evaluateBusinessEligibility(
    { status: "rejected", payment_status: "paid", subscription_end_date: "2027-01-01T00:00:00Z" },
    nowMs,
  );
  assert.equal(rejected.eligible, false);
  assert.equal(rejected.reason, "rejected");

  const suspended = evaluateBusinessEligibility(
    { status: "suspended", payment_status: "paid", subscription_end_date: "2027-01-01T00:00:00Z" },
    nowMs,
  );
  assert.equal(suspended.eligible, false);
  assert.equal(suspended.reason, "suspended");

  const unpaid = evaluateBusinessEligibility(
    { status: "active", payment_status: "overdue", subscription_end_date: "2027-01-01T00:00:00Z" },
    nowMs,
  );
  assert.equal(unpaid.eligible, false);
  assert.equal(unpaid.reason, "unpaid");

  const expired = evaluateBusinessEligibility(
    { status: "active", payment_status: "paid", subscription_end_date: "2026-11-30T23:59:59Z" },
    nowMs,
  );
  assert.equal(expired.eligible, false);
  assert.equal(expired.reason, "expired");

  const exactBoundary = evaluateBusinessEligibility(
    { status: "active", payment_status: "paid", subscription_end_date: "2026-12-01T12:00:00Z" },
    nowMs,
  );
  assert.equal(exactBoundary.eligible, false);
  assert.equal(exactBoundary.reason, "expired");

  const activePaid = evaluateBusinessEligibility(
    { status: "active", payment_status: "paid", subscription_end_date: "2026-12-31T12:00:00Z" },
    nowMs,
  );
  assert.equal(activePaid.eligible, true);

  const activePaidNoEnd = evaluateBusinessEligibility(
    { status: "active", payment_status: "paid", subscription_end_date: null },
    nowMs,
  );
  assert.equal(activePaidNoEnd.eligible, true);
});

test("new-password policy enforces >= 10 chars with uppercase, lowercase, and digit", () => {
  assert.equal(MIN_PASSWORD_LENGTH, 10);
  assert.equal(validateNewPassword("Short1A").valid, false);
  assert.equal(validateNewPassword("alllowercase123").valid, false);
  assert.equal(validateNewPassword("ALLUPPERCASE123").valid, false);
  assert.equal(validateNewPassword("NoNumbersHere").valid, false);
  assert.equal(validateNewPassword("A".repeat(129) + "a1").valid, false);
  assert.equal(validateNewPassword("StrongPass2026").valid, true);
});
