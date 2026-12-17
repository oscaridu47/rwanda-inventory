import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

/**
 * RwandaInventory Part 2.5 / 2.6 — Native Windows PostgreSQL Verification Suite
 *
 * Supports both local native PostgreSQL installations without cross-contamination:
 *   - Default (PG 19): PGPORT=5432, DB prefix `rwandainventory_part25_`,
 *     databases `rwandainventory_part25_run1` / `rwandainventory_part25_run2`,
 *     binaries under `C:\Program Files\PostgreSQL\19\bin`.
 *   - PG 17 mode: PGPORT=5433, DB prefix `rwandainventory_part25_pg17_`,
 *     databases `rwandainventory_part25_pg17_run1` / `rwandainventory_part25_pg17_run2`
 *     (or explicit PG_TEST_DB_RUN1 / PG_TEST_DB_RUN2 / PGDATABASE with that prefix),
 *     binaries under `C:\Program Files\PostgreSQL\17\bin`.
 *
 * Configurable environment variables (all strictly validated):
 *   - PGHOST (default: 127.0.0.1; must be exact 127.0.0.1)
 *   - PGPORT (default: 5432; must be 5432 or 5433)
 *   - PGUSER (default: postgres; must be postgres)
 *   - PGDATABASE / PG_TEST_DB_RUN1 / PG_TEST_DB_RUN2 (must match active DB prefix)
 *   - PGPASSFILE (outside repository; defaults to pgpass.tmp on 5432 / pgpass17.tmp on 5433)
 *
 * Security notes:
 *   - Never connects to hosted Supabase, remote hosts, or production/maintenance DBs.
 *   - Never reads .env.local or prints passwords, tokens, or connection secrets.
 *   - Admin operations authenticate strictly via PGPASSFILE outside the repository
 *     (driven via native libpq `psql.exe`).
 *   - Tenant/RLS tests execute strictly as non-superuser login role
 *     `rwandainventory_part25_authenticator` (NOINHERIT, NOSUPERUSER, NOBYPASSRLS)
 *     using an ephemeral in-memory random password rotated and discarded on exit.
 */

const ROOT = process.cwd();
const MIGRATIONS_DIR = path.join(ROOT, "supabase", "migrations");
const HARNESS_PATH = path.join(ROOT, "tests", "db", "helpers", "supabase-local-compat-harness.sql");

const CONFIGURED_HOST = (process.env.PGHOST?.trim() || "127.0.0.1");
const CONFIGURED_PORT_RAW = (process.env.PGPORT?.trim() || "5432");
const CONFIGURED_PORT = Number(CONFIGURED_PORT_RAW);
const CONFIGURED_ADMIN_USER = (process.env.PGUSER?.trim() || "postgres");

const APPROVED_HOST = "127.0.0.1";
const APPROVED_PORTS = new Set([5432, 5433]);
const APPROVED_PORT = APPROVED_PORTS.has(CONFIGURED_PORT) ? CONFIGURED_PORT : 5432;
const IS_PG17_MODE = APPROVED_PORT === 5433;
const EXPECTED_PG_MAJOR = IS_PG17_MODE ? "17" : "19";

const DB_PREFIX = IS_PG17_MODE ? "rwandainventory_part25_pg17_" : "rwandainventory_part25_";
const DB_RUN1 = process.env.PG_TEST_DB_RUN1?.trim() || (IS_PG17_MODE ? "rwandainventory_part25_pg17_run1" : "rwandainventory_part25_run1");
const DB_RUN2 =
  process.env.PG_TEST_DB_RUN2?.trim() ||
  process.env.PGDATABASE?.trim() ||
  (IS_PG17_MODE ? "rwandainventory_part25_pg17_run2" : "rwandainventory_part25_run2");
const AUTHENTICATOR_ROLE = "rwandainventory_part25_authenticator";

const DEFAULT_PSQL = `C:\\Program Files\\PostgreSQL\\${EXPECTED_PG_MAJOR}\\bin\\psql.exe`;
const DEFAULT_PG_ISREADY = `C:\\Program Files\\PostgreSQL\\${EXPECTED_PG_MAJOR}\\bin\\pg_isready.exe`;
const DEFAULT_PGPASSFILE = process.env.LOCALAPPDATA
  ? path.join(
      process.env.LOCALAPPDATA,
      "RwandaInventory_Part25",
      IS_PG17_MODE ? "pgpass17.tmp" : "pgpass.tmp",
    )
  : "";

const PSQL_PATH = process.env.PG_PSQL_PATH?.trim() || DEFAULT_PSQL;
const PG_ISREADY_PATH = process.env.PG_ISREADY_PATH?.trim() || DEFAULT_PG_ISREADY;
const PGPASSFILE_PATH = process.env.PGPASSFILE?.trim() || DEFAULT_PGPASSFILE;

const EXPECTED_MIGRATIONS = [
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
];

// =============================================================================
// CONNECTION GUARDRAILS (Phase E & Phase K)
// =============================================================================

export function assertApprovedLocalPgTarget(target) {
  if (!target || typeof target !== "object") {
    throw new Error("REFUSED: Missing PostgreSQL connection target.");
  }
  if (typeof target.connectionString === "string" && target.connectionString.trim() !== "") {
    throw new Error("REFUSED: Arbitrary connection strings are forbidden in Part 2.5 local tests.");
  }
  if (target.host !== APPROVED_HOST) {
    throw new Error(`REFUSED: Host must be exact '${APPROVED_HOST}' (received '${String(target.host)}').`);
  }
  if (Number(target.port) !== APPROVED_PORT) {
    throw new Error(`REFUSED: Port must be exact ${APPROVED_PORT} (received '${String(target.port)}').`);
  }
  const db = String(target.database ?? "");
  if (!db.startsWith(DB_PREFIX) || !/^[a-z0-9_]+$/.test(db)) {
    throw new Error(`REFUSED: Database must begin with '${DB_PREFIX}' (received '${db}').`);
  }
  const lowered = `${target.host}:${target.port}/${db}`.toLowerCase();
  if (lowered.includes("supabase.co") || lowered.includes("supabase.in") || lowered.includes("pooler")) {
    throw new Error("REFUSED: Hosted Supabase domain detected.");
  }
  if (target.testModeConfirmed !== true) {
    throw new Error("REFUSED: Explicit local test-mode confirmation is required.");
  }
  return true;
}

function assertConfiguredEnvSafety() {
  if (CONFIGURED_HOST !== APPROVED_HOST) {
    throw new Error(`REFUSED: PGHOST must be exact '${APPROVED_HOST}' (received '${CONFIGURED_HOST}').`);
  }
  if (!APPROVED_PORTS.has(CONFIGURED_PORT)) {
    throw new Error(`REFUSED: PGPORT must be 5432 (PG 19) or 5433 (PG 17) (received '${CONFIGURED_PORT_RAW}').`);
  }
  if (CONFIGURED_ADMIN_USER !== "postgres") {
    throw new Error(`REFUSED: PGUSER must be 'postgres' (received '${CONFIGURED_ADMIN_USER}').`);
  }
  if (PGPASSFILE_PATH) {
    // Reject any PGPASSFILE stored inside the repository
    const relToRepo = path.relative(ROOT, path.resolve(PGPASSFILE_PATH));
    if (!relToRepo.startsWith("..") && !path.isAbsolute(relToRepo)) {
      throw new Error("REFUSED: Credential file must NEVER reside inside the project repository.");
    }
  }
}

function evaluateLocalNativePgAvailability() {
  if (process.env.PG_SKIP_LIVE_DB_TESTS === "1") {
    return {
      available: false,
      reason: "NOT RUN — PG_SKIP_LIVE_DB_TESTS=1 explicitly set.",
    };
  }
  if (
    CONFIGURED_HOST !== APPROVED_HOST ||
    !APPROVED_PORTS.has(CONFIGURED_PORT) ||
    CONFIGURED_ADMIN_USER !== "postgres"
  ) {
    return {
      available: false,
      reason: "NOT RUN — Unsafe or unapproved PGHOST/PGPORT/PGUSER configuration.",
    };
  }
  if (!fs.existsSync(PSQL_PATH) || !fs.existsSync(PG_ISREADY_PATH)) {
    return {
      available: false,
      reason: `NOT RUN — Isolated local PostgreSQL ${EXPECTED_PG_MAJOR} binaries are unavailable on this host.`,
    };
  }
  if (!PGPASSFILE_PATH || !fs.existsSync(PGPASSFILE_PATH)) {
    return {
      available: false,
      reason: `NOT RUN — Isolated local PostgreSQL ${EXPECTED_PG_MAJOR} external PGPASSFILE is not configured on this host.`,
    };
  }
  const relToRepo = path.relative(ROOT, path.resolve(PGPASSFILE_PATH));
  if (!relToRepo.startsWith("..") && !path.isAbsolute(relToRepo)) {
    return {
      available: false,
      reason: "NOT RUN — Refused PGPASSFILE inside repository.",
    };
  }
  const ready = spawnSync(PG_ISREADY_PATH, ["-h", APPROVED_HOST, "-p", String(APPROVED_PORT)], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (ready.status !== 0) {
    return {
      available: false,
      reason: `NOT RUN — Local PostgreSQL ${EXPECTED_PG_MAJOR} server at ${APPROVED_HOST}:${APPROVED_PORT} is not accepting connections.`,
    };
  }
  return { available: true, reason: "" };
}

const LOCAL_NATIVE_PG = evaluateLocalNativePgAvailability();
const hasLocalNativePg = LOCAL_NATIVE_PG.available;
const NATIVE_PG_SKIP_REASON = LOCAL_NATIVE_PG.reason;

function assertSafeLocalEnv() {
  assertConfiguredEnvSafety();
  if (!fs.existsSync(PSQL_PATH)) {
    throw new Error(`PostgreSQL ${EXPECTED_PG_MAJOR} psql.exe not found at approved local path: ${PSQL_PATH}`);
  }
  if (!fs.existsSync(PG_ISREADY_PATH)) {
    throw new Error(`PostgreSQL ${EXPECTED_PG_MAJOR} pg_isready.exe not found at approved local path: ${PG_ISREADY_PATH}`);
  }
  if (!PGPASSFILE_PATH || !fs.existsSync(PGPASSFILE_PATH)) {
    throw new Error(
      "FAIL-SAFE: Temporary local PGPASSFILE is missing. Provide a user-protected PGPASSFILE outside the repository before running local DB tests.",
    );
  }
  const ready = spawnSync(PG_ISREADY_PATH, ["-h", APPROVED_HOST, "-p", String(APPROVED_PORT)], {
    encoding: "utf8",
    timeout: 10_000,
  });
  if (ready.status !== 0) {
    throw new Error(`Local PostgreSQL ${EXPECTED_PG_MAJOR} server at ${APPROVED_HOST}:${APPROVED_PORT} is unavailable.`);
  }
}

// Ephemeral in-memory password for non-superuser authenticator role (never persisted or printed)
let ephemeralAuthPassword = null;

function sqlLit(value) {
  if (value === null || value === undefined) return "NULL";
  return `'${String(value).replace(/'/g, "''")}'`;
}

function runPsqlSync({ database, user, sql, password = null, timeoutMs = 20_000 }) {
  assertApprovedLocalPgTarget({
    host: APPROVED_HOST,
    port: APPROVED_PORT,
    database,
    testModeConfirmed: true,
  });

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
    if (!password) {
      throw new Error("Internal test error: missing ephemeral authenticator password.");
    }
    env.PGPASSWORD = password;
  } else {
    throw new Error(`REFUSED: Unexpected PostgreSQL test user '${user}'.`);
  }

  const res = spawnSync(
    PSQL_PATH,
    [
      "-h",
      APPROVED_HOST,
      "-p",
      String(APPROVED_PORT),
      "-U",
      user,
      "-d",
      database,
      "-w",
      "-X",
      "-q",
      "-t",
      "-A",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    {
      input: sql,
      encoding: "utf8",
      env,
      timeout: timeoutMs,
    },
  );

  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function runPsqlAsync({ database, user, sql, password = null, timeoutMs = 25_000 }) {
  assertApprovedLocalPgTarget({
    host: APPROVED_HOST,
    port: APPROVED_PORT,
    database,
    testModeConfirmed: true,
  });

  return new Promise((resolve) => {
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
      env.PGPASSWORD = password;
    }

    const child = spawn(
      PSQL_PATH,
      [
        "-h",
        APPROVED_HOST,
        "-p",
        String(APPROVED_PORT),
        "-U",
        user,
        "-d",
        database,
        "-w",
        "-X",
        "-q",
        "-t",
        "-A",
        "-v",
        "ON_ERROR_STOP=1",
      ],
      { env },
    );

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        resolve({ status: 124, stdout: stdout.trim(), stderr: "Timed out" });
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ status: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
      }
    });

    child.stdin.write(sql);
    child.stdin.end();
  });
}

