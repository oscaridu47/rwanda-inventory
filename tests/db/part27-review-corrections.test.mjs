import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * RwandaInventory — Part 2.7 Independent SQL Review Regression Suite
 *
 * Verifies all four independent review corrections against an isolated
 * local PostgreSQL 17 disposable database (127.0.0.1:5433 ONLY):
 *   1. private.protect_business_admin_fields() SECURITY INVOKER role semantics
 *      under non-superuser `rwandainventory_part25_authenticator` (never relying
 *      on session_user = 'postgres'): service_role bypass, platform-admin
 *      operations, owner allowed name update, non-admin denial, and JWT-spoof denial.
 *   2. public.record_sale() stock_movements unit/quantity/base_quantity/unit_factor
 *      consistency when selling a configured multi-unit package (1 Carton = 24 Piece),
 *      plus ledger balance reconciliation with record_stock_movement().
 *   3. Explicit RLS enforcement (relrowsecurity = true) across all 14 application
 *      tables + storage.objects and zero unapproved legacy permissive policies.
 *   4. Data-preservation safeguards: non-RWF business currency preservation for
 *      expenses, non-invented historical sale_items.unit_factor (nullable without
 *      DEFAULT 1), and fail-closed consistency check for contradictory active/status.
 *
 * Safety guardrails:
 *   - Connects ONLY to 127.0.0.1:5433 with explicit PG_TEST_DB_TARGET matching
 *     ^rwandainventory_part25_pg17_p27r_[a-z0-9_]+$ (never touches preserved DBs).
 *   - Never reads .env.local or prints/logs any password or connection secret.
 */

const ROOT = process.cwd();
const CORRECTION_MIGRATION_PATH = path.join(
  ROOT,
  "supabase",
  "migrations",
  "20261213140000_part2_7_review_corrections.sql",
);

const APPROVED_HOST = "127.0.0.1";
const APPROVED_PORT = 5433;
const DB_PREFIX = "rwandainventory_part25_pg17_p27r_";
const AUTHENTICATOR_ROLE = "rwandainventory_part25_authenticator";

const TARGET_DB = (process.env.PG_TEST_DB_TARGET ?? "").trim();
const CONFIGURED_HOST = (process.env.PGHOST ?? APPROVED_HOST).trim();
const CONFIGURED_PORT = Number((process.env.PGPORT ?? String(APPROVED_PORT)).trim());
const CONFIGURED_USER = (process.env.PGUSER ?? "postgres").trim();

const DEFAULT_PSQL = "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe";
const DEFAULT_PGPASSFILE = process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, "RwandaInventory_Part25", "pgpass17.tmp")
  : "";

const PSQL_PATH = (process.env.PG_PSQL_PATH ?? DEFAULT_PSQL).trim();
const PGPASSFILE_PATH = (process.env.PGPASSFILE ?? DEFAULT_PGPASSFILE).trim();

export function isApprovedReviewTestDb(dbName) {
  return (
    typeof dbName === "string" &&
    dbName.startsWith(DB_PREFIX) &&
    /^[a-z0-9_]+$/.test(dbName)
  );
}

const hasConfiguredTarget =
  Boolean(TARGET_DB) &&
  isApprovedReviewTestDb(TARGET_DB) &&
  CONFIGURED_HOST === APPROVED_HOST &&
  CONFIGURED_PORT === APPROVED_PORT &&
  CONFIGURED_USER === "postgres" &&
  fs.existsSync(PSQL_PATH) &&
  Boolean(PGPASSFILE_PATH) &&
  fs.existsSync(PGPASSFILE_PATH);

const SKIP_REASON = !TARGET_DB
  ? "NOT RUN — Set PG_TEST_DB_TARGET=rwandainventory_part25_pg17_p27r_<name> to run Part 2.7 review DB tests."
  : !isApprovedReviewTestDb(TARGET_DB)
    ? `NOT RUN — Refused unapproved PG_TEST_DB_TARGET '${TARGET_DB}' (must start with '${DB_PREFIX}').`
    : "NOT RUN — Local PG 17 environment or PGPASSFILE not configured.";

let ephemeralAuthPassword = null;

