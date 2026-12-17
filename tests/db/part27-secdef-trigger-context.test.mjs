import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * RwandaInventory — Part 2.7 Final Security Verification:
 * SECURITY DEFINER Trigger Context Regression Suite (Hardened Harness)
 *
 * Safety & Isolation Guarantees:
 *   1. Exact two-database whitelist ONLY:
 *        - rwandainventory_part25_pg17_p27r_sec_clean
 *        - rwandainventory_part25_pg17_p27r_sec_hosted
 *      Explicitly rejects rwandainventory_part25_pg17_p27r_sec_ref, all preserved
 *      databases, and every other database name (mirrored in SQL guards).
 *   2. Never modifies permanent cluster role `rwandainventory_part25_authenticator`.
 *      Instead creates a uniquely named temporary non-superuser login role
 *      (`p27_secdef_tmp_auth_<12hex>`) per run, grants it only the needed SET ROLE
 *      memberships and database CONNECT, revokes them, and runs DROP ROLE during cleanup.
 *   3. Checks the exit code of every cleanup operation, fails the suite if any
 *      cleanup step fails, confirms the temporary role and wrapper functions no
 *      longer exist, and proves `rwandainventory_part25_authenticator` was untouched.
 *   4. Never reads .env.local or prints passwords, hashes, or connection secrets.
 */

const ROOT = process.cwd();
const SETUP_SQL = path.join(ROOT, "reports", "part2_7", "sql", "01_setup_secdef_wrapper_fixture.sql");
const CHECK_SQL = path.join(ROOT, "reports", "part2_7", "sql", "02_run_secdef_trigger_checks.sql");
const CLEANUP_SQL = path.join(ROOT, "reports", "part2_7", "sql", "03_cleanup_secdef_wrapper_fixture.sql");

const APPROVED_HOST = "127.0.0.1";
const APPROVED_PORT = 5433;
const PERMANENT_AUTHENTICATOR_ROLE = "rwandainventory_part25_authenticator";

export const APPROVED_SECDEF_DATABASES = Object.freeze([
  "rwandainventory_part25_pg17_p27r_sec_clean",
  "rwandainventory_part25_pg17_p27r_sec_hosted",
]);
const APPROVED_DB_SET = new Set(APPROVED_SECDEF_DATABASES);

const TARGET_DB = (process.env.PG_TEST_DB_TARGET ?? "").trim();
const CONFIGURED_HOST = (process.env.PGHOST ?? APPROVED_HOST).trim();
const CONFIGURED_PORT = Number((process.env.PGPORT ?? String(APPROVED_PORT)).trim());
const CONFIGURED_USER = (process.env.PGUSER ?? "postgres").trim();

const PSQL_PATH = (process.env.PG_PSQL_PATH ?? "C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe").trim();
const PGPASSFILE_PATH = (
  process.env.PGPASSFILE ??
  (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "RwandaInventory_Part25", "pgpass17.tmp") : "")
).trim();

export function isApprovedSecDefTestDb(dbName) {
  return typeof dbName === "string" && APPROVED_DB_SET.has(dbName);
}

const hasSqlFixtures = [SETUP_SQL, CHECK_SQL, CLEANUP_SQL].every((p) => fs.existsSync(p));

const hasConfiguredTarget =
  Boolean(TARGET_DB) &&
  isApprovedSecDefTestDb(TARGET_DB) &&
  CONFIGURED_HOST === APPROVED_HOST &&
  CONFIGURED_PORT === APPROVED_PORT &&
  CONFIGURED_USER === "postgres" &&
  hasSqlFixtures &&
  fs.existsSync(PSQL_PATH) &&
  Boolean(PGPASSFILE_PATH) &&
  fs.existsSync(PGPASSFILE_PATH);

const SKIP_REASON = !TARGET_DB
  ? "NOT RUN — Set PG_TEST_DB_TARGET to rwandainventory_part25_pg17_p27r_sec_clean or rwandainventory_part25_pg17_p27r_sec_hosted."
  : !isApprovedSecDefTestDb(TARGET_DB)
    ? `NOT RUN — REFUSED unapproved PG_TEST_DB_TARGET '${TARGET_DB}' (exact whitelist: ${APPROVED_SECDEF_DATABASES.join(", ")}).`
    : !hasSqlFixtures
      ? "NOT RUN — Local Part 2.7 SQL fixture files under reports/part2_7/sql/ are not present in this checkout."
      : "NOT RUN — Local PG 17 environment or PGPASSFILE not configured.";