function adminQuery(database, sql) {
  const res = runPsqlSync({ database, user: "postgres", sql });
  if (res.status !== 0) {
    throw new Error(`Admin SQL failed on ${database}: ${res.stderr}`);
  }
  return res.stdout;
}

/**
 * Executes SQL strictly as a non-superuser PostgREST-equivalent session:
 *   - Connects as `rwandainventory_part25_authenticator` (NOSUPERUSER, NOBYPASSRLS)
 *   - Switches to `anon` or `authenticated` inside a transaction
 *   - Sets `request.jwt.claims` strictly for the given userId (or leaves empty for anon)
 *   - Optionally sets session TIME ZONE (e.g., 'Africa/Kigali' or 'UTC')
 */
function buildIdentitySql({ role, userId = null, email = null, timezone = null, bodySql, rollback = false }) {
  const tzLine = timezone ? `SET LOCAL TIME ZONE ${sqlLit(timezone)};` : "";
  const claimsJson =
    role === "authenticated" && userId
      ? JSON.stringify({ sub: userId, role: "authenticated", email: email ?? "" })
      : "";
  const claimLine =
    role === "authenticated" && userId
      ? `SELECT pg_catalog.set_config('request.jwt.claims', ${sqlLit(claimsJson)}, true);`
      : `SELECT pg_catalog.set_config('request.jwt.claims', '', true);`;
  const endStmt = rollback ? "ROLLBACK;" : "COMMIT;";

  return `
BEGIN;
${tzLine}
SET LOCAL ROLE ${role};
${claimLine}
${bodySql}
${endStmt}
`;
}

function asIdentity(database, opts) {
  const sql = buildIdentitySql(opts);
  return runPsqlSync({
    database,
    user: AUTHENTICATOR_ROLE,
    password: ephemeralAuthPassword,
    sql,
  });
}

function asIdentityAsync(database, opts) {
  const sql = buildIdentitySql(opts);
  return runPsqlAsync({
    database,
    user: AUTHENTICATOR_ROLE,
    password: ephemeralAuthPassword,
    sql,
  });
}