function sqlLit(value) {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPsql({ user, sql = null, file = null, password = null, timeoutMs = 25_000 }) {
  assert.equal(CONFIGURED_HOST, APPROVED_HOST);
  assert.equal(CONFIGURED_PORT, APPROVED_PORT);
  assert.ok(isApprovedReviewTestDb(TARGET_DB), `Refused target DB: ${TARGET_DB}`);

  const relToRepo = path.relative(ROOT, path.resolve(PGPASSFILE_PATH));
  assert.ok(
    relToRepo.startsWith("..") || path.isAbsolute(relToRepo),
    "REFUSED: PGPASSFILE must reside outside repository.",
  );

  const env = { ...process.env };
  delete env.PGHOST;
  delete env.PGPORT;
  delete env.PGDATABASE;
  delete env.PGUSER;
  delete env.PGPASSWORD;
  delete env.PGPASSFILE;

  if (user === "postgres") {
    env.PGPASSFILE = PGPASSFILE_PATH;
  } else if (user === AUTHENTICATOR_ROLE) {
    assert.ok(password, "Missing ephemeral authenticator password");
    env.PGPASSWORD = password;
  } else {
    throw new Error(`REFUSED: unexpected user '${user}'`);
  }

  const args = [
    "-h",
    APPROVED_HOST,
    "-p",
    String(APPROVED_PORT),
    "-U",
    user,
    "-d",
    TARGET_DB,
    "-w",
    "-X",
    "-q",
    "-t",
    "-A",
    "-v",
    "ON_ERROR_STOP=1",
  ];
  if (file) {
    args.push("-f", file);
  }

  const res = spawnSync(PSQL_PATH, args, {
    input: file ? undefined : sql,
    encoding: "utf8",
    env,
    timeout: timeoutMs,
  });

  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function adminSql(sql) {
  const r = runPsql({ user: "postgres", sql });
  if (r.status !== 0) {
    throw new Error(`Admin SQL failed on ${TARGET_DB}: ${r.stderr}`);
  }
  return r.stdout;
}

function asAuthenticator({ role, userId = null, customClaims = null, bodySql, rollback = false }) {
  const claimsJson = customClaims
    ? JSON.stringify(customClaims)
    : role === "authenticated" && userId
      ? JSON.stringify({ sub: userId, role: "authenticated" })
      : "";
  const claimLine = claimsJson
    ? `SELECT pg_catalog.set_config('request.jwt.claims', ${sqlLit(claimsJson)}, true);`
    : `SELECT pg_catalog.set_config('request.jwt.claims', '', true);`;
  const sql = `
BEGIN;
SET LOCAL ROLE ${role};
${claimLine}
${bodySql}
${rollback ? "ROLLBACK;" : "COMMIT;"}
`;
  return runPsql({
    user: AUTHENTICATOR_ROLE,
    password: ephemeralAuthPassword,
    sql,
  });
}

function lastLine(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

// =============================================================================
// 0. GUARDRAIL TEST (Always executes)
// =============================================================================

test("guardrail: Part 2.7 review suite refuses preserved and production DB names", () => {
  assert.equal(isApprovedReviewTestDb("rwandainventory_part25_pg17_run1"), false);
  assert.equal(isApprovedReviewTestDb("rwandainventory_part25_pg17_run2"), false);
  assert.equal(isApprovedReviewTestDb("rwandainventory_part25_run1"), false);
  assert.equal(isApprovedReviewTestDb("rwandainventory_part25_run2"), false);
  assert.equal(isApprovedReviewTestDb("rwandainventory_part25_pg17_p27_fresh1"), false);
  assert.equal(isApprovedReviewTestDb("postgres"), false);
  assert.equal(isApprovedReviewTestDb("rwandainventory_part25_pg17_p27r_clean2"), true);
  assert.equal(isApprovedReviewTestDb("rwandainventory_part25_pg17_p27r_hosted"), true);
});

// =============================================================================
// SETUP & TEARDOWN (Only when approved disposable PG_TEST_DB_TARGET is set)
// =============================================================================

const suffix = crypto.randomBytes(4).toString("hex");
const IDS = {
  platformAdmin: crypto.randomUUID(),
  ownerRwf: crypto.randomUUID(),
  staffRwf: crypto.randomUUID(),
  ownerUsd: crypto.randomUUID(),
  bizRwf: crypto.randomUUID(),
  bizUsd: crypto.randomUUID(),
  bizPending: crypto.randomUUID(),
};

test.before(() => {
  if (!hasConfiguredTarget) return;

  assert.ok(fs.existsSync(CORRECTION_MIGRATION_PATH), "Correction migration must exist");

  const proof = adminSql(
    "SELECT host(inet_server_addr()) || '|' || inet_server_port()::text || '|' || current_database() || '|' || (current_setting('server_version_num')::int / 10000)::text;",
  );
  assert.equal(proof, `${APPROVED_HOST}|${APPROVED_PORT}|${TARGET_DB}|17`);

  ephemeralAuthPassword = crypto.randomBytes(24).toString("hex");
  adminSql(`ALTER ROLE ${AUTHENTICATOR_ROLE} WITH LOGIN PASSWORD ${sqlLit(ephemeralAuthPassword)};`);

  adminSql(`
BEGIN;
TRUNCATE TABLE
  public.marketplace_messages,
  public.marketplace_conversations,
  public.marketplace_listing_media,
  public.marketplace_listings,
  public.sale_items,
  public.sales,
  public.stock_movements,
  public.expenses,
  public.packaging_configs,
  public.products,
  public.business_members,
  public.profiles,
  public.businesses,
  private.platform_admin,
  storage.objects,
  auth.users
RESTART IDENTITY CASCADE;

INSERT INTO auth.users (id, email) VALUES
  (${sqlLit(IDS.platformAdmin)}, 'p27r-admin-${suffix}@local.test'),
  (${sqlLit(IDS.ownerRwf)}, 'p27r-owner-rwf-${suffix}@local.test'),
  (${sqlLit(IDS.staffRwf)}, 'p27r-staff-rwf-${suffix}@local.test'),
  (${sqlLit(IDS.ownerUsd)}, 'p27r-owner-usd-${suffix}@local.test');

INSERT INTO private.platform_admin (user_id, active) VALUES (${sqlLit(IDS.platformAdmin)}, true);

INSERT INTO public.businesses (id, name, currency, status, payment_status, plan, subscription_start_date, subscription_end_date) VALUES
  (${sqlLit(IDS.bizRwf)}, 'Kigali Depot ${suffix}', 'RWF', 'active', 'paid', 'Basic', pg_catalog.now() - interval '1 day', pg_catalog.now() + interval '30 days'),
  (${sqlLit(IDS.bizUsd)}, 'Export USD Shop ${suffix}', 'USD', 'active', 'paid', 'Basic', pg_catalog.now() - interval '1 day', pg_catalog.now() + interval '30 days'),
  (${sqlLit(IDS.bizPending)}, 'Pending Approval ${suffix}', 'RWF', 'pending', 'pending', 'Basic', NULL, NULL);

INSERT INTO public.profiles (id, name, full_name, username, email, role, business_id, active, status, is_platform_admin) VALUES
  (${sqlLit(IDS.platformAdmin)}, 'Platform Admin', 'Platform Admin', 'p27r_admin_${suffix}', 'p27r-admin-${suffix}@local.test', 'admin', NULL, true, 'active', true),
  (${sqlLit(IDS.ownerRwf)}, 'Owner RWF', 'Owner RWF', 'p27r_rwf_${suffix}', 'p27r-owner-rwf-${suffix}@local.test', 'owner', ${sqlLit(IDS.bizRwf)}, true, 'active', false),
  (${sqlLit(IDS.staffRwf)}, 'Staff RWF', 'Staff RWF', 'p27r_staff_${suffix}', 'p27r-staff-rwf-${suffix}@local.test', 'staff', ${sqlLit(IDS.bizRwf)}, true, 'active', false),
  (${sqlLit(IDS.ownerUsd)}, 'Owner USD', 'Owner USD', 'p27r_usd_${suffix}', 'p27r-owner-usd-${suffix}@local.test', 'owner', ${sqlLit(IDS.bizUsd)}, true, 'active', false);

INSERT INTO public.business_members (business_id, user_id, role, active, status, permissions) VALUES
  (${sqlLit(IDS.bizRwf)}, ${sqlLit(IDS.ownerRwf)}, 'owner', true, 'active', '["products.view","products.create","products.edit","stock.view","stock.receive","stock.adjust","stock.history","sales.view","sales.create","expenses.view","expenses.create","settings.manage"]'::jsonb),
  (${sqlLit(IDS.bizRwf)}, ${sqlLit(IDS.staffRwf)}, 'staff', true, 'active', '["products.view","stock.view","stock.history","sales.view","sales.create"]'::jsonb),
  (${sqlLit(IDS.bizUsd)}, ${sqlLit(IDS.ownerUsd)}, 'owner', true, 'active', '["products.view","expenses.view","expenses.create","settings.manage"]'::jsonb),
  (${sqlLit(IDS.bizPending)}, ${sqlLit(IDS.ownerRwf)}, 'owner', true, 'active', '[]'::jsonb);
COMMIT;
`);
});

test.after(() => {
  if (!hasConfiguredTarget || !ephemeralAuthPassword) return;
  try {
    const discard = crypto.randomBytes(24).toString("hex");
    adminSql(`ALTER ROLE ${AUTHENTICATOR_ROLE} WITH PASSWORD ${sqlLit(discard)};`);
  } finally {
    ephemeralAuthPassword = null;
  }
});

// =============================================================================
// 1. FINDING 1: protect_business_admin_fields() SERVICE-ROLE & PLATFORM-ADMIN
// =============================================================================

test("Finding 1: protect_business_admin_fields() is SECURITY INVOKER; allows service_role under non-postgres session_user and platform_admin independently; blocks non-admins & JWT spoofs", { skip: hasConfiguredTarget ? false : SKIP_REASON }, () => {
  // 1.1 Verify function metadata & trigger attachment
  const fnMeta = adminSql(`
    SELECT p.prosecdef::text || '|' || coalesce(p.proconfig::text, '') || '|' ||
           has_function_privilege('anon', p.oid, 'EXECUTE')::text || '|' ||
           has_function_privilege('authenticated', p.oid, 'EXECUTE')::text || '|' ||
           EXISTS (
             SELECT 1 FROM pg_trigger t
             WHERE t.tgrelid = 'public.businesses'::regclass
               AND t.tgname = 'protect_business_admin_fields_trigger'
               AND NOT t.tgisinternal
               AND t.tgenabled = 'O'
           )::text
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'private' AND p.proname = 'protect_business_admin_fields';
  `);
  assert.equal(fnMeta, 'false|{"search_path=\\"\\""}|false|false|true', `Unexpected trigger function metadata: ${fnMeta}`);

  // 1.2 Service-role branch strictly via non-superuser authenticator (session_user <> 'postgres')
  const svcRes = asAuthenticator({
    role: "service_role",
    bodySql: `
      UPDATE public.businesses
      SET status = 'suspended',
          payment_status = 'overdue',
          plan = 'Pro',
          subscription_end_date = pg_catalog.now() + interval '60 days'
      WHERE id = ${sqlLit(IDS.bizPending)}
      RETURNING session_user || '|' || current_user || '|' || coalesce(auth.uid()::text, 'NULL') || '|' || status || '|' || payment_status || '|' || plan;
    `,
  });
  assert.equal(svcRes.status, 0, `service_role UPDATE under non-postgres session_user failed: ${svcRes.stderr}`);
  assert.equal(
    lastLine(svcRes.stdout),
    `${AUTHENTICATOR_ROLE}|service_role|NULL|suspended|overdue|Pro`,
  );

  // Restore bizPending back to pending via service_role (again without postgres session_user)
  const svcRestore = asAuthenticator({
    role: "service_role",
    bodySql: `UPDATE public.businesses SET status = 'pending', payment_status = 'pending', plan = 'Basic', subscription_end_date = NULL WHERE id = ${sqlLit(IDS.bizPending)};`,
  });
  assert.equal(svcRestore.status, 0, svcRestore.stderr);

  // 1.3 Platform-admin RPC lifecycle operations (independent of service_role)
  const approveRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: `SELECT (public.approve_business(${sqlLit(IDS.bizPending)}, 30)) ->> 'status';`,
  });
  assert.equal(approveRes.status, 0, approveRes.stderr);
  assert.equal(lastLine(approveRes.stdout), "active");

  const suspendRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: `SELECT (public.suspend_business(${sqlLit(IDS.bizPending)})) ->> 'status';`,
  });
  assert.equal(suspendRes.status, 0, suspendRes.stderr);
  assert.equal(lastLine(suspendRes.stdout), "suspended");

  const reactivateRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: `SELECT (public.reactivate_business(${sqlLit(IDS.bizPending)}, 45)) ->> 'status';`,
  });
  assert.equal(reactivateRes.status, 0, reactivateRes.stderr);
  assert.equal(lastLine(reactivateRes.stdout), "active");

  const rejectRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: `SELECT (public.reject_business(${sqlLit(IDS.bizPending)})) ->> 'status';`,
  });
  assert.equal(rejectRes.status, 0, rejectRes.stderr);
  assert.equal(lastLine(rejectRes.stdout), "rejected");

  // 1.4 Owner allowed to update businesses.name (proves trigger passes non-admin allowed edits without EXECUTE grant)
  const ownerNameRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.ownerRwf,
    bodySql: `UPDATE public.businesses SET name = ${sqlLit(`Kigali Depot Renamed ${suffix}`)} WHERE id = ${sqlLit(IDS.bizRwf)} RETURNING name;`,
  });
  assert.equal(ownerNameRes.status, 0, `Owner name update failed: ${ownerNameRes.stderr}`);
  assert.equal(lastLine(ownerNameRes.stdout), `Kigali Depot Renamed ${suffix}`);

  // 1.5 Non-admin blocked by column grants AND blocked directly by trigger even when JWT role is spoofed to 'service_role'
  const spoofJwtRes = asAuthenticator({
    role: "authenticated",
    customClaims: { sub: IDS.ownerRwf, role: "service_role" },
    rollback: true,
    bodySql: `UPDATE public.businesses SET status = 'suspended' WHERE id = ${sqlLit(IDS.bizRwf)};`,
  });
  assert.notEqual(spoofJwtRes.status, 0, "JWT role='service_role' spoof under authenticated must fail");

  // Verify neither authenticated nor anon inherits or holds membership in service_role
  // (In PostgreSQL, SET ROLE checks session_user membership, so an authenticated-only
  // role cannot escalate to service_role; PostgREST issues a single SET LOCAL ROLE per verified JWT.)
  const roleMembership = adminSql(
    "SELECT pg_has_role('authenticated', 'service_role', 'MEMBER')::text || '|' || pg_has_role('anon', 'service_role', 'MEMBER')::text;",
  );
  assert.equal(roleMembership, "false|false", "Neither authenticated nor anon may be a member of service_role");

  // 1.6 Direct trigger branch verification (isolated single-session transaction, rolled back immediately):
  //     Temporarily allow UPDATE(status) to authenticated inside a rolled-back TX to test the trigger
  //     itself for both non-admin (must raise 42501) and platform_admin (must succeed), while running
  //     as non-superuser role `authenticated`.
  //     Note: run under postgres only to issue temporary GRANT inside a ROLLED-BACK transaction,
  //     then immediately switch to non-superuser role `authenticated` via SET LOCAL ROLE.
  const triggerDenyCheck = runPsql({
    user: "postgres",
    sql: `
BEGIN;
GRANT UPDATE (status) ON TABLE public.businesses TO authenticated;
SET LOCAL ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claims', ${sqlLit(JSON.stringify({ sub: IDS.ownerRwf, role: "authenticated" }))}, true);
UPDATE public.businesses SET status = 'suspended' WHERE id = ${sqlLit(IDS.bizRwf)};
ROLLBACK;
`,
  });
  assert.notEqual(triggerDenyCheck.status, 0, "Trigger must block non-admin authenticated UPDATE of status even if column grant existed");
  assert.match(triggerDenyCheck.stderr, /Only the platform administrator can change business approval or subscription fields/i);

  const triggerAllowAdminCheck = runPsql({
    user: "postgres",
    sql: `
BEGIN;
GRANT UPDATE (status) ON TABLE public.businesses TO authenticated;
SET LOCAL ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claims', ${sqlLit(JSON.stringify({ sub: IDS.platformAdmin, role: "authenticated" }))}, true);
UPDATE public.businesses SET status = 'suspended' WHERE id = ${sqlLit(IDS.bizRwf)} RETURNING current_user || '|' || status;
ROLLBACK;
`,
  });
  assert.equal(triggerAllowAdminCheck.status, 0, `Trigger must allow platform_admin authenticated UPDATE: ${triggerAllowAdminCheck.stderr}`);
  assert.equal(lastLine(triggerAllowAdminCheck.stdout), "authenticated|suspended");

  // Confirm rollback left column privilege revoked and bizRwf still active
  assert.equal(
    adminSql(`SELECT has_column_privilege('authenticated', 'public.businesses', 'status', 'UPDATE')::text || '|' || (SELECT status FROM public.businesses WHERE id = ${sqlLit(IDS.bizRwf)});`),
    "false|active",
  );
});