const TEMP_AUTH_ROLE = `p27_secdef_tmp_auth_${crypto.randomBytes(6).toString("hex")}`;
let tempAuthPassword = null;
let tempRoleCreated = false;
let permanentAuthSnapshotBefore = null;

function sqlLit(v) {
  return `'${String(v).replace(/'/g, "''")}'`;
}

function assertSafeTempRoleName(roleName) {
  assert.match(roleName, /^p27_secdef_tmp_auth_[0-9a-f]{12}$/, `Invalid temporary role name: ${roleName}`);
  assert.notEqual(roleName, PERMANENT_AUTHENTICATOR_ROLE);
}

function runPsql({ user, sql = null, file = null, password = null }) {
  assert.equal(CONFIGURED_HOST, APPROVED_HOST, `REFUSED host: ${CONFIGURED_HOST}`);
  assert.equal(CONFIGURED_PORT, APPROVED_PORT, `REFUSED port: ${CONFIGURED_PORT}`);
  assert.ok(isApprovedSecDefTestDb(TARGET_DB), `REFUSED target database: ${TARGET_DB}`);

  const relToRepo = path.relative(ROOT, path.resolve(PGPASSFILE_PATH));
  assert.ok(
    relToRepo.startsWith("..") || path.isAbsolute(relToRepo),
    "REFUSED: PGPASSFILE must reside outside the project repository.",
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
  } else if (user === TEMP_AUTH_ROLE) {
    assertSafeTempRoleName(user);
    assert.ok(password, "Missing ephemeral temporary-role password");
    env.PGPASSWORD = password;
  } else {
    throw new Error(`REFUSED: unexpected PostgreSQL test user '${user}'`);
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
  if (file) args.push("-f", file);

  const res = spawnSync(PSQL_PATH, args, {
    input: file ? undefined : sql,
    encoding: "utf8",
    env,
    timeout: 25_000,
  });
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

function snapshotPermanentAuthenticatorInMemory() {
  // Captures a one-way digest of permanent role metadata + password field strictly
  // in memory (never printed or logged) to verify zero mutation during test run.
  const res = runPsql({
    user: "postgres",
    sql: `
      SELECT md5(
        rolname || '|' || rolsuper::text || '|' || rolinherit::text || '|' ||
        rolcreaterole::text || '|' || rolcreatedb::text || '|' || rolcanlogin::text || '|' ||
        rolbypassrls::text || '|' || coalesce(rolpassword, '')
      )
      FROM pg_catalog.pg_authid
      WHERE rolname = ${sqlLit(PERMANENT_AUTHENTICATOR_ROLE)};
    `,
  });
  assert.equal(res.status, 0, `Failed to snapshot permanent authenticator metadata: ${res.stderr}`);
  assert.ok(res.stdout.length === 32, "Permanent authenticator role snapshot must exist");
  return res.stdout;
}

// =============================================================================
// 0. EXACT WHITELIST & SQL GUARD VERIFICATION (Always executes)
// =============================================================================

test("guardrail: exact two-DB whitelist rejects sec_ref, preserved DBs, and all other names in both JS and SQL", () => {
  // Exact whitelist accepts ONLY the two designated test databases
  assert.equal(isApprovedSecDefTestDb("rwandainventory_part25_pg17_p27r_sec_clean"), true);
  assert.equal(isApprovedSecDefTestDb("rwandainventory_part25_pg17_p27r_sec_hosted"), true);

  // Explicitly rejected databases (reference DB, preserved DBs, wildcard/lookalike DBs)
  for (const forbidden of [
    "rwandainventory_part25_pg17_p27r_sec_ref",
    "rwandainventory_part25_pg17_p27r_sec_other",
    "rwandainventory_part25_pg17_run1",
    "rwandainventory_part25_pg17_run2",
    "rwandainventory_part25_run1",
    "rwandainventory_part25_run2",
    "rwandainventory_part25_pg17_p27_bare",
    "rwandainventory_part25_pg17_p27_fresh1",
    "rwandainventory_part25_pg17_p27_fresh2",
    "rwandainventory_part25_pg17_p27_hosted_upgrade",
    "rwandainventory_part25_pg17_p27r_clean1",
    "rwandainventory_part25_pg17_p27r_clean2",
    "rwandainventory_part25_pg17_p27r_hosted",
    "postgres",
    "template1",
    "",
  ]) {
    assert.equal(isApprovedSecDefTestDb(forbidden), false, `Whitelist must reject '${forbidden}'`);
  }

  // Verify all three SQL scripts contain the exact two-DB whitelist when present locally
  // (reports/ is excluded from clean Git checkouts / CI runners)
  if (hasSqlFixtures) {
    for (const sqlPath of [SETUP_SQL, CHECK_SQL, CLEANUP_SQL]) {
      const content = fs.readFileSync(sqlPath, "utf8");
      assert.match(content, /'rwandainventory_part25_pg17_p27r_sec_clean'/);
      assert.match(content, /'rwandainventory_part25_pg17_p27r_sec_hosted'/);
      assert.equal(
        content.includes("rwandainventory_part25_pg17_p27r_sec_%"),
        false,
        `${path.basename(sqlPath)} must use exact IN whitelist, not wildcard LIKE`,
      );
    }
  }

  // If PG_TEST_DB_TARGET was explicitly provided, it MUST be in the exact two-DB whitelist
  // (fail loudly rather than silently skipping when a forbidden DB like sec_ref is targeted)
  if (TARGET_DB) {
    assert.ok(
      isApprovedSecDefTestDb(TARGET_DB),
      `REFUSED: PG_TEST_DB_TARGET '${TARGET_DB}' is not in the exact approved whitelist (${APPROVED_SECDEF_DATABASES.join(", ")}).`,
    );
  }
});

// =============================================================================
// SETUP & STRICT VERIFIED CLEANUP
// =============================================================================

test.before(() => {
  if (!hasConfiguredTarget) return;

  assertSafeTempRoleName(TEMP_AUTH_ROLE);
  assert.ok(fs.existsSync(SETUP_SQL));
  assert.ok(fs.existsSync(CHECK_SQL));
  assert.ok(fs.existsSync(CLEANUP_SQL));

  // Verify live target DB name & PG 17 server identity before any setup
  const proof = runPsql({
    user: "postgres",
    sql: "SELECT host(inet_server_addr()) || '|' || inet_server_port()::text || '|' || current_database() || '|' || (current_setting('server_version_num')::int / 10000)::text;",
  });
  assert.equal(proof.status, 0, proof.stderr);
  assert.equal(proof.stdout, `${APPROVED_HOST}|${APPROVED_PORT}|${TARGET_DB}|17`);

  // Snapshot permanent authenticator role before touching anything
  permanentAuthSnapshotBefore = snapshotPermanentAuthenticatorInMemory();

  // Confirm temporary role does not already exist
  const rolePrecheck = runPsql({
    user: "postgres",
    sql: `SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname = ${sqlLit(TEMP_AUTH_ROLE)};`,
  });
  assert.equal(rolePrecheck.status, 0, rolePrecheck.stderr);
  assert.equal(rolePrecheck.stdout, "0", `Temporary role ${TEMP_AUTH_ROLE} must not pre-exist`);

  // Setup fixture tables & temporary SECURITY DEFINER wrappers
  const setup = runPsql({ user: "postgres", file: SETUP_SQL });
  assert.equal(setup.status, 0, `Fixture setup failed (exit=${setup.status}): ${setup.stderr}`);

  // Create uniquely named temporary non-superuser login role (never touches permanent authenticator!)
  tempAuthPassword = crypto.randomBytes(24).toString("hex");
  const createRoleRes = runPsql({
    user: "postgres",
    sql: `
BEGIN;
CREATE ROLE ${TEMP_AUTH_ROLE}
  LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS
  PASSWORD ${sqlLit(tempAuthPassword)};
GRANT anon, authenticated, service_role TO ${TEMP_AUTH_ROLE};
GRANT CONNECT ON DATABASE ${TARGET_DB} TO ${TEMP_AUTH_ROLE};
COMMIT;
`,
  });
  assert.equal(createRoleRes.status, 0, `Temporary role creation failed (exit=${createRoleRes.status}): ${createRoleRes.stderr}`);
  tempRoleCreated = true;
});

test.after(() => {
  if (!hasConfiguredTarget) return;

  const cleanupErrors = [];

  // 1. Remove temporary SECURITY DEFINER wrapper functions and verify exit code 0
  const cleanupFixture = runPsql({ user: "postgres", file: CLEANUP_SQL });
  if (cleanupFixture.status !== 0) {
    cleanupErrors.push(`Fixture cleanup failed (exit=${cleanupFixture.status}): ${cleanupFixture.stderr}`);
  }

  // 2. Verify temporary wrapper functions are gone from pg_proc
  const wrapperCheck = runPsql({
    user: "postgres",
    sql: `
      SELECT count(*)
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname IN ('_p27_tmp_secdef_update_business_status', '_p27_tmp_secdef_update_product_qty');
    `,
  });
  if (wrapperCheck.status !== 0 || wrapperCheck.stdout !== "0") {
    cleanupErrors.push(`Temporary wrapper functions still exist (exit=${wrapperCheck.status}, count=${wrapperCheck.stdout}): ${wrapperCheck.stderr}`);
  }

  // 3. Revoke privileges/memberships and DROP temporary login role, checking every exit code
  if (tempRoleCreated) {
    const revokeRes = runPsql({
      user: "postgres",
      sql: `
BEGIN;
REVOKE CONNECT ON DATABASE ${TARGET_DB} FROM ${TEMP_AUTH_ROLE};
REVOKE anon, authenticated, service_role FROM ${TEMP_AUTH_ROLE};
COMMIT;
`,
    });
    if (revokeRes.status !== 0) {
      cleanupErrors.push(`Revoking temp role grants failed (exit=${revokeRes.status}): ${revokeRes.stderr}`);
    }

    const dropRes = runPsql({
      user: "postgres",
      sql: `DROP ROLE ${TEMP_AUTH_ROLE};`,
    });
    if (dropRes.status !== 0) {
      cleanupErrors.push(`DROP ROLE ${TEMP_AUTH_ROLE} failed (exit=${dropRes.status}): ${dropRes.stderr}`);
    } else {
      tempRoleCreated = false;
    }
  }
  tempAuthPassword = null;

  // 4. Explicitly confirm temporary role (and any p27_secdef_tmp_auth_*) no longer exists in pg_roles
  const rolePostcheck = runPsql({
    user: "postgres",
    sql: `SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname = ${sqlLit(TEMP_AUTH_ROLE)} OR rolname LIKE 'p27_secdef_tmp_auth_%';`,
  });
  if (rolePostcheck.status !== 0 || rolePostcheck.stdout !== "0") {
    cleanupErrors.push(`Temporary test role still exists in pg_roles (exit=${rolePostcheck.status}, count=${rolePostcheck.stdout}): ${rolePostcheck.stderr}`);
  }

  // 5. Confirm permanent authenticator role was 100% untouched
  if (permanentAuthSnapshotBefore) {
    const permanentAuthSnapshotAfter = snapshotPermanentAuthenticatorInMemory();
    if (permanentAuthSnapshotAfter !== permanentAuthSnapshotBefore) {
      cleanupErrors.push(`Permanent role '${PERMANENT_AUTHENTICATOR_ROLE}' was unexpectedly modified during test execution.`);
    }
  }

  // Fail the test suite immediately if ANY cleanup step failed
  assert.deepEqual(cleanupErrors, [], `Cleanup verification failed:\n${cleanupErrors.join("\n")}`);
});

// =============================================================================
// 1. SECURITY DEFINER TRIGGER CONTEXT TESTS (Using Temporary Login Role ONLY)
// =============================================================================

test("SECURITY DEFINER trigger context: blocks non-admin/anon/JWT-spoofed wrappers with 42501 while allowing platform_admin and service_role", { skip: hasConfiguredTarget ? false : SKIP_REASON }, () => {
  const res = runPsql({
    user: TEMP_AUTH_ROLE,
    password: tempAuthPassword,
    file: CHECK_SQL,
  });
  assert.equal(res.status, 0, `SQL check script failed (exit=${res.status}): ${res.stderr}`);
  const combined = `${res.stdout}\n${res.stderr}`;

  // Confirm temporary non-superuser session proof (never postgres or permanent authenticator)
  assert.match(
    combined,
    new RegExp(
      `SESSION_PROOF\\|session_user=${TEMP_AUTH_ROLE}\\|current_user=${TEMP_AUTH_ROLE}\\|rolsuper=false\\|rolbypassrls=false`,
    ),
  );

  // 1. Non-admin authenticated calling postgres-owned SECURITY DEFINER wrapper -> MUST FAIL with SQLSTATE 42501
  assert.match(
    combined,
    /TEST_1_NON_ADMIN_SECDEF_WRAPPER\|OUTCOME=DENIED\|SQLSTATE=42501\|ERR=Only the platform administrator can change business approval or subscription fields/,
  );

  // 2A & 2B. Legitimate platform-admin via wrapper AND via public.approve_business() -> MUST SUCCEED
  assert.match(
    combined,
    new RegExp(
      `TEST_2A_PLATFORM_ADMIN_SECDEF_WRAPPER\\|OUTCOME=ALLOWED\\|DETAIL=UPDATED\\|status=active\\|session_user=${TEMP_AUTH_ROLE}\\|current_user=postgres\\|role_guc=authenticated`,
    ),
  );
  assert.match(
    combined,
    /TEST_2B_PLATFORM_ADMIN_APPROVE_RPC\|OUTCOME=ALLOWED\|STATUS=active\|PAYMENT=paid/,
  );

  // 3A & 3B. Legitimate temp authenticator -> SET LOCAL ROLE service_role (direct AND via wrapper) -> MUST SUCCEED
  assert.match(
    combined,
    new RegExp(
      `TEST_3A_SERVICE_ROLE_DIRECT\\|OUTCOME=ALLOWED\\|status=suspended\\|session_user=${TEMP_AUTH_ROLE}\\|current_user=service_role\\|role_guc=service_role`,
    ),
  );
  assert.match(
    combined,
    new RegExp(
      `TEST_3B_SERVICE_ROLE_SECDEF_WRAPPER\\|OUTCOME=ALLOWED\\|DETAIL=UPDATED\\|status=suspended\\|session_user=${TEMP_AUTH_ROLE}\\|current_user=postgres\\|role_guc=service_role`,
    ),
  );

  // 4A & 4B. Spoofed JWT role='service_role' while active DB role is authenticated (wrapper AND direct) -> MUST FAIL with 42501
  assert.match(
    combined,
    /TEST_4A_SPOOFED_JWT_SECDEF_WRAPPER\|OUTCOME=DENIED\|SQLSTATE=42501\|ERR=Only the platform administrator can change business approval or subscription fields/,
  );
  assert.match(combined, /TEST_4B_SPOOFED_JWT_DIRECT\|OUTCOME=DENIED\|SQLSTATE=42501\|/);

  // 5. anon calling SECURITY DEFINER wrapper -> MUST FAIL with 42501
  assert.match(
    combined,
    /TEST_5_ANON_SECDEF_WRAPPER\|OUTCOME=DENIED\|SQLSTATE=42501\|ERR=Only the platform administrator can change business approval or subscription fields/,
  );

  // 6A & 6B. Companion protect_product_quantity_and_identity() role-GUC verification
  assert.match(
    combined,
    /TEST_6A_PRODUCT_QTY_NON_ADMIN_SECDEF\|OUTCOME=DENIED\|SQLSTATE=42501\|ERR=Direct updates to products\.quantity are not allowed/,
  );
  assert.match(
    combined,
    new RegExp(
      `TEST_6B_PRODUCT_QTY_SERVICE_ROLE_SECDEF\\|OUTCOME=ALLOWED\\|DETAIL=UPDATED\\|qty=25\\|session_user=${TEMP_AUTH_ROLE}\\|current_user=postgres\\|role_guc=service_role`,
    ),
  );

  // 7. Extra defense-in-depth check: even when session_user = 'postgres' explicitly runs
  //    SET LOCAL ROLE authenticated (non-admin), the wrapper must STILL fail with 42501,
  //    while direct postgres maintenance (role = 'none') succeeds.
  const pgSwitched = runPsql({
    user: "postgres",
    sql: `
BEGIN;
SET LOCAL ROLE authenticated;
SELECT pg_catalog.set_config('request.jwt.claims', '{"sub":"22222222-2222-4222-8222-222222222222","role":"authenticated"}', true);
SELECT public._p27_tmp_secdef_update_business_status('33333333-3333-4333-8333-333333333333', 'active');
ROLLBACK;
`,
  });
  assert.notEqual(pgSwitched.status, 0, "postgres session switched to non-admin authenticated must still be blocked by role GUC");
  assert.match(pgSwitched.stderr, /Only the platform administrator can change business approval or subscription fields/i);

  const pgDirectMaint = runPsql({
    user: "postgres",
    sql: `
BEGIN;
UPDATE public.businesses SET status = 'suspended' WHERE id = '33333333-3333-4333-8333-333333333333' RETURNING status;
ROLLBACK;
`,
  });
  assert.equal(pgDirectMaint.status, 0, `Direct postgres maintenance must succeed: ${pgDirectMaint.stderr}`);
  assert.equal(pgDirectMaint.stdout, "suspended");
});