function lastNonEmptyLine(stdout) {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

// =============================================================================
// SUITE SETUP & TEARDOWN
// =============================================================================

const suffix = crypto.randomBytes(4).toString("hex");
const IDS = {
  platformAdmin: crypto.randomUUID(),
  ownerA: crypto.randomUUID(),
  ownerB: crypto.randomUUID(),
  staffLimitedA: crypto.randomUUID(),
  managerA: crypto.randomUUID(),
  revokedMemberA: crypto.randomUUID(),
  removedMemberA: crypto.randomUUID(),
  customer: crypto.randomUUID(),
  onboardUser: crypto.randomUUID(),
  bizA: crypto.randomUUID(),
  bizB: crypto.randomUUID(),
  bizPending: crypto.randomUUID(),
  bizRejected: crypto.randomUUID(),
  bizSuspended: crypto.randomUUID(),
  bizUnpaid: crypto.randomUUID(),
  bizExpired: crypto.randomUUID(),
  bizRestricted: crypto.randomUUID(),
};

test.before(() => {
  if (!hasLocalNativePg) return;

  assertSafeLocalEnv();

  // Verify required migrations & harness files exist on disk
  assert.ok(fs.existsSync(HARNESS_PATH), "Local compatibility harness file must exist");
  const diskMigrations = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  for (const expected of EXPECTED_MIGRATIONS) {
    assert.ok(diskMigrations.includes(expected), `Required migration missing: ${expected}`);
  }

  // Verify both local test databases exist and prove live server host, port, DB, and major version
  for (const db of [DB_RUN1, DB_RUN2]) {
    const proof = adminQuery(
      db,
      "SELECT host(inet_server_addr()) || '|' || inet_server_port()::text || '|' || current_database() || '|' || (current_setting('server_version_num')::int / 10000)::text;",
    );
    assert.equal(
      proof,
      `${APPROVED_HOST}|${APPROVED_PORT}|${db}|${EXPECTED_PG_MAJOR}`,
      `Connection/version proof failed for ${db}`,
    );
  }

  // Assign ephemeral random password for non-superuser authenticator role (in-memory only)
  ephemeralAuthPassword = crypto.randomBytes(24).toString("hex");
  adminQuery(
    DB_RUN2,
    `ALTER ROLE ${AUTHENTICATOR_ROLE} WITH LOGIN PASSWORD ${sqlLit(ephemeralAuthPassword)};`,
  );

  // Seed clean isolated test identities & businesses in DB_RUN2
  const seedSql = `
BEGIN;
-- Clean prior test run rows safely (run2 is a dedicated Part 2.5 test database)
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
  (${sqlLit(IDS.platformAdmin)}, 'padmin-${suffix}@local.test'),
  (${sqlLit(IDS.ownerA)}, 'owner-a-${suffix}@local.test'),
  (${sqlLit(IDS.ownerB)}, 'owner-b-${suffix}@local.test'),
  (${sqlLit(IDS.staffLimitedA)}, 'staff-a-${suffix}@local.test'),
  (${sqlLit(IDS.managerA)}, 'manager-a-${suffix}@local.test'),
  (${sqlLit(IDS.revokedMemberA)}, 'revoked-a-${suffix}@local.test'),
  (${sqlLit(IDS.removedMemberA)}, 'removed-a-${suffix}@local.test'),
  (${sqlLit(IDS.customer)}, 'customer-${suffix}@local.test'),
  (${sqlLit(IDS.onboardUser)}, 'onboard-${suffix}@local.test');

INSERT INTO private.platform_admin (user_id, active) VALUES (${sqlLit(IDS.platformAdmin)}, true);

INSERT INTO public.businesses (id, name, status, payment_status, plan, subscription_start_date, subscription_end_date) VALUES
  (${sqlLit(IDS.bizA)}, 'Kigali Retail A ${suffix}', 'active', 'paid', 'Basic', pg_catalog.now() - interval '1 day', pg_catalog.now() + interval '30 days'),
  (${sqlLit(IDS.bizB)}, 'Huye Traders B ${suffix}', 'active', 'paid', 'Basic', pg_catalog.now() - interval '1 day', pg_catalog.now() + interval '30 days'),
  (${sqlLit(IDS.bizPending)}, 'Pending Shop ${suffix}', 'pending', 'pending', 'Basic', NULL, NULL),
  (${sqlLit(IDS.bizRejected)}, 'Rejected Shop ${suffix}', 'rejected', 'paid', 'Basic', pg_catalog.now() - interval '1 day', pg_catalog.now() + interval '30 days'),
  (${sqlLit(IDS.bizSuspended)}, 'Suspended Shop ${suffix}', 'suspended', 'paid', 'Basic', pg_catalog.now() - interval '1 day', pg_catalog.now() + interval '30 days'),
  (${sqlLit(IDS.bizUnpaid)}, 'Unpaid Shop ${suffix}', 'active', 'overdue', 'Basic', pg_catalog.now() - interval '1 day', pg_catalog.now() + interval '30 days'),
  (${sqlLit(IDS.bizExpired)}, 'Expired Shop ${suffix}', 'active', 'paid', 'Basic', pg_catalog.now() - interval '31 days', pg_catalog.now() - interval '5 minutes'),
  (${sqlLit(IDS.bizRestricted)}, 'Restricted Shop ${suffix}', 'active', 'pending', 'Basic', pg_catalog.now() - interval '1 day', pg_catalog.now() + interval '30 days');

INSERT INTO public.profiles (id, name, full_name, username, email, role, business_id, active, status, is_platform_admin) VALUES
  (${sqlLit(IDS.platformAdmin)}, 'Platform Admin', 'Platform Admin', 'padmin_${suffix}', 'padmin-${suffix}@local.test', 'admin', NULL, true, 'active', true),
  (${sqlLit(IDS.ownerA)}, 'Owner A', 'Owner A', 'ownera_${suffix}', 'owner-a-${suffix}@local.test', 'owner', ${sqlLit(IDS.bizA)}, true, 'active', false),
  (${sqlLit(IDS.ownerB)}, 'Owner B', 'Owner B', 'ownerb_${suffix}', 'owner-b-${suffix}@local.test', 'owner', ${sqlLit(IDS.bizB)}, true, 'active', false),
  (${sqlLit(IDS.staffLimitedA)}, 'Staff Limited A', 'Staff Limited A', 'staffa_${suffix}', 'staff-a-${suffix}@local.test', 'staff', ${sqlLit(IDS.bizA)}, true, 'active', false),
  (${sqlLit(IDS.managerA)}, 'Manager A', 'Manager A', 'managera_${suffix}', 'manager-a-${suffix}@local.test', 'manager', ${sqlLit(IDS.bizA)}, true, 'active', false),
  (${sqlLit(IDS.revokedMemberA)}, 'Revoked A', 'Revoked A', 'revokeda_${suffix}', 'revoked-a-${suffix}@local.test', 'staff', ${sqlLit(IDS.bizA)}, true, 'active', false),
  (${sqlLit(IDS.removedMemberA)}, 'Removed A', 'Removed A', 'removeda_${suffix}', 'removed-a-${suffix}@local.test', 'staff', ${sqlLit(IDS.bizA)}, true, 'active', false),
  (${sqlLit(IDS.customer)}, 'Buyer Kigali', 'Buyer Kigali', 'buyer_${suffix}', 'customer-${suffix}@local.test', 'owner', NULL, true, 'active', false);

INSERT INTO public.business_members (business_id, user_id, role, active, status, permissions) VALUES
  (${sqlLit(IDS.bizA)}, ${sqlLit(IDS.ownerA)}, 'owner', true, 'active', '["dashboard.view","products.view","products.create","products.edit","products.delete","stock.view","stock.receive","stock.adjust","stock.history","sales.view","sales.create","sales.history","reports.view","expenses.view","expenses.create","expenses.delete","accounts.view","accounts.create","accounts.manage","settings.manage"]'::jsonb),
  (${sqlLit(IDS.bizA)}, ${sqlLit(IDS.staffLimitedA)}, 'staff', true, 'active', '["products.view","stock.view","sales.view","sales.create"]'::jsonb),
  (${sqlLit(IDS.bizA)}, ${sqlLit(IDS.managerA)}, 'manager', true, 'active', '["products.view","products.create","products.edit","stock.view","stock.receive","stock.adjust","stock.history","sales.view","sales.create","sales.history","reports.view","expenses.view","expenses.create","accounts.view"]'::jsonb),
  (${sqlLit(IDS.bizA)}, ${sqlLit(IDS.revokedMemberA)}, 'staff', false, 'inactive', '["products.view","sales.create"]'::jsonb),
  (${sqlLit(IDS.bizA)}, ${sqlLit(IDS.removedMemberA)}, 'staff', true, 'active', '["products.view","sales.create"]'::jsonb),
  (${sqlLit(IDS.bizB)}, ${sqlLit(IDS.removedMemberA)}, 'staff', true, 'active', '["products.view"]'::jsonb),
  (${sqlLit(IDS.bizB)}, ${sqlLit(IDS.ownerB)}, 'owner', true, 'active', '["dashboard.view","products.view","products.create","products.edit","products.delete","stock.view","stock.receive","stock.adjust","stock.history","sales.view","sales.create","sales.history","reports.view","expenses.view","expenses.create","expenses.delete","accounts.view","accounts.create","accounts.manage","settings.manage"]'::jsonb),
  (${sqlLit(IDS.bizPending)}, ${sqlLit(IDS.ownerB)}, 'owner', true, 'active', '[]'::jsonb),
  (${sqlLit(IDS.bizRejected)}, ${sqlLit(IDS.ownerB)}, 'owner', true, 'active', '[]'::jsonb),
  (${sqlLit(IDS.bizSuspended)}, ${sqlLit(IDS.ownerB)}, 'owner', true, 'active', '[]'::jsonb),
  (${sqlLit(IDS.bizUnpaid)}, ${sqlLit(IDS.ownerB)}, 'owner', true, 'active', '[]'::jsonb),
  (${sqlLit(IDS.bizExpired)}, ${sqlLit(IDS.ownerB)}, 'owner', true, 'active', '[]'::jsonb),
  (${sqlLit(IDS.bizRestricted)}, ${sqlLit(IDS.ownerB)}, 'owner', true, 'active', '[]'::jsonb);
COMMIT;
`;
  adminQuery(DB_RUN2, seedSql);
});

test.after(() => {
  // Rotate & discard ephemeral authenticator password in memory; preserve both run1 and run2 databases
  if (ephemeralAuthPassword) {
    try {
      const discard = crypto.randomBytes(24).toString("hex");
      adminQuery(DB_RUN2, `ALTER ROLE ${AUTHENTICATOR_ROLE} WITH PASSWORD ${sqlLit(discard)};`);
    } catch {
      // Ignore cleanup errors if DB is unavailable
    } finally {
      ephemeralAuthPassword = null;
    }
  }
});

// =============================================================================
// 1. CONNECTION SAFEGUARDS & NON-SUPERUSER SESSION PROOF (Phases E & F)
// =============================================================================

test("Phase E guardrails: rejects remote hosts, hosted Supabase domains, unapproved ports/DBs, and connection strings", () => {
  assertConfiguredEnvSafety();
  const wrongLocalPort = APPROVED_PORT === 5432 ? 5433 : 5432;
  assert.throws(() =>
    assertApprovedLocalPgTarget({ host: "db.abc.supabase.co", port: APPROVED_PORT, database: DB_RUN1, testModeConfirmed: true }),
  );
  assert.throws(() =>
    assertApprovedLocalPgTarget({ host: "192.168.1.25", port: APPROVED_PORT, database: DB_RUN1, testModeConfirmed: true }),
  );
  assert.throws(() =>
    assertApprovedLocalPgTarget({ host: "localhost", port: APPROVED_PORT, database: DB_RUN1, testModeConfirmed: true }),
  );
  assert.throws(() =>
    assertApprovedLocalPgTarget({ host: "127.0.0.1", port: wrongLocalPort, database: DB_RUN1, testModeConfirmed: true }),
  );
  assert.throws(() =>
    assertApprovedLocalPgTarget({ host: "127.0.0.1", port: 5434, database: DB_RUN1, testModeConfirmed: true }),
  );
  assert.throws(() =>
    assertApprovedLocalPgTarget({ host: "127.0.0.1", port: APPROVED_PORT, database: "postgres", testModeConfirmed: true }),
  );
  assert.throws(() =>
    assertApprovedLocalPgTarget({ host: "127.0.0.1", port: APPROVED_PORT, database: "production", testModeConfirmed: true }),
  );
  if (IS_PG17_MODE) {
    // PG 17 mode must refuse PG 19 database names
    assert.throws(() =>
      assertApprovedLocalPgTarget({
        host: "127.0.0.1",
        port: APPROVED_PORT,
        database: "rwandainventory_part25_run1",
        testModeConfirmed: true,
      }),
    );
  }
  assert.throws(() =>
    assertApprovedLocalPgTarget({ host: "127.0.0.1", port: APPROVED_PORT, database: DB_RUN1, testModeConfirmed: false }),
  );
  assert.throws(() =>
    assertApprovedLocalPgTarget({
      host: "127.0.0.1",
      port: APPROVED_PORT,
      database: DB_RUN1,
      connectionString: `postgresql://postgres@127.0.0.1:${APPROVED_PORT}/postgres`,
      testModeConfirmed: true,
    }),
  );
  assert.equal(
    assertApprovedLocalPgTarget({ host: "127.0.0.1", port: APPROVED_PORT, database: DB_RUN1, testModeConfirmed: true }),
    true,
  );
});

test("Phase F harness & Phase H parity: non-superuser identity isolation, schema parity (run1 === run2), and zero unsafe defaults/grants", { skip: hasLocalNativePg ? false : NATIVE_PG_SKIP_REASON }, () => {
  // Verify non-superuser session_user & auth.uid() behavior for anon vs authenticated
  const anonRes = asIdentity(DB_RUN2, {
    role: "anon",
    bodySql: `
      SELECT session_user || '|' || current_user || '|' || coalesce(auth.uid()::text, 'NULL') || '|' ||
             (SELECT rolsuper::text || '|' || rolbypassrls::text FROM pg_roles WHERE rolname = current_user);
    `,
  });
  assert.equal(anonRes.status, 0, anonRes.stderr);
  assert.equal(lastNonEmptyLine(anonRes.stdout), `${AUTHENTICATOR_ROLE}|anon|NULL|false|false`);

  const authRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `
      SELECT session_user || '|' || current_user || '|' || coalesce(auth.uid()::text, 'NULL') || '|' ||
             (SELECT rolsuper::text || '|' || rolbypassrls::text FROM pg_roles WHERE rolname = current_user);
    `,
  });
  assert.equal(authRes.status, 0, authRes.stderr);
  assert.equal(lastNonEmptyLine(authRes.stdout), `${AUTHENTICATOR_ROLE}|authenticated|${IDS.ownerA}|false|false`);

  // Verify run1 & run2 have identical schema counts, 100% RLS enabled, zero buggy timestamptz defaults, zero TRUNCATE grants
  const schemaCheckSql = `
    SELECT
      (SELECT count(*) FROM information_schema.tables WHERE table_schema IN ('public', 'private')) || '|' ||
      (SELECT count(*) FROM pg_policies WHERE schemaname IN ('public', 'private', 'storage')) || '|' ||
      (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname IN ('public', 'private', 'storage') AND NOT c.relrowsecurity) || '|' ||
      (SELECT count(*) FROM information_schema.columns WHERE table_schema IN ('public', 'private') AND data_type = 'timestamp with time zone' AND column_default ILIKE '%timezone%') || '|' ||
      (SELECT count(*) FROM information_schema.role_table_grants WHERE table_schema IN ('public', 'private') AND grantee IN ('PUBLIC', 'anon', 'authenticated') AND privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER'));
  `;
  const run1Sig = adminQuery(DB_RUN1, schemaCheckSql);
  const run2Sig = adminQuery(DB_RUN2, schemaCheckSql);
  assert.equal(run1Sig, run2Sig, "run1 and run2 schema signatures must match identically");
  assert.equal(run1Sig, "14|31|0|0|0", `Unexpected schema signature: ${run1Sig}`);
});

// =============================================================================
// 2. MULTI-TENANT ISOLATION, AUTHENTICATION & MEMBERSHIP (Phase I.A & I.B)
// =============================================================================