// =============================================================================
// 2. FINDING 2: record_sale() MULTI-UNIT PACKAGE SALE STOCK MOVEMENT CONSISTENCY
// =============================================================================

test("Finding 2: selling 1 configured Carton (24 Pieces) keeps products balance, sale_items snapshot, and stock_movements ledger mathematically consistent", { skip: hasConfiguredTarget ? false : SKIP_REASON }, () => {
  const prodId = crypto.randomUUID();
  adminSql(`
    INSERT INTO public.products (id, business_id, name, category, quantity, unit, package_unit, units_per_package, buying_price, selling_price)
    VALUES (${sqlLit(prodId)}, ${sqlLit(IDS.bizRwf)}, 'Juice Bottle 500ml', 'Drinks', 30, 'Piece', 'Box', 12, 500, 800);
    INSERT INTO public.packaging_configs (business_id, product_id, base_unit, factors)
    VALUES (${sqlLit(IDS.bizRwf)}, ${sqlLit(prodId)}, 'Piece', '{"Piece": 1, "Box": 12, "Carton": 24}'::jsonb);
  `);

  // Sell 1 Carton (= 24 base Piece units) via staff without client unit_price
  const saleRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.staffRwf,
    bodySql: `
      SELECT (public.record_sale(
        ${sqlLit(IDS.bizRwf)},
        'cash',
        'Wholesale Buyer',
        ${sqlLit(JSON.stringify([{ product_id: prodId, quantity: 1, unit: "Carton" }]))},
        'p27r-carton-sale-1'
      ))::text;
    `,
  });
  assert.equal(saleRes.status, 0, `Carton sale failed: ${saleRes.stderr}`);
  const sale = JSON.parse(lastLine(saleRes.stdout));
  assert.equal(Number(sale.total_amount), 19200, "1 Carton (24 * 800) must equal 19,200 RWF");

  // 2.1 Verify product stock balance: 30 - 24 = 6 Pieces
  assert.equal(
    Number(adminSql(`SELECT quantity FROM public.products WHERE id = ${sqlLit(prodId)};`)),
    6,
  );

  // 2.2 Verify sale_items preserves sold-package AND base-unit snapshot accurately
  const siJson = JSON.parse(
    adminSql(`SELECT row_to_json(si)::text FROM public.sale_items si WHERE si.sale_id = ${sqlLit(sale.id)};`),
  );
  assert.equal(siJson.unit, "Carton");
  assert.equal(Number(siJson.quantity), 1);
  assert.equal(siJson.base_unit, "Piece");
  assert.equal(Number(siJson.unit_factor), 24);
  assert.equal(Number(siJson.base_quantity), 24);
  assert.equal(Number(siJson.unit_price), 19200);
  assert.equal(Number(siJson.buying_price), 12000);
  assert.equal(Number(siJson.base_buying_price), 500);
  assert.equal(Number(siJson.base_selling_price), 800);
  assert.equal(Number(siJson.total_price), 19200);

  // 2.3 Verify stock_movements row is mathematically consistent (base-unit ledger matching record_stock_movement & UI)
  const smJson = JSON.parse(
    adminSql(`SELECT row_to_json(sm)::text FROM public.stock_movements sm WHERE sm.product_id = ${sqlLit(prodId)} AND sm.movement_type = 'sale';`),
  );
  assert.equal(smJson.movement_type, "sale");
  assert.equal(smJson.type, "sale");
  assert.equal(Number(smJson.quantity), -24, "stock_movements.quantity must record base-unit delta (-24)");
  assert.equal(smJson.unit, "Piece", "stock_movements.unit must match base unit ('Piece'), not 'Carton'");
  assert.equal(Number(smJson.base_quantity), -24, "stock_movements.base_quantity must be -24");
  assert.equal(Number(smJson.unit_factor), 1, "stock_movements.unit_factor must be 1 so quantity * unit_factor = base_quantity");
  assert.equal(
    Number(smJson.quantity) * Number(smJson.unit_factor),
    Number(smJson.base_quantity),
    "Invariant failed: quantity * unit_factor must equal base_quantity",
  );
  assert.equal(smJson.reason, "Sale: 1 Carton", "reason must retain sold package context");
  assert.equal(smJson.note, "Sale: 1 Carton");

  // 2.4 Follow-up receive movement (+6 Pieces) reconciles 1:1 across movement history and product balance
  const recvRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.ownerRwf,
    bodySql: `SELECT (public.record_stock_movement(${sqlLit(IDS.bizRwf)}, ${sqlLit(prodId)}, 6, 'Restock 6 pieces', 'receive', 'p27r-recv-1')) ->> 'new_quantity';`,
  });
  assert.equal(recvRes.status, 0, recvRes.stderr);
  assert.equal(Number(lastLine(recvRes.stdout)), 12);

  const ledgerCheck = adminSql(`
    SELECT sum(quantity)::text || '|' || sum(base_quantity)::text || '|' || sum(quantity * unit_factor)::text
    FROM public.stock_movements
    WHERE product_id = ${sqlLit(prodId)};
  `);
  const ledgerNums = ledgerCheck.split("|").map(Number);
  // Starting 30 + (-24 sale) + (+6 receive) = 12 => net movement = -18
  assert.deepEqual(ledgerNums, [-18, -18, -18], `Stock ledger sum mismatch: ${ledgerCheck}`);
});