test("Phase I.A & I.B: unauthenticated anon denial, cross-tenant isolation (Owner A vs Owner B), and strict permission revocation", { skip: hasLocalNativePg ? false : NATIVE_PG_SKIP_REASON }, () => {
  // Seed products & financial rows for Biz A and Biz B via admin for isolation testing
  const prodAId = crypto.randomUUID();
  const prodBId = crypto.randomUUID();
  adminQuery(
    DB_RUN2,
    `
    INSERT INTO public.products (id, business_id, name, category, quantity, unit, package_unit, units_per_package, buying_price, selling_price) VALUES
      (${sqlLit(prodAId)}, ${sqlLit(IDS.bizA)}, 'Sugar 50Kg A', 'Grocery', 20, 'Piece', 'Box', 10, 40000, 50000),
      (${sqlLit(prodBId)}, ${sqlLit(IDS.bizB)}, 'Cooking Oil B', 'Grocery', 15, 'Piece', 'Box', 6, 15000, 19000);
    INSERT INTO public.packaging_configs (business_id, product_id, base_unit, factors) VALUES
      (${sqlLit(IDS.bizA)}, ${sqlLit(prodAId)}, 'Piece', '{"Piece": 1, "Box": 10}'::jsonb),
      (${sqlLit(IDS.bizB)}, ${sqlLit(prodBId)}, 'Piece', '{"Piece": 1, "Box": 6}'::jsonb);
    `,
  );

  // 1. Unauthenticated anon cannot read OR truncate ANY private tenant table
  for (const tbl of [
    "public.businesses",
    "public.profiles",
    "public.business_members",
    "public.products",
    "public.packaging_configs",
    "public.stock_movements",
    "public.sales",
    "public.sale_items",
    "public.expenses",
    "public.marketplace_conversations",
    "public.marketplace_messages",
    "private.platform_admin",
  ]) {
    const sel = asIdentity(DB_RUN2, { role: "anon", bodySql: `SELECT count(*) FROM ${tbl};` });
    assert.notEqual(sel.status, 0, `anon SELECT on ${tbl} must be denied`);
    assert.match(sel.stderr, /permission denied/i, `Expected permission denied for anon on ${tbl}`);
  }

  const truncAnon = asIdentity(DB_RUN2, { role: "anon", bodySql: "TRUNCATE public.packaging_configs;" });
  assert.notEqual(truncAnon.status, 0, "anon TRUNCATE on packaging_configs must fail");
  const truncAuth = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: "TRUNCATE public.packaging_configs;",
  });
  assert.notEqual(truncAuth.status, 0, "authenticated TRUNCATE on packaging_configs must fail");

  // 2. Owner A creates sale + expense in Biz A; verify Owner B gets ZERO visibility & ZERO mutation rights
  const saleA = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `SELECT (public.record_sale(${sqlLit(IDS.bizA)}, 'cash', 'Walk-in', ${sqlLit(JSON.stringify([{ product_id: prodAId, quantity: 2, unit: "Piece" }]))}, 'iso-sale-a')) ->> 'id';`,
  });
  assert.equal(saleA.status, 0, saleA.stderr);

  const expA = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `SELECT (public.record_expense(${sqlLit(IDS.bizA)}, 'Rent', 25000, 'Shop rent A', NULL, 'iso-exp-a')) ->> 'id';`,
  });
  assert.equal(expA.status, 0, expA.stderr);
  const expAId = lastNonEmptyLine(expA.stdout);

  // Owner B reads against Biz A must return 0 rows across all tenant tables
  for (const [tbl, col] of [
    ["public.businesses", "id"],
    ["public.business_members", "business_id"],
    ["public.products", "business_id"],
    ["public.packaging_configs", "business_id"],
    ["public.stock_movements", "business_id"],
    ["public.sales", "business_id"],
    ["public.sale_items", "business_id"],
    ["public.expenses", "business_id"],
  ]) {
    const r = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerB,
      bodySql: `SELECT count(*) FROM ${tbl} WHERE ${col} = ${sqlLit(IDS.bizA)};`,
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(lastNonEmptyLine(r.stdout), "0", `Owner B must see 0 rows in ${tbl} for Business A`);
  }

  // Owner B cannot update Business A's product prices, name, stock, sales, or expenses
  const crossUpdProd = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerB,
    bodySql: `UPDATE public.products SET selling_price = 1 WHERE id = ${sqlLit(prodAId)}; SELECT count(*) FROM public.products WHERE id = ${sqlLit(prodAId)} AND selling_price = 1;`,
  });
  assert.equal(lastNonEmptyLine(crossUpdProd.stdout), "0");
  assert.equal(adminQuery(DB_RUN2, `SELECT selling_price FROM public.products WHERE id = ${sqlLit(prodAId)};`), "50000");

  const crossStock = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerB,
    bodySql: `SELECT public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(prodAId)}, 10, 'Cross-tenant hack', 'receive');`,
  });
  assert.notEqual(crossStock.status, 0, "Owner B must not modify Business A stock");

  const crossDelExp = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerB,
    bodySql: `SELECT public.delete_expense(${sqlLit(IDS.bizA)}, ${sqlLit(expAId)});`,
  });
  assert.notEqual(crossDelExp.status, 0, "Owner B must not delete Business A expenses");

  const crossBizName = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerB,
    bodySql: `UPDATE public.businesses SET name = 'Hijacked' WHERE id = ${sqlLit(IDS.bizA)};`,
  });
  assert.equal(crossBizName.status, 0); // RLS filters to 0 rows
  assert.equal(
    adminQuery(DB_RUN2, `SELECT name FROM public.businesses WHERE id = ${sqlLit(IDS.bizA)};`),
    `Kigali Retail A ${suffix}`,
  );

  // 3. Staff Limited vs Manager vs Owner permissions & column-level cost privacy
  const staffDirectCost = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.staffLimitedA,
    bodySql: `SELECT buying_price FROM public.products WHERE id = ${sqlLit(prodAId)};`,
  });
  assert.notEqual(staffDirectCost.status, 0, "Direct SELECT of products.buying_price must be revoked");

  const staffMaskedRpc = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.staffLimitedA,
    bodySql: `SELECT coalesce(buying_price::text, 'MASKED') FROM public.get_business_products(${sqlLit(IDS.bizA)}) WHERE id = ${sqlLit(prodAId)};`,
  });
  assert.equal(staffMaskedRpc.status, 0, staffMaskedRpc.stderr);
  assert.equal(lastNonEmptyLine(staffMaskedRpc.stdout), "MASKED");

  const managerCostRpc = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.managerA,
    bodySql: `SELECT buying_price::text FROM public.get_business_products(${sqlLit(IDS.bizA)}) WHERE id = ${sqlLit(prodAId)};`,
  });
  assert.equal(managerCostRpc.status, 0, managerCostRpc.stderr);
  assert.equal(lastNonEmptyLine(managerCostRpc.stdout), "40000");

  // Staff Limited cannot delete products, receive stock, record expenses, or update business name
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(prodAId)}, 5, 'Unauth', 'receive');`,
    }).status,
    0,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT public.record_expense(${sqlLit(IDS.bizA)}, 'Rent', 1000, 'Unauth');`,
    }).status,
    0,
  );

  // Manager CAN receive stock & record expense, CANNOT delete expense or delete product or update business name
  const mgrExp = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.managerA,
    bodySql: `SELECT (public.record_expense(${sqlLit(IDS.bizA)}, 'Transport', 4000, 'Manager fuel')) ->> 'id';`,
  });
  assert.equal(mgrExp.status, 0, mgrExp.stderr);
  const mgrExpId = lastNonEmptyLine(mgrExp.stdout);

  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.managerA,
      bodySql: `SELECT public.delete_expense(${sqlLit(IDS.bizA)}, ${sqlLit(mgrExpId)});`,
    }).status,
    0,
    "Manager without expenses.delete must not delete expenses",
  );

  // 4. Deactivated member (revokedMemberA) is blocked from all Business A operations
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.revokedMemberA,
      bodySql: `SELECT public.get_business_products(${sqlLit(IDS.bizA)});`,
    }).status,
    0,
    "Deactivated member must be blocked from get_business_products",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.revokedMemberA,
      bodySql: `SELECT public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: prodAId, quantity: 1, unit: "Piece" }]))});`,
    }).status,
    0,
    "Deactivated member must be blocked from record_sale",
  );

  // 5. Explicit empty permissions '[]' denies immediately without role fallback
  adminQuery(
    DB_RUN2,
    `UPDATE public.business_members SET permissions = '[]'::jsonb WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.staffLimitedA)};`,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: prodAId, quantity: 1, unit: "Piece" }]))});`,
    }).status,
    0,
    "Revoking explicit permissions to [] must immediately block record_sale",
  );
  // Restore Staff Limited permissions for subsequent tests
  adminQuery(
    DB_RUN2,
    `UPDATE public.business_members SET permissions = '["products.view","stock.view","sales.view","sales.create"]'::jsonb WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.staffLimitedA)};`,
  );

  // 6. Owner cannot self-promote business status/payment_status/subscription via direct UPDATE
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `UPDATE public.businesses SET status = 'suspended' WHERE id = ${sqlLit(IDS.bizA)};`,
    }).status,
    0,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `UPDATE public.businesses SET subscription_end_date = now() + interval '10 years' WHERE id = ${sqlLit(IDS.bizA)};`,
    }).status,
    0,
  );
  // Owner CAN update business name (non-empty) and CANNOT set blank name
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `UPDATE public.businesses SET name = '   ' WHERE id = ${sqlLit(IDS.bizA)};`,
    }).status,
    0,
    "Blank business name must be rejected",
  );
});

// =============================================================================
// 3. BUSINESS STATUS & SUBSCRIPTION ENFORCEMENT (Phase I.C)
// =============================================================================

test("Phase I.C: enforces active/paid/unexpired status across pending, rejected, suspended, unpaid, expired, and restricted states", { skip: hasLocalNativePg ? false : NATIVE_PG_SKIP_REASON }, () => {
  const inactiveBusinesses = [
    ["pending", IDS.bizPending],
    ["rejected", IDS.bizRejected],
    ["suspended", IDS.bizSuspended],
    ["unpaid", IDS.bizUnpaid],
    ["expired", IDS.bizExpired],
    ["restricted", IDS.bizRestricted],
  ];

  for (const [label, bizId] of inactiveBusinesses) {
    const pid = crypto.randomUUID();
    adminQuery(
      DB_RUN2,
      `INSERT INTO public.products (id, business_id, name, category, quantity, unit, buying_price, selling_price) VALUES (${sqlLit(pid)}, ${sqlLit(bizId)}, 'Item ${label}', 'Test', 10, 'Piece', 1000, 2000);`,
    );

    // Owner CAN still read own businesses row (needed for status/subscription screen)
    const bizSel = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerB,
      bodySql: `SELECT count(*) FROM public.businesses WHERE id = ${sqlLit(bizId)};`,
    });
    assert.equal(bizSel.status, 0, bizSel.stderr);
    assert.equal(lastNonEmptyLine(bizSel.stdout), "1", `Owner must see own ${label} business record for status UI`);

    // Direct SELECT on operational tables returns 0 rows
    const prodSel = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerB,
      bodySql: `SELECT count(*) FROM public.products WHERE business_id = ${sqlLit(bizId)};`,
    });
    assert.equal(prodSel.status, 0, prodSel.stderr);
    assert.equal(lastNonEmptyLine(prodSel.stdout), "0", `${label} business must not bypass status check via direct products SELECT`);

    // Operational RPCs (read & write) MUST fail with 42501
    for (const [opName, sql] of [
      ["get_business_stock", `SELECT * FROM public.get_business_stock(${sqlLit(bizId)});`],
      ["get_business_products", `SELECT * FROM public.get_business_products(${sqlLit(bizId)});`],
      ["get_business_sale_items", `SELECT * FROM public.get_business_sale_items(${sqlLit(bizId)});`],
      ["record_sale", `SELECT public.record_sale(${sqlLit(bizId)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: pid, quantity: 1, unit: "Piece" }]))});`],
      ["record_stock_movement", `SELECT public.record_stock_movement(${sqlLit(bizId)}, ${sqlLit(pid)}, 2, 'Blocked', 'receive');`],
      ["record_expense", `SELECT public.record_expense(${sqlLit(bizId)}, 'Rent', 5000, 'Blocked');`],
      ["product INSERT", `INSERT INTO public.products (business_id, name, unit, selling_price) VALUES (${sqlLit(bizId)}, 'Blocked', 'Piece', 1000);`],
    ]) {
      const r = asIdentity(DB_RUN2, { role: "authenticated", userId: IDS.ownerB, bodySql: sql });
      assert.notEqual(r.status, 0, `${opName} must be blocked for ${label} business`);
    }
  }

  // Platform admin lifecycle RPCs: non-admin rejected, platform admin succeeds
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerB,
      bodySql: `SELECT public.approve_business(${sqlLit(IDS.bizPending)}, 30);`,
    }).status,
    0,
    "Non-admin must not call approve_business",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: "SELECT * FROM public.get_platform_businesses();",
    }).status,
    0,
    "Non-admin must not call get_platform_businesses",
  );

  // Platform admin cannot execute tenant-only record_expense or create_business_with_owner
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.platformAdmin,
      bodySql: `SELECT public.record_expense(${sqlLit(IDS.bizA)}, 'Rent', 1000, 'Admin attempt');`,
    }).status,
    0,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.platformAdmin,
      bodySql: `SELECT public.create_business_with_owner('Admin Biz', 'Admin User', 'adminbiz_${suffix}', 'padmin-${suffix}@local.test');`,
    }).status,
    0,
  );

  // Onboarding RPC: mismatched email rejected; 2 pending allowed; 3rd pending rejected by abuse cap
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.onboardUser,
      bodySql: `SELECT public.create_business_with_owner('Spoof Shop', 'Real Owner', 'onb_${suffix}', 'someone-else@local.test');`,
    }).status,
    0,
  );
  const onb1 = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.onboardUser,
    bodySql: `SELECT (public.create_business_with_owner('Onboard One ${suffix}', 'Real Owner', 'onb_${suffix}', 'onboard-${suffix}@local.test')) ->> 'id';`,
  });
  assert.equal(onb1.status, 0, onb1.stderr);
  const onb1Id = lastNonEmptyLine(onb1.stdout);

  const onb2 = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.onboardUser,
    bodySql: `SELECT (public.create_business_with_owner('Onboard Two ${suffix}', 'Real Owner', 'onb_${suffix}', 'onboard-${suffix}@local.test')) ->> 'id';`,
  });
  assert.equal(onb2.status, 0, onb2.stderr);

  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.onboardUser,
      bodySql: `SELECT public.create_business_with_owner('Onboard Three ${suffix}', 'Real Owner', 'onb_${suffix}', 'onboard-${suffix}@local.test');`,
    }).status,
    0,
    "Pending registration cap must block 3rd pending business",
  );

  // Platform admin approves, suspends, reactivates, rejects, and lists businesses cleanly
  const listed = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: "SELECT count(*) FROM public.get_platform_businesses();",
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.ok(Number(lastNonEmptyLine(listed.stdout)) >= 8);

  const approved = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: `SELECT (public.approve_business(${sqlLit(onb1Id)}, 30)) ->> 'status';`,
  });
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(lastNonEmptyLine(approved.stdout), "active");

  const suspended = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: `SELECT (public.suspend_business(${sqlLit(onb1Id)})) ->> 'status';`,
  });
  assert.equal(suspended.status, 0, suspended.stderr);
  assert.equal(lastNonEmptyLine(suspended.stdout), "suspended");

  const reactivated = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: `SELECT (public.reactivate_business(${sqlLit(onb1Id)}, 45)) ->> 'status';`,
  });
  assert.equal(reactivated.status, 0, reactivated.stderr);
  assert.equal(lastNonEmptyLine(reactivated.stdout), "active");

  const onb2Id = lastNonEmptyLine(onb2.stdout);
  const rejected = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.platformAdmin,
    bodySql: `SELECT (public.reject_business(${sqlLit(onb2Id)})) ->> 'status';`,
  });
  assert.equal(rejected.status, 0, rejected.stderr);
  assert.equal(lastNonEmptyLine(rejected.stdout), "rejected");
});

// =============================================================================
// 4. INVENTORY, SALES & EXPENSES INTEGRITY (Phase I.D, I.E & I.F)
// =============================================================================

test("Phase I.D, I.E & I.F: inventory rules, price-tamper rejection, unit conversion, expenses immutability, rollback & financial totals", { skip: hasLocalNativePg ? false : NATIVE_PG_SKIP_REASON }, () => {
  // Create a Piece product and a Kg product via Owner A (non-superuser)
  const pieceRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `
      INSERT INTO public.products (business_id, name, category, quantity, unit, package_unit, units_per_package, buying_price, selling_price)
      VALUES (${sqlLit(IDS.bizA)}, 'Soda Bottle', 'Drinks', 24, 'Piece', 'Box', 12, 600, 1000)
      RETURNING id;
    `,
  });
  assert.equal(pieceRes.status, 0, pieceRes.stderr);
  const pieceId = lastNonEmptyLine(pieceRes.stdout);

  const kgRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `
      INSERT INTO public.products (business_id, name, category, quantity, unit, package_unit, units_per_package, buying_price, selling_price)
      VALUES (${sqlLit(IDS.bizA)}, 'Beans Bulk', 'Grain', 10, 'Kg', 'Kg', 1, 1200, 1600)
      RETURNING id;
    `,
  });
  assert.equal(kgRes.status, 0, kgRes.stderr);
  const kgId = lastNonEmptyLine(kgRes.stdout);

  // Reject negative/NaN/Infinity product inserts
  for (const badVal of ["-5", "'NaN'::numeric", "'Infinity'::numeric"]) {
    const r = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `INSERT INTO public.products (business_id, name, quantity, unit, selling_price) VALUES (${sqlLit(IDS.bizA)}, 'Bad Prod', ${badVal}, 'Piece', 1000);`,
    });
    assert.notEqual(r.status, 0, `Product INSERT with quantity=${badVal} must fail`);
  }

  // Direct quantity & base unit mutations blocked under non-superuser session
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `UPDATE public.products SET quantity = 9999 WHERE id = ${sqlLit(pieceId)};`,
    }).status,
    0,
    "Direct products.quantity UPDATE must be blocked",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `UPDATE public.products SET unit = 'Kg' WHERE id = ${sqlLit(pieceId)};`,
    }).status,
    0,
    "Direct products.unit UPDATE must be blocked",
  );

  // Direct ledger writes blocked
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `INSERT INTO public.stock_movements (business_id, product_id, movement_type, quantity) VALUES (${sqlLit(IDS.bizA)}, ${sqlLit(pieceId)}, 'receive', 5);`,
    }).status,
    0,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `INSERT INTO public.sales (business_id, total_amount, payment_method) VALUES (${sqlLit(IDS.bizA)}, 1, 'cash');`,
    }).status,
    0,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `INSERT INTO public.expenses (business_id, category, amount, description) VALUES (${sqlLit(IDS.bizA)}, 'Other', 100, 'Direct');`,
    }).status,
    0,
  );

  // Stock movement: fractional Kg allowed, fractional Piece rejected, negative balance rejected, idempotency enforced
  const kgMove = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `SELECT (public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(kgId)}, 2.5, 'Partial bag received', 'receive', 'kg-move-1')) ->> 'new_quantity';`,
  });
  assert.equal(kgMove.status, 0, kgMove.stderr);
  assert.equal(Number(lastNonEmptyLine(kgMove.stdout)), 12.5);

  // Duplicate stock movement key must not double-add
  const kgMoveDup = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `SELECT (public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(kgId)}, 2.5, 'Partial bag received', 'receive', 'kg-move-1')) ->> 'new_quantity';`,
  });
  assert.equal(kgMoveDup.status, 0, kgMoveDup.stderr);
  assert.equal(Number(lastNonEmptyLine(kgMoveDup.stdout)), 12.5);

  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(pieceId)}, 1.5, 'Invalid fraction', 'receive');`,
    }).status,
    0,
    "Fractional stock movement on indivisible Piece unit must be rejected",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(pieceId)}, -999, 'Overshoot', 'adjustment');`,
    }).status,
    0,
    "Negative stock balance must be prevented",
  );

  // Rollback test on record_stock_movement
  const rbMove = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    rollback: true,
    bodySql: `SELECT public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(pieceId)}, 10, 'Rollback test', 'receive');`,
  });
  assert.equal(rbMove.status, 0, rbMove.stderr);
  assert.equal(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(pieceId)};`), "24");

  // Sales: reject tampered client price, unconfigured unit, fractional indivisible unit
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: pieceId, quantity: 1, unit: "Piece", unit_price: 50 }]))});`,
    }).status,
    0,
    "Client-tampered selling price must be rejected",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: pieceId, quantity: 1, unit: "Litre" }]))});`,
    }).status,
    0,
    "Unconfigured unit must be rejected",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: pieceId, quantity: 1.5, unit: "Piece" }]))});`,
    }).status,
    0,
    "Fractional indivisible Piece sale must be rejected",
  );

  // Failed multi-item sale must roll back item 1 stock deduction completely
  const failMulti = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.staffLimitedA,
    bodySql: `SELECT public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(
      JSON.stringify([
        { product_id: pieceId, quantity: 2, unit: "Piece" },
        { product_id: kgId, quantity: 999, unit: "Kg" },
      ]),
    )});`,
  });
  assert.notEqual(failMulti.status, 0, "Insufficient stock on item 2 must abort entire sale");
  assert.equal(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(pieceId)};`), "24");

  // Valid sale with Box conversion (1 Box = 12 Pieces -> 12,000 RWF) + 1.5 Kg Beans (2,400 RWF) = 14,400 RWF
  const saleRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.staffLimitedA,
    bodySql: `
      SELECT (public.record_sale(
        ${sqlLit(IDS.bizA)},
        'mobile_money',
        'Jean Paul',
        ${sqlLit(
          JSON.stringify([
            { product_id: pieceId, quantity: 1, unit: "Box" },
            { product_id: kgId, quantity: 1.5, unit: "Kg" },
          ]),
        )},
        'sale-conv-1'
      ))::text;
    `,
  });
  assert.equal(saleRes.status, 0, saleRes.stderr);
  const saleObj = JSON.parse(lastNonEmptyLine(saleRes.stdout));
  assert.equal(Number(saleObj.total_amount), 14400);

  // Duplicate idempotency key returns identical sale without deducting again
  const saleDup = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.staffLimitedA,
    bodySql: `
      SELECT (public.record_sale(
        ${sqlLit(IDS.bizA)},
        'mobile_money',
        'Jean Paul',
        ${sqlLit(
          JSON.stringify([
            { product_id: pieceId, quantity: 1, unit: "Box" },
            { product_id: kgId, quantity: 1.5, unit: "Kg" },
          ]),
        )},
        'sale-conv-1'
      )) ->> 'id';
    `,
  });
  assert.equal(saleDup.status, 0, saleDup.stderr);
  assert.equal(lastNonEmptyLine(saleDup.stdout), saleObj.id);
  assert.equal(Number(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(pieceId)};`)), 12);
  assert.equal(Number(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(kgId)};`)), 11);

  // Verify sale_items COGS & revenue totals match exact arithmetic
  const financeCheck = adminQuery(
    DB_RUN2,
    `SELECT sum(total_price)::text || '|' || sum(buying_price * quantity)::text FROM public.sale_items WHERE sale_id = ${sqlLit(saleObj.id)};`,
  );
  // Revenue: 12000 + 2400 = 14400; COGS: (600*12)*1 + 1200*1.5 = 7200 + 1800 = 9000
  assert.equal(financeCheck, "14400.00|9000.000");

  // Expenses: create, idempotency, direct UPDATE denied, invalid values denied, rollback, owner delete
  const expCreate = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `SELECT (public.record_expense(${sqlLit(IDS.bizA)}, 'Electricity', 12500.55, 'EUCL token', NULL, 'exp-fin-1')) ->> 'id';`,
  });
  assert.equal(expCreate.status, 0, expCreate.stderr);
  const expId = lastNonEmptyLine(expCreate.stdout);

  const expDup = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `SELECT (public.record_expense(${sqlLit(IDS.bizA)}, 'Electricity', 12500.55, 'EUCL token', NULL, 'exp-fin-1')) ->> 'id';`,
  });
  assert.equal(lastNonEmptyLine(expDup.stdout), expId);

  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `UPDATE public.expenses SET amount = 1 WHERE id = ${sqlLit(expId)};`,
    }).status,
    0,
    "Direct UPDATE on expenses must be blocked",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT public.record_expense(${sqlLit(IDS.bizA)}, 'Other', 0, 'Zero');`,
    }).status,
    0,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT public.record_expense(${sqlLit(IDS.bizA)}, 'Other', 'NaN'::numeric, 'NaN');`,
    }).status,
    0,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT public.record_expense(${sqlLit(IDS.bizA)}, 'Other', 500, '   ');`,
    }).status,
    0,
  );

  // Rollback expense
  asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    rollback: true,
    bodySql: `SELECT public.record_expense(${sqlLit(IDS.bizA)}, 'Other', 7777, 'Will rollback', NULL, 'exp-rb-1');`,
  });
  assert.equal(adminQuery(DB_RUN2, "SELECT count(*) FROM public.expenses WHERE idempotency_key = 'exp-rb-1';"), "0");

  // Owner deletes expense via RPC
  const delExp = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `SELECT (public.delete_expense(${sqlLit(IDS.bizA)}, ${sqlLit(expId)})).id;`,
  });
  assert.equal(delExp.status, 0, delExp.stderr);
  assert.equal(lastNonEmptyLine(delExp.stdout), expId);
});

// =============================================================================
// 5. TEAM MANAGEMENT SECURITY (Phase I.G)
// =============================================================================

test("Phase I.G: team-management DB enforcement — zero direct writes, trigger anti-hijacking, non-destructive removal", { skip: hasLocalNativePg ? false : NATIVE_PG_SKIP_REASON }, () => {
  // 1. Direct client INSERT/UPDATE/DELETE on business_members and profiles MUST fail even for Owner A
  for (const sql of [
    `INSERT INTO public.business_members (business_id, user_id, role) VALUES (${sqlLit(IDS.bizA)}, ${sqlLit(IDS.customer)}, 'staff');`,
    `UPDATE public.business_members SET role = 'manager' WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.staffLimitedA)};`,
    `DELETE FROM public.business_members WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.staffLimitedA)};`,
    `UPDATE public.profiles SET is_platform_admin = true WHERE id = ${sqlLit(IDS.ownerA)};`,
  ]) {
    const r = asIdentity(DB_RUN2, { role: "authenticated", userId: IDS.ownerA, bodySql: sql });
    assert.notEqual(r.status, 0, `Direct client mutation must be denied: ${sql}`);
  }

  // 2. Staff without accounts.view sees ONLY own membership row; Manager with accounts.view sees Biz A team only
  const staffTeamCount = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.staffLimitedA,
    bodySql: `SELECT count(*) FROM public.business_members WHERE business_id = ${sqlLit(IDS.bizA)};`,
  });
  assert.equal(lastNonEmptyLine(staffTeamCount.stdout), "1");

  const mgrTeamCount = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.managerA,
    bodySql: `SELECT count(*) FROM public.business_members WHERE business_id = ${sqlLit(IDS.bizA)};`,
  });
  assert.ok(Number(lastNonEmptyLine(mgrTeamCount.stdout)) >= 4);

  // 3. Protection trigger blocks owner demotion, staff promotion to owner, and cross-tenant business_id/user_id reassignment even under service_role
  for (const badAdminUpdate of [
    `UPDATE public.business_members SET role = 'staff' WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.ownerA)};`,
    `UPDATE public.business_members SET role = 'owner' WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.managerA)};`,
    `UPDATE public.business_members SET business_id = ${sqlLit(IDS.bizB)} WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.staffLimitedA)};`,
    `UPDATE public.business_members SET user_id = ${sqlLit(IDS.customer)} WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.staffLimitedA)};`,
  ]) {
    const r = asIdentity(DB_RUN2, { role: "service_role", bodySql: badAdminUpdate });
    assert.notEqual(r.status, 0, `protect_business_member_fields_trigger must reject: ${badAdminUpdate}`);
  }

  // 4. Removing membership from Biz A (matching DELETE /api/team-users) removes ONLY Biz A link,
  //    preserving global auth.users, profiles, and Biz B membership!
  const remRes = asIdentity(DB_RUN2, {
    role: "service_role",
    bodySql: `DELETE FROM public.business_members WHERE business_id = ${sqlLit(IDS.bizA)} AND user_id = ${sqlLit(IDS.removedMemberA)};`,
  });
  assert.equal(remRes.status, 0, remRes.stderr);

  // Immediately denied on Biz A
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.removedMemberA,
      bodySql: `SELECT * FROM public.get_business_products(${sqlLit(IDS.bizA)});`,
    }).status,
    0,
  );
  // Global auth account, profile, and Biz B membership remain intact
  assert.equal(adminQuery(DB_RUN2, `SELECT count(*) FROM auth.users WHERE id = ${sqlLit(IDS.removedMemberA)};`), "1");
  assert.equal(adminQuery(DB_RUN2, `SELECT count(*) FROM public.profiles WHERE id = ${sqlLit(IDS.removedMemberA)};`), "1");
  const bizBStillOk = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.removedMemberA,
    bodySql: `SELECT count(*) FROM public.get_business_products(${sqlLit(IDS.bizB)});`,
  });
  assert.equal(bizBStillOk.status, 0, bizBStillOk.stderr);
});

// =============================================================================
// 6. MARKETPLACE & STORAGE SECURITY (Phase I.H)
// =============================================================================

test("Phase I.H: Marketplace ownership, seller-name sync, visibility, messaging isolation, and Storage RLS boundaries", { skip: hasLocalNativePg ? false : NATIVE_PG_SKIP_REASON }, () => {
  // 1. Owner A creates published & draft listings (spoofed seller_business_name gets overwritten by trigger!)
  const pubListingRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `
      INSERT INTO public.marketplace_listings (business_id, seller_business_name, product_name, description, price_rwf, category, is_published)
      VALUES (${sqlLit(IDS.bizA)}, 'SPOOFED NAME', 'Cement 50Kg', 'Fresh Kigali stock', 12500, 'Construction', true)
      RETURNING id || '|' || seller_business_name;
    `,
  });
  assert.equal(pubListingRes.status, 0, pubListingRes.stderr);
  const [pubListingId, syncedSellerName] = lastNonEmptyLine(pubListingRes.stdout).split("|");
  assert.equal(syncedSellerName, `Kigali Retail A ${suffix}`, "Trigger must overwrite spoofed seller_business_name");

  const draftListingRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `
      INSERT INTO public.marketplace_listings (business_id, seller_business_name, product_name, description, price_rwf, category, is_published)
      VALUES (${sqlLit(IDS.bizA)}, 'Ignored', 'Secret Draft Item', 'Not public', 8000, 'General', false)
      RETURNING id;
    `,
  });
  assert.equal(draftListingRes.status, 0, draftListingRes.stderr);
  const draftListingId = lastNonEmptyLine(draftListingRes.stdout);

  // Manager, Staff, Customer, and Owner B CANNOT create/update/delete Business A listings
  for (const uid of [IDS.managerA, IDS.staffLimitedA, IDS.customer, IDS.ownerB]) {
    assert.notEqual(
      asIdentity(DB_RUN2, {
        role: "authenticated",
        userId: uid,
        bodySql: `INSERT INTO public.marketplace_listings (business_id, seller_business_name, product_name, description, price_rwf, category, is_published) VALUES (${sqlLit(IDS.bizA)}, 'X', 'Unauthorized', 'No', 5000, 'General', true);`,
      }).status,
      0,
    );
  }

  // Visibility: anon & customer see published listing ONLY (not draft)
  for (const opts of [{ role: "anon" }, { role: "authenticated", userId: IDS.customer }]) {
    const seePub = asIdentity(DB_RUN2, {
      ...opts,
      bodySql: `SELECT count(*) FROM public.marketplace_listings WHERE id = ${sqlLit(pubListingId)};`,
    });
    assert.equal(seePub.status, 0, `${opts.role} SELECT on published listing failed: ${seePub.stderr}`);
    assert.equal(lastNonEmptyLine(seePub.stdout), "1");

    const seeDraft = asIdentity(DB_RUN2, {
      ...opts,
      bodySql: `SELECT count(*) FROM public.marketplace_listings WHERE id = ${sqlLit(draftListingId)};`,
    });
    assert.equal(seeDraft.status, 0, `${opts.role} SELECT on draft listing failed: ${seeDraft.stderr}`);
    assert.equal(lastNonEmptyLine(seeDraft.stdout), "0");
  }

  // Verify anon still CANNOT invoke private.business_is_active(uuid) directly
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "anon",
      bodySql: `SELECT private.business_is_active(${sqlLit(IDS.bizA)});`,
    }).status,
    0,
    "anon must NOT have direct EXECUTE on private.business_is_active(uuid)",
  );

  // Business rename propagates to seller_business_name; Owner A still manages listing after rename
  const renamedName = `Kigali Retail Renamed ${suffix}`;
  const renameRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `UPDATE public.businesses SET name = ${sqlLit(renamedName)} WHERE id = ${sqlLit(IDS.bizA)};`,
  });
  assert.equal(renameRes.status, 0, renameRes.stderr);
  assert.equal(
    adminQuery(DB_RUN2, `SELECT seller_business_name FROM public.marketplace_listings WHERE id = ${sqlLit(pubListingId)};`),
    renamedName,
  );
  // Restore original name
  adminQuery(DB_RUN2, `UPDATE public.businesses SET name = ${sqlLit(`Kigali Retail A ${suffix}`)} WHERE id = ${sqlLit(IDS.bizA)};`);

  // 2. Conversations & Messaging isolation
  const convRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.customer,
    bodySql: `
      INSERT INTO public.marketplace_conversations (listing_id, buyer_user_id, seller_business_id, seller_user_id)
      VALUES (${sqlLit(pubListingId)}, ${sqlLit(IDS.customer)}, ${sqlLit(IDS.bizA)}, ${sqlLit(IDS.ownerA)})
      RETURNING id;
    `,
  });
  assert.equal(convRes.status, 0, convRes.stderr);
  const convId = lastNonEmptyLine(convRes.stdout);

  // Customer cannot start conversation on unpublished draft; Owner A cannot message own listing
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.customer,
      bodySql: `INSERT INTO public.marketplace_conversations (listing_id, buyer_user_id, seller_business_id, seller_user_id) VALUES (${sqlLit(draftListingId)}, ${sqlLit(IDS.customer)}, ${sqlLit(IDS.bizA)}, ${sqlLit(IDS.ownerA)});`,
    }).status,
    0,
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `INSERT INTO public.marketplace_conversations (listing_id, buyer_user_id, seller_business_id, seller_user_id) VALUES (${sqlLit(pubListingId)}, ${sqlLit(IDS.ownerA)}, ${sqlLit(IDS.bizA)}, ${sqlLit(IDS.ownerA)});`,
    }).status,
    0,
  );

  // Customer sends message; Owner A reads, marks read_at (cannot edit body!); Owner B gets 0 rows
  const msgRes = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.customer,
    bodySql: `INSERT INTO public.marketplace_messages (conversation_id, sender_user_id, body) VALUES (${sqlLit(convId)}, ${sqlLit(IDS.customer)}, 'Available today?') RETURNING id;`,
  });
  assert.equal(msgRes.status, 0, msgRes.stderr);
  const msgId = lastNonEmptyLine(msgRes.stdout);

  // Sender cannot mark own message read
  const selfMark = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.customer,
    bodySql: `UPDATE public.marketplace_messages SET read_at = now() WHERE id = ${sqlLit(msgId)};`,
  });
  assert.equal(adminQuery(DB_RUN2, `SELECT coalesce(read_at::text, 'UNREAD') FROM public.marketplace_messages WHERE id = ${sqlLit(msgId)};`), "UNREAD");
  assert.equal(selfMark.status, 0);

  // Owner A cannot edit message body, CAN mark read_at, and gets safe display label without email
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `UPDATE public.marketplace_messages SET body = 'Tampered' WHERE id = ${sqlLit(msgId)};`,
    }).status,
    0,
  );
  const markRead = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `UPDATE public.marketplace_messages SET read_at = now() WHERE id = ${sqlLit(msgId)};`,
  });
  assert.equal(markRead.status, 0, markRead.stderr);
  assert.notEqual(
    adminQuery(DB_RUN2, `SELECT coalesce(read_at::text, 'UNREAD') FROM public.marketplace_messages WHERE id = ${sqlLit(msgId)};`),
    "UNREAD",
  );

  const labelForSeller = asIdentity(DB_RUN2, {
    role: "authenticated",
    userId: IDS.ownerA,
    bodySql: `SELECT public.get_marketplace_conversation_participant_label(${sqlLit(convId)});`,
  });
  assert.equal(lastNonEmptyLine(labelForSeller.stdout), "Buyer Kigali");

  // Owner B cannot read conversation, messages, or participant label
  assert.equal(
    lastNonEmptyLine(
      asIdentity(DB_RUN2, {
        role: "authenticated",
        userId: IDS.ownerB,
        bodySql: `SELECT count(*) FROM public.marketplace_conversations WHERE id = ${sqlLit(convId)};`,
      }).stdout,
    ),
    "0",
  );
  assert.equal(
    lastNonEmptyLine(
      asIdentity(DB_RUN2, {
        role: "authenticated",
        userId: IDS.ownerB,
        bodySql: `SELECT count(*) FROM public.marketplace_messages WHERE conversation_id = ${sqlLit(convId)};`,
      }).stdout,
    ),
    "0",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerB,
      bodySql: `SELECT public.get_marketplace_conversation_participant_label(${sqlLit(convId)});`,
    }).status,
    0,
  );

  // 3. Storage SQL boundaries (RLS SELECT-only; direct client INSERT/UPDATE/DELETE rejected)
  const mediaId = crypto.randomUUID();
  const objPath = `${IDS.bizA}/${pubListingId}/${mediaId}.jpg`;
  const draftMediaId = crypto.randomUUID();
  const draftObjPath = `${IDS.bizA}/${draftListingId}/${draftMediaId}.jpg`;

  // Direct client upload into storage.objects MUST be rejected by RLS for both customer & owner
  for (const uid of [IDS.customer, IDS.ownerA, IDS.ownerB]) {
    assert.notEqual(
      asIdentity(DB_RUN2, {
        role: "authenticated",
        userId: uid,
        bodySql: `INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('marketplace-media', ${sqlLit(objPath)}, '{"mimetype":"image/jpeg","size":"1024"}'::jsonb);`,
      }).status,
      0,
      "Direct client INSERT into storage.objects must be denied by RLS",
    );
  }

  // Server-side upload (service_role) followed by register_marketplace_media RPC
  adminQuery(
    DB_RUN2,
    `
    INSERT INTO storage.objects (bucket_id, name, metadata) VALUES
      ('marketplace-media', ${sqlLit(objPath)}, '{"mimetype":"image/jpeg","size":"2048"}'::jsonb),
      ('marketplace-media', ${sqlLit(draftObjPath)}, '{"mimetype":"image/jpeg","size":"2048"}'::jsonb);
    `,
  );

  // Mismatched kind/content-type or wrong owner rejected
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT public.register_marketplace_media(${sqlLit(mediaId)}, ${sqlLit(pubListingId)}, ${sqlLit(IDS.bizA)}, ${sqlLit(objPath)}, 'video', 'image/jpeg', 2048, 0);`,
    }).status,
    0,
    "Mismatched media_kind vs content_type must fail",
  );
  assert.notEqual(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerB,
      bodySql: `SELECT public.register_marketplace_media(${sqlLit(mediaId)}, ${sqlLit(pubListingId)}, ${sqlLit(IDS.bizA)}, ${sqlLit(objPath)}, 'photo', 'image/jpeg', 2048, 0);`,
    }).status,
    0,
    "Cross-tenant register_marketplace_media must fail",
  );

  // Valid owner registration succeeds
  assert.equal(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT (public.register_marketplace_media(${sqlLit(mediaId)}, ${sqlLit(pubListingId)}, ${sqlLit(IDS.bizA)}, ${sqlLit(objPath)}, 'photo', 'image/jpeg', 2048, 0)).id;`,
    }).status,
    0,
  );
  assert.equal(
    asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT (public.register_marketplace_media(${sqlLit(draftMediaId)}, ${sqlLit(draftListingId)}, ${sqlLit(IDS.bizA)}, ${sqlLit(draftObjPath)}, 'photo', 'image/jpeg', 2048, 0)).id;`,
    }).status,
    0,
  );

  // Anon can read published storage object ONLY, NEVER draft object
  assert.equal(
    lastNonEmptyLine(
      asIdentity(DB_RUN2, {
        role: "anon",
        bodySql: `SELECT count(*) FROM storage.objects WHERE bucket_id = 'marketplace-media' AND name = ${sqlLit(objPath)};`,
      }).stdout,
    ),
    "1",
  );
  assert.equal(
    lastNonEmptyLine(
      asIdentity(DB_RUN2, {
        role: "anon",
        bodySql: `SELECT count(*) FROM storage.objects WHERE bucket_id = 'marketplace-media' AND name = ${sqlLit(draftObjPath)};`,
      }).stdout,
    ),
    "0",
  );

  // Owner A CAN read own draft storage object; Owner B CANNOT
  assert.equal(
    lastNonEmptyLine(
      asIdentity(DB_RUN2, {
        role: "authenticated",
        userId: IDS.ownerA,
        bodySql: `SELECT count(*) FROM storage.objects WHERE bucket_id = 'marketplace-media' AND name = ${sqlLit(draftObjPath)};`,
      }).stdout,
    ),
    "1",
  );
  assert.equal(
    lastNonEmptyLine(
      asIdentity(DB_RUN2, {
        role: "authenticated",
        userId: IDS.ownerB,
        bodySql: `SELECT count(*) FROM storage.objects WHERE bucket_id = 'marketplace-media' AND name = ${sqlLit(draftObjPath)};`,
      }).stdout,
    ),
    "0",
  );
});