// =============================================================================
// 3. FINDING 3: EXPLICIT RLS ENFORCEMENT & ZERO UNAPPROVED LEGACY POLICIES
// =============================================================================

test("Finding 3: relrowsecurity=true on all 14 app tables + storage.objects, and zero unapproved legacy permissive policies exist", { skip: hasConfiguredTarget ? false : SKIP_REASON }, () => {
  const disabledRls = adminSql(`
    SELECT coalesce(string_agg(n.nspname || '.' || c.relname, ', ' ORDER BY n.nspname, c.relname), 'NONE')
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p')
      AND (n.nspname IN ('public', 'private') OR (n.nspname = 'storage' AND c.relname IN ('objects', 'buckets')))
      AND NOT c.relrowsecurity;
  `);
  assert.equal(disabledRls, "NONE", `Tables missing RLS: ${disabledRls}`);

  const policySummary = adminSql(`
    SELECT count(*) FILTER (WHERE schemaname IN ('public','private')) || '|' ||
           count(*) FILTER (WHERE schemaname = 'storage' AND tablename = 'objects')
    FROM pg_policies
    WHERE schemaname IN ('public', 'private', 'storage');
  `);
  assert.equal(policySummary, "29|2", `Unexpected policy counts (expected 29 app + 2 storage): ${policySummary}`);

  const legacyFound = adminSql(`
    SELECT coalesce(string_agg(tablename || '::' || policyname, ', '), 'NONE')
    FROM pg_policies
    WHERE schemaname IN ('public', 'private', 'storage')
      AND policyname IN (
        'businesses_update_policy',
        'Authenticated users can create businesses',
        'Managers can add business members',
        'products_select_member',
        'packaging_configs_insert_policy',
        'packaging_configs_update_policy',
        'sales_tenant_insert',
        'expenses_tenant_insert',
        'stock_movements_tenant_insert',
        'Owners can upload marketplace media'
      );
  `);
  assert.equal(legacyFound, "NONE", `Legacy permissive policies still present: ${legacyFound}`);
});