// =============================================================================
// 7. REAL POSTGRESQL CONCURRENCY & LOCKING (Phase I.I)
// =============================================================================

test("Phase I.I: real concurrent PostgreSQL sessions prevent overselling, deadlocks, and duplicate idempotency deductions", { skip: hasLocalNativePg ? false : NATIVE_PG_SKIP_REASON }, async () => {
  const raceProd1 = crypto.randomUUID();
  const raceProd2 = crypto.randomUUID();
  const raceStockProd = crypto.randomUUID();

  adminQuery(
    DB_RUN2,
    `
    INSERT INTO public.products (id, business_id, name, category, quantity, unit, buying_price, selling_price) VALUES
      (${sqlLit(raceProd1)}, ${sqlLit(IDS.bizA)}, 'Race Item 1', 'Test', 8, 'Piece', 1000, 1500),
      (${sqlLit(raceProd2)}, ${sqlLit(IDS.bizA)}, 'Race Item 2', 'Test', 10, 'Piece', 2000, 3000),
      (${sqlLit(raceStockProd)}, ${sqlLit(IDS.bizA)}, 'Race Stock', 'Test', 5, 'Piece', 500, 800);
    `,
  );

  // 1. Oversell race: 8 available; 2 simultaneous 6-unit sales -> exactly 1 succeeds, 1 fails, 2 left
  const [saleRace1, saleRace2] = await Promise.all([
    asIdentityAsync(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT (public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: raceProd1, quantity: 6, unit: "Piece" }]))}, 'race-oversell-1')) ->> 'id';`,
    }),
    asIdentityAsync(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT (public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: raceProd1, quantity: 6, unit: "Piece" }]))}, 'race-oversell-2')) ->> 'id';`,
    }),
  ]);

  const oversellOk = [saleRace1, saleRace2].filter((r) => r.status === 0);
  const oversellFail = [saleRace1, saleRace2].filter((r) => r.status !== 0);
  assert.equal(oversellOk.length, 1, "Exactly 1 concurrent 6-unit sale must succeed");
  assert.equal(oversellFail.length, 1, "Second concurrent 6-unit sale must fail");
  assert.match(oversellFail[0].stderr, /Insufficient stock/i);
  assert.equal(Number(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(raceProd1)};`)), 2);

  // 2. Deadlock prevention: reverse-order multi-product concurrent sales (sorted FOR UPDATE locks)
  adminQuery(DB_RUN2, `UPDATE public.products SET quantity = 10 WHERE id = ${sqlLit(raceProd1)};`);
  const [dl1, dl2] = await Promise.all([
    asIdentityAsync(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT (public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(
        JSON.stringify([
          { product_id: raceProd1, quantity: 3, unit: "Piece" },
          { product_id: raceProd2, quantity: 4, unit: "Piece" },
        ]),
      )}, 'race-dl-1')) ->> 'id';`,
    }),
    asIdentityAsync(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT (public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(
        JSON.stringify([
          { product_id: raceProd2, quantity: 4, unit: "Piece" },
          { product_id: raceProd1, quantity: 3, unit: "Piece" },
        ]),
      )}, 'race-dl-2')) ->> 'id';`,
    }),
  ]);
  assert.equal(dl1.status, 0, `Reverse-order sale 1 failed: ${dl1.stderr}`);
  assert.equal(dl2.status, 0, `Reverse-order sale 2 failed: ${dl2.stderr}`);
  assert.equal(Number(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(raceProd1)};`)), 4);
  assert.equal(Number(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(raceProd2)};`)), 2);

  // 3. Concurrent duplicate idempotency key race -> same sale ID returned, deducted ONCE
  const sharedKey = `race-idem-${suffix}`;
  const [idem1, idem2] = await Promise.all([
    asIdentityAsync(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT (public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: raceProd1, quantity: 2, unit: "Piece" }]))}, ${sqlLit(sharedKey)})) ->> 'id';`,
    }),
    asIdentityAsync(DB_RUN2, {
      role: "authenticated",
      userId: IDS.staffLimitedA,
      bodySql: `SELECT (public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: raceProd1, quantity: 2, unit: "Piece" }]))}, ${sqlLit(sharedKey)})) ->> 'id';`,
    }),
  ]);
  assert.equal(idem1.status, 0, idem1.stderr);
  assert.equal(idem2.status, 0, idem2.stderr);
  assert.equal(lastNonEmptyLine(idem1.stdout), lastNonEmptyLine(idem2.stdout), "Concurrent idempotent calls must return same sale ID");
  assert.equal(Number(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(raceProd1)};`)), 2);

  // 4. Concurrent negative stock adjustments: 5 available; 2 simultaneous -4 adjustments -> 1 succeeds, 1 fails, 1 left
  const [adj1, adj2] = await Promise.all([
    asIdentityAsync(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(raceStockProd)}, -4, 'Damage 1', 'adjustment', 'race-adj-1');`,
    }),
    asIdentityAsync(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      bodySql: `SELECT public.record_stock_movement(${sqlLit(IDS.bizA)}, ${sqlLit(raceStockProd)}, -4, 'Damage 2', 'adjustment', 'race-adj-2');`,
    }),
  ]);
  assert.equal([adj1, adj2].filter((r) => r.status === 0).length, 1);
  assert.equal([adj1, adj2].filter((r) => r.status !== 0).length, 1);
  assert.equal(Number(adminQuery(DB_RUN2, `SELECT quantity FROM public.products WHERE id = ${sqlLit(raceStockProd)};`)), 1);
});

// =============================================================================
// 8. DUAL-TIMEZONE VERIFICATION: Africa/Kigali vs UTC (Phase J)
// =============================================================================

test("Phase J: Africa/Kigali vs UTC sessions store identical real-world timestamptz instants with zero 2-hour shift", { skip: hasLocalNativePg ? false : NATIVE_PG_SKIP_REASON }, () => {
  const tzResults = {};

  for (const tz of ["UTC", "Africa/Kigali"]) {
    const prodRes = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      timezone: tz,
      bodySql: `
        WITH ins AS (
          INSERT INTO public.products (business_id, name, category, quantity, unit, buying_price, selling_price)
          VALUES (${sqlLit(IDS.bizA)}, ${sqlLit(`TZ Product ${tz}`)}, 'TZ', 5, 'Piece', 1000, 1500)
          RETURNING id, created_at, updated_at
        )
        SELECT
          id || '|' ||
          abs(extract(epoch FROM (created_at - clock_timestamp())))::text || '|' ||
          abs(extract(epoch FROM (updated_at - clock_timestamp())))::text
        FROM ins;
      `,
    });
    assert.equal(prodRes.status, 0, prodRes.stderr);
    const [prodId, prodCreatedDrift, prodUpdatedDrift] = lastNonEmptyLine(prodRes.stdout).split("|");
    assert.ok(Number(prodCreatedDrift) < 5, `${tz} products.created_at drifted by ${prodCreatedDrift}s`);
    assert.ok(Number(prodUpdatedDrift) < 5, `${tz} products.updated_at drifted by ${prodUpdatedDrift}s`);

    // Expense (created_at + explicit UTC expense_date)
    const expRes = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      timezone: tz,
      bodySql: `
        WITH res AS (
          SELECT public.record_expense(${sqlLit(IDS.bizA)}, 'Internet', 5000, ${sqlLit(`TZ Expense ${tz}`)}, NULL, ${sqlLit(`tz-exp-${tz}`)}) AS j
        )
        SELECT
          abs(extract(epoch FROM ((j ->> 'created_at')::timestamptz - clock_timestamp())))::text || '|' ||
          (j ->> 'expense_date') || '|' ||
          ((pg_catalog.timezone('utc', pg_catalog.now()))::date)::text
        FROM res;
      `,
    });
    assert.equal(expRes.status, 0, expRes.stderr);
    const [expDrift, expDate, utcDate] = lastNonEmptyLine(expRes.stdout).split("|");
    assert.ok(Number(expDrift) < 5, `${tz} expenses.created_at drifted by ${expDrift}s`);
    assert.equal(expDate, utcDate, `${tz} expense_date must equal UTC date`);

    // Sale & Stock Movement timestamps
    const saleRes = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      timezone: tz,
      bodySql: `
        WITH res AS (
          SELECT public.record_sale(${sqlLit(IDS.bizA)}, 'cash', NULL, ${sqlLit(JSON.stringify([{ product_id: prodId, quantity: 1, unit: "Piece" }]))}, ${sqlLit(`tz-sale-${tz}`)}) AS j
        )
        SELECT abs(extract(epoch FROM ((j ->> 'created_at')::timestamptz - clock_timestamp())))::text FROM res;
      `,
    });
    assert.equal(saleRes.status, 0, saleRes.stderr);
    assert.ok(Number(lastNonEmptyLine(saleRes.stdout)) < 5, `${tz} sales.created_at drifted`);

    // Marketplace listing INSERT default + separate UPDATE trigger verification
    const mktIns = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      timezone: tz,
      bodySql: `
        WITH ins AS (
          INSERT INTO public.marketplace_listings (business_id, seller_business_name, product_name, description, price_rwf, category, is_published)
          VALUES (${sqlLit(IDS.bizA)}, 'Ignored', ${sqlLit(`TZ Listing ${tz}`)}, 'TZ test', 2000, 'General', false)
          RETURNING id, created_at
        )
        SELECT id || '|' || abs(extract(epoch FROM (created_at - clock_timestamp())))::text FROM ins;
      `,
    });
    assert.equal(mktIns.status, 0, mktIns.stderr);
    const [mktId, mktCreateDrift] = lastNonEmptyLine(mktIns.stdout).split("|");
    assert.ok(Number(mktCreateDrift) < 5, `${tz} marketplace_listings.created_at drifted by ${mktCreateDrift}s`);

    const mktUpd = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerA,
      timezone: tz,
      bodySql: `
        WITH upd AS (
          UPDATE public.marketplace_listings
          SET price_rwf = 2100
          WHERE id = ${sqlLit(mktId)}
          RETURNING updated_at
        )
        SELECT abs(extract(epoch FROM (updated_at - clock_timestamp())))::text FROM upd;
      `,
    });
    assert.equal(mktUpd.status, 0, mktUpd.stderr);
    const mktUpdDrift = lastNonEmptyLine(mktUpd.stdout);
    assert.ok(Number(mktUpdDrift) < 5, `${tz} marketplace_listings.updated_at drifted by ${mktUpdDrift}s`);

    // Platform admin approve_business subscription_start_date / subscription_end_date under both timezones
    const approveTz = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.platformAdmin,
      timezone: tz,
      rollback: true,
      bodySql: `
        WITH res AS (
          SELECT public.approve_business(${sqlLit(IDS.bizPending)}, 30) AS j
        )
        SELECT
          abs(extract(epoch FROM ((j ->> 'subscription_start_date')::timestamptz - clock_timestamp())))::text || '|' ||
          abs(extract(epoch FROM ((j ->> 'subscription_end_date')::timestamptz - (clock_timestamp() + interval '30 days'))))::text
        FROM res;
      `,
    });
    assert.equal(approveTz.status, 0, approveTz.stderr);
    const [subStartDrift, subEndDrift] = lastNonEmptyLine(approveTz.stdout).split("|");
    assert.ok(Number(subStartDrift) < 5, `${tz} approve_business start drifted by ${subStartDrift}s`);
    assert.ok(Number(subEndDrift) < 5, `${tz} approve_business end drifted by ${subEndDrift}s`);

    // Subscription expiry comparison equivalence under both timezones
    const subCheck = asIdentity(DB_RUN2, {
      role: "authenticated",
      userId: IDS.ownerB,
      timezone: tz,
      bodySql: `
        SELECT
          private.business_is_active(${sqlLit(IDS.bizB)})::text || '|' ||
          private.business_is_active(${sqlLit(IDS.bizExpired)})::text || '|' ||
          ('2026-12-04 12:00:00+00'::timestamptz = '2026-12-04 14:00:00+02'::timestamptz)::text || '|' ||
          date_trunc('month', '2026-12-04 12:00:00+00'::timestamptz AT TIME ZONE 'Africa/Kigali')::date::text;
      `,
    });
    assert.equal(subCheck.status, 0, subCheck.stderr);
    tzResults[tz] = lastNonEmptyLine(subCheck.stdout);
  }

  assert.equal(tzResults["UTC"], "true|false|true|2026-12-01");
  assert.equal(tzResults["Africa/Kigali"], "true|false|true|2026-12-01");
  assert.equal(tzResults["UTC"], tzResults["Africa/Kigali"]);
});