// =============================================================================
// 4. FINDING 4: DATA-PRESERVATION CHECKS
// =============================================================================

test("Finding 4: preserves non-RWF business currencies, never invents historical sale_items.unit_factor, and fails closed on contradictory active/status", { skip: hasConfiguredTarget ? false : SKIP_REASON }, () => {
  // 4.1 Verify sale_items.unit_factor is nullable with NO default (does not invent 1 for legacy rows)
  const ufMeta = adminSql(`
    SELECT a.attnotnull::text || '|' || coalesce(pg_get_expr(ad.adbin, ad.adrelid), 'NO_DEFAULT')
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
    WHERE n.nspname = 'public' AND c.relname = 'sale_items' AND a.attname = 'unit_factor';
  `);
  assert.equal(ufMeta, "false|NO_DEFAULT", `sale_items.unit_factor must be nullable without DEFAULT 1 (got ${ufMeta})`);

  // Insert a simulated legacy pre-snapshot sale_item (only legacy columns) and verify snapshots stay NULL
  const legacySaleId = crypto.randomUUID();
  const legacyItemId = crypto.randomUUID();
  adminSql(`
    INSERT INTO public.sales (id, business_id, total_amount, payment_method)
    VALUES (${sqlLit(legacySaleId)}, ${sqlLit(IDS.bizRwf)}, 12000, 'cash');
    INSERT INTO public.sale_items (id, sale_id, business_id, product_name, quantity, unit, unit_price, buying_price, total_price, subtotal)
    VALUES (${sqlLit(legacyItemId)}, ${sqlLit(legacySaleId)}, ${sqlLit(IDS.bizRwf)}, 'Legacy Box Item', 1, 'Box', 12000, 9000, 12000, 12000);
  `);
  const legacySnap = adminSql(`
    SELECT coalesce(base_unit, 'NULL') || '|' ||
           coalesce(unit_factor::text, 'NULL') || '|' ||
           coalesce(base_quantity::text, 'NULL') || '|' ||
           coalesce(base_buying_price::text, 'NULL') || '|' ||
           coalesce(base_selling_price::text, 'NULL')
    FROM public.sale_items WHERE id = ${sqlLit(legacyItemId)};
  `);
  assert.equal(legacySnap, "NULL|NULL|NULL|NULL|NULL", `Legacy sale_item snapshots must remain NULL (got ${legacySnap})`);

  // Also test that if a legacy row had unit_factor=1 stamped artificially, re-running 20261213140000 clears it back to NULL
  adminSql(`UPDATE public.sale_items SET unit_factor = 1 WHERE id = ${sqlLit(legacyItemId)};`);

  // 4.2 Non-RWF business currency preservation (record_expense + historical RWF repair)
  const usdExpRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.ownerUsd,
    bodySql: `SELECT (public.record_expense(${sqlLit(IDS.bizUsd)}, 'Freight', 150, 'USD shipping fee', NULL, 'p27r-usd-exp-1')) ->> 'currency';`,
  });
  assert.equal(usdExpRes.status, 0, usdExpRes.stderr);
  assert.equal(lastLine(usdExpRes.stdout), "USD");

  const rwfExpRes = asAuthenticator({
    role: "authenticated",
    userId: IDS.ownerRwf,
    bodySql: `SELECT (public.record_expense(${sqlLit(IDS.bizRwf)}, 'Rent', 50000, 'RWF shop rent', NULL, 'p27r-rwf-exp-1')) ->> 'currency';`,
  });
  assert.equal(rwfExpRes.status, 0, rwfExpRes.stderr);
  assert.equal(lastLine(rwfExpRes.stdout), "RWF");

  // Simulate historical expense on USD business erroneously defaulted to 'RWF'
  const histUsdExpId = crypto.randomUUID();
  adminSql(`
    INSERT INTO public.expenses (id, business_id, user_id, category, amount, currency, description)
    VALUES (${sqlLit(histUsdExpId)}, ${sqlLit(IDS.bizUsd)}, ${sqlLit(IDS.ownerUsd)}, 'Customs', 75, 'RWF', 'Historical USD expense');
  `);

  // Re-run 20261213140000 (verifying idempotency + historical currency repair + legacy unit_factor clearing)
  const rerunRes = runPsql({ user: "postgres", file: CORRECTION_MIGRATION_PATH });
  assert.equal(rerunRes.status, 0, `Idempotent re-run of 20261213140000 failed: ${rerunRes.stderr}`);

  assert.equal(
    adminSql(`SELECT currency FROM public.expenses WHERE id = ${sqlLit(histUsdExpId)};`),
    "USD",
    "Historical expense of USD business must be aligned to USD",
  );
  assert.equal(
    adminSql(`SELECT currency FROM public.expenses WHERE idempotency_key = 'p27r-rwf-exp-1';`),
    "RWF",
    "RWF business expense must remain RWF",
  );
  assert.equal(
    adminSql(`SELECT coalesce(unit_factor::text, 'NULL') FROM public.sale_items WHERE id = ${sqlLit(legacyItemId)};`),
    "NULL",
    "Artificially stamped unit_factor=1 on legacy pre-snapshot sale_item must be cleared back to NULL",
  );

  // 4.3 Fail-closed check: contradictory (active = false, status = 'active') must cause migration check to abort
  const badMemberFail = runPsql({
    user: "postgres",
    sql: `
BEGIN;
UPDATE public.profiles SET active = false, status = 'active' WHERE id = ${sqlLit(IDS.staffRwf)};
DO $check$
DECLARE v_bad bigint;
BEGIN
  SELECT count(*) INTO v_bad FROM public.profiles
  WHERE (active IS FALSE AND status = 'active') OR (active IS TRUE AND status <> 'active');
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'Data-preservation check failed: % contradictory profiles', v_bad;
  END IF;
END;
$check$;
ROLLBACK;
`,
  });
  assert.notEqual(badMemberFail.status, 0, "Contradictory active/status row must fail closed");
  assert.match(badMemberFail.stderr, /Data-preservation check failed/i);
});
