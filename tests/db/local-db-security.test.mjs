import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";

/**
 * Isolated Local Supabase Database Security & Financial Integrity Test Suite
 *
 * SAFETY GUARDRAILS (Section 6):
 * - Accepts ONLY explicitly configured localhost Supabase endpoints
 *   (http://127.0.0.1:54321 or http://localhost:54321).
 * - Rejects hosted *.supabase.co URLs, non-localhost hosts, and any URL
 *   containing the linked remote project reference in supabase/.temp/project-ref.
 * - Rejects remote/production CLI commands (supabase db push, supabase db reset --linked).
 * - Never prints credentials, tokens, project refs, or connection strings.
 *
 * Run on Windows once an isolated local Supabase instance is running:
 *   $env:LOCAL_SUPABASE_URL="http://127.0.0.1:54321"
 *   $env:LOCAL_SUPABASE_PUBLISHABLE_KEY="<local-anon-key>"
 *   $env:LOCAL_SUPABASE_SECRET_KEY="<local-service-role-key>"
 *   npm.cmd run test:db
 */

const localUrl = process.env.LOCAL_SUPABASE_URL?.trim() ?? "";
const publishableKey = process.env.LOCAL_SUPABASE_PUBLISHABLE_KEY?.trim() ?? "";
const secretKey = process.env.LOCAL_SUPABASE_SECRET_KEY?.trim() ?? "";

function readLinkedProjectRefSilent() {
  try {
    const refPath = path.join(process.cwd(), "supabase", ".temp", "project-ref");
    if (!fs.existsSync(refPath)) return "";
    return fs.readFileSync(refPath, "utf8").trim();
  } catch {
    return "";
  }
}

export function isSafeLocalhostUrl(rawUrl, linkedRef = readLinkedProjectRefSilent()) {
  if (!rawUrl) return false;
  if (linkedRef && rawUrl.toLowerCase().includes(linkedRef.toLowerCase())) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") return false;
    if (parsed.hostname.endsWith(".supabase.co") || parsed.hostname.endsWith(".supabase.in")) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isForbiddenRemoteDbCommand(commandText) {
  const normalized = String(commandText ?? "").toLowerCase().replace(/\s+/g, " ").trim();
  return (
    /\bsupabase\s+db\s+push\b/.test(normalized) ||
    /\bsupabase\s+db\s+reset\b.*(?:^|\s)--linked\b/.test(normalized) ||
    /\bsupabase\s+db\s+remote\b/.test(normalized) ||
    /(?:^|\s)--db-url\b.*supabase\.co\b/.test(normalized)
  );
}

const hasLocalDbConfig =
  isSafeLocalhostUrl(localUrl) && Boolean(publishableKey) && Boolean(secretKey);

const SKIP_REASON =
  !localUrl || !publishableKey || !secretKey
    ? "NOT RUN — Isolated local Supabase DB not configured (Docker Desktop, WSL2, Supabase CLI, and PostgreSQL are unavailable on this host)."
    : "NOT RUN — Refused unsafe/non-localhost LOCAL_SUPABASE_URL.";

// =============================================================================
// 1. SAFETY GUARDRAIL TESTS (Always Execute Locally)
// =============================================================================

test("guardrail: refuses hosted Supabase URLs, linked project refs, and non-localhost targets", () => {
  assert.equal(isSafeLocalhostUrl("https://example.supabase.co", ""), false);
  assert.equal(isSafeLocalhostUrl("https://db.example.supabase.in", ""), false);
  assert.equal(isSafeLocalhostUrl("http://192.168.1.50:54321", ""), false);
  assert.equal(isSafeLocalhostUrl("http://127.0.0.1:54321", "fakeprojref"), true);
  assert.equal(isSafeLocalhostUrl("http://localhost:54321", "fakeprojref"), true);
  assert.equal(isSafeLocalhostUrl("http://127.0.0.1:54321/fakeprojref", "fakeprojref"), false);
});

test("guardrail: rejects supabase db push, linked resets, and remote DB flags", () => {
  assert.equal(isForbiddenRemoteDbCommand("supabase db push"), true);
  assert.equal(isForbiddenRemoteDbCommand("supabase db reset --linked"), true);
  assert.equal(isForbiddenRemoteDbCommand("supabase db remote commit"), true);
  assert.equal(
    isForbiddenRemoteDbCommand("supabase db reset --db-url postgresql://u:p@db.x.supabase.co:5432/postgres"),
    true,
  );
  assert.equal(isForbiddenRemoteDbCommand("supabase db reset --local"), false);
});

// =============================================================================
// 2. REAL POSTGRESQL RLS, AUTHORIZATION, STOCK & FINANCIAL TESTS (6 IDENTITIES)
// =============================================================================

async function createAuthedClient(email, password) {
  const client = createClient(localUrl, publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const { error } = await client.auth.signInWithPassword({ email, password });
  assert.equal(error, null, "Test user sign-in must succeed on local Supabase");
  return client;
}

test(
  "local PostgreSQL (RLS): anonymous & customer isolation, public Marketplace access, and Storage boundaries",
  { skip: hasLocalDbConfig ? false : SKIP_REASON },
  async () => {
    const admin = createClient(localUrl, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const anonClient = createClient(localUrl, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const suffix = Date.now().toString(36);
    const pw = "LocalTestPass2026!";

    const createdUsers = [];
    const makeUser = async (prefix) => {
      const email = `${prefix}-${suffix}@example.test`;
      const { data, error } = await admin.auth.admin.createUser({
        email,
        password: pw,
        email_confirm: true,
      });
      assert.equal(error, null);
      assert.ok(data.user);
      createdUsers.push(data.user.id);
      return { id: data.user.id, email };
    };

    try {
      const ownerA = await makeUser("owner-a");
      const ownerB = await makeUser("owner-b");
      const customer = await makeUser("customer");

      const { data: bizA } = await admin
        .from("businesses")
        .insert({
          name: `Active Shop A ${suffix}`,
          status: "active",
          payment_status: "paid",
          subscription_end_date: new Date(Date.now() + 86_400_000 * 30).toISOString(),
        })
        .select()
        .single();

      const { data: bizB } = await admin
        .from("businesses")
        .insert({
          name: `Pending Shop B ${suffix}`,
          status: "pending",
          payment_status: "pending",
        })
        .select()
        .single();

      await admin.from("business_members").insert([
        { business_id: bizA.id, user_id: ownerA.id, role: "owner", active: true, status: "active", permissions: [] },
        { business_id: bizB.id, user_id: ownerB.id, role: "owner", active: true, status: "active", permissions: [] },
      ]);

      const { data: pubListing } = await admin
        .from("marketplace_listings")
        .insert({
          business_id: bizA.id,
          seller_business_name: bizA.name,
          product_name: "Public Cement 50Kg",
          description: "Available for delivery in Kigali",
          price_rwf: 12500,
          category: "Construction",
          is_published: true,
        })
        .select()
        .single();

      const { data: draftListing } = await admin
        .from("marketplace_listings")
        .insert({
          business_id: bizA.id,
          seller_business_name: bizA.name,
          product_name: "Private Draft Listing",
          description: "Hidden draft",
          price_rwf: 9000,
          category: "Construction",
          is_published: false,
        })
        .select()
        .single();

      // 1. Anon cannot read any private tenant table
      for (const table of ["products", "sales", "sale_items", "expenses", "stock_movements", "business_members", "profiles", "businesses"]) {
        const { data, error } = await anonClient.from(table).select("id").limit(1);
        assert.ok(error || (Array.isArray(data) && data.length === 0), `anon must not read ${table}`);
      }

      // 2. Anon CAN read published listing of active/paid business, CANNOT read unpublished draft
      const anonPub = await anonClient.from("marketplace_listings").select("id").eq("id", pubListing.id);
      assert.equal(anonPub.error, null);
      assert.equal((anonPub.data ?? []).length, 1);

      const anonDraft = await anonClient.from("marketplace_listings").select("id").eq("id", draftListing.id);
      assert.equal((anonDraft.data ?? []).length, 0);

      // 3. Ordinary authenticated customer (zero business memberships)
      const customerClient = await createAuthedClient(customer.email, pw);
      const custProducts = await customerClient.from("products").select("id").limit(1);
      assert.equal((custProducts.data ?? []).length, 0);

      // Customer CANNOT create seller listings
      const custInsertListing = await customerClient.from("marketplace_listings").insert({
        business_id: bizA.id,
        seller_business_name: bizA.name,
        product_name: "Unauthorized Listing",
        description: "Should fail",
        price_rwf: 5000,
        category: "General",
        is_published: true,
      });
      assert.ok(custInsertListing.error, "Customer without business ownership must not create listings");

      // Customer CAN start a conversation and send a message on a published listing
      const convRes = await customerClient
        .from("marketplace_conversations")
        .insert({
          listing_id: pubListing.id,
          buyer_user_id: customer.id,
          seller_business_id: bizA.id,
          seller_user_id: ownerA.id,
        })
        .select()
        .single();
      assert.equal(convRes.error, null);

      const msgRes = await customerClient
        .from("marketplace_messages")
        .insert({
          conversation_id: convRes.data.id,
          sender_user_id: customer.id,
          body: "Is this in stock today?",
        })
        .select()
        .single();
      assert.equal(msgRes.error, null);

      // Owner B CANNOT read customer <-> Owner A conversation or messages
      const ownerBClient = await createAuthedClient(ownerB.email, pw);
      const leakedConv = await ownerBClient
        .from("marketplace_conversations")
        .select("id")
        .eq("id", convRes.data.id);
      assert.equal((leakedConv.data ?? []).length, 0);

      const leakedMsg = await ownerBClient
        .from("marketplace_messages")
        .select("id")
        .eq("conversation_id", convRes.data.id);
      assert.equal((leakedMsg.data ?? []).length, 0);

      // Direct client Storage upload to marketplace-media must be rejected (SELECT-only policies)
      const directUpload = await customerClient.storage
        .from("marketplace-media")
        .upload(`${bizA.id}/${pubListing.id}/evil.jpg`, new Uint8Array([0xff, 0xd8, 0xff]), {
          contentType: "image/jpeg",
        });
      assert.ok(directUpload.error, "Direct client upload to marketplace-media bucket must be denied");
    } finally {
      for (const uid of createdUsers) {
        await admin.auth.admin.deleteUser(uid);
      }
    }
  },
);

test(
  "local PostgreSQL (Financial, Stock, Permissions, Concurrency, Onboarding & Admin): full 6-identity verification",
  { skip: hasLocalDbConfig ? false : SKIP_REASON },
  async () => {
    const admin = createClient(localUrl, secretKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const suffix = Date.now().toString(36);
    const pw = "LocalTestPass2026!";
    const createdUsers = [];

    const makeUser = async (prefix) => {
      const email = `${prefix}-${suffix}@example.test`;
      const { data, error } = await admin.auth.admin.createUser({
        email,
        password: pw,
        email_confirm: true,
      });
      assert.equal(error, null);
      assert.ok(data.user);
      createdUsers.push(data.user.id);
      return { id: data.user.id, email };
    };

    try {
      const ownerA = await makeUser("fin-owner-a");
      const staffA = await makeUser("fin-staff-a");
      const ownerB = await makeUser("fin-owner-b");
      const onboardingUser = await makeUser("fin-onboard");

      const { data: bizA } = await admin
        .from("businesses")
        .insert({
          name: `Retail Shop A ${suffix}`,
          status: "active",
          payment_status: "paid",
          subscription_end_date: new Date(Date.now() + 86_400_000 * 30).toISOString(),
        })
        .select()
        .single();

      const { data: bizB } = await admin
        .from("businesses")
        .insert({
          name: `Expired Shop B ${suffix}`,
          status: "active",
          payment_status: "paid",
          // Already expired 5 minutes ago
          subscription_end_date: new Date(Date.now() - 300_000).toISOString(),
        })
        .select()
        .single();

      await admin.from("business_members").insert([
        { business_id: bizA.id, user_id: ownerA.id, role: "owner", active: true, status: "active", permissions: [] },
        {
          business_id: bizA.id,
          user_id: staffA.id,
          role: "staff",
          active: true,
          status: "active",
          permissions: ["products.view", "stock.view", "sales.view", "sales.create"],
        },
        { business_id: bizB.id, user_id: ownerB.id, role: "owner", active: true, status: "active", permissions: [] },
      ]);

      const { data: prodA } = await admin
        .from("products")
        .insert({
          business_id: bizA.id,
          name: "Rice 25Kg",
          category: "Grocery",
          quantity: 10,
          unit: "Piece",
          package_unit: "Box",
          units_per_package: 5,
          buying_price: 18000,
          selling_price: 22000,
        })
        .select()
        .single();

      const ownerAClient = await createAuthedClient(ownerA.email, pw);
      const staffAClient = await createAuthedClient(staffA.email, pw);
      const ownerBClient = await createAuthedClient(ownerB.email, pw);
      const onboardingClient = await createAuthedClient(onboardingUser.email, pw);

      // 1. Direct unauthorized writes to financial/ledger tables & products.quantity are blocked
      assert.ok((await staffAClient.from("sales").insert({ business_id: bizA.id, total_amount: 1, payment_method: "cash" })).error);
      assert.ok((await staffAClient.from("expenses").insert({ business_id: bizA.id, category: "X", amount: 100 })).error);
      assert.ok((await staffAClient.from("stock_movements").insert({ business_id: bizA.id, product_id: prodA.id, movement_type: "receive", quantity: 50 })).error);
      assert.ok((await ownerAClient.from("products").update({ quantity: 9999 }).eq("id", prodA.id)).error);

      // 2. Column-level buying_price revoke & cost-masked RPC
      assert.ok((await staffAClient.from("products").select("id, buying_price").eq("id", prodA.id)).error);
      const maskedProducts = await staffAClient.rpc("get_business_products", { p_business_id: bizA.id });
      assert.equal(maskedProducts.error, null);
      assert.equal(maskedProducts.data[0].buying_price, null, "Cashier must see NULL buying_price");

      const ownerProducts = await ownerAClient.rpc("get_business_products", { p_business_id: bizA.id });
      assert.equal(ownerProducts.error, null);
      assert.equal(Number(ownerProducts.data[0].buying_price), 18000);

      // 3. Cross-tenant isolation (Owner B cannot read or mutate Business A)
      assert.equal(((await ownerBClient.from("products").select("id").eq("business_id", bizA.id)).data ?? []).length, 0);
      assert.ok((await ownerBClient.rpc("record_sale", {
        p_business_id: bizA.id,
        p_payment_method: "cash",
        p_items: [{ product_id: prodA.id, quantity: 1, unit: "Piece" }],
      })).error);

      // 4. Expired subscription denial on Business B
      assert.ok((await ownerBClient.rpc("record_expense", {
        p_business_id: bizB.id,
        p_category: "Utilities",
        p_amount: 5000,
        p_description: "Should be blocked due to expired subscription",
      })).error);

      // 5. Price tampering & invalid unit conversions rejected by record_sale
      assert.ok((await staffAClient.rpc("record_sale", {
        p_business_id: bizA.id,
        p_payment_method: "cash",
        p_items: [{ product_id: prodA.id, quantity: 1, unit: "Piece", unit_price: 1 }],
      })).error, "Tampered low unit_price must be rejected");

      assert.ok((await staffAClient.rpc("record_sale", {
        p_business_id: bizA.id,
        p_payment_method: "cash",
        p_items: [{ product_id: prodA.id, quantity: 1, unit: "Litre" }],
      })).error, "Unconfigured unit must be rejected");

      assert.ok((await staffAClient.rpc("record_sale", {
        p_business_id: bizA.id,
        p_payment_method: "cash",
        p_items: [{ product_id: prodA.id, quantity: 1.5, unit: "Piece" }],
      })).error, "Fractional indivisible unit must be rejected");

      // 6. Idempotent sale & stock consistency
      const idemKey = `sale-idem-${suffix}`;
      const sale1 = await staffAClient.rpc("record_sale", {
        p_business_id: bizA.id,
        p_payment_method: "cash",
        p_items: [{ product_id: prodA.id, quantity: 2, unit: "Piece" }],
        p_idempotency_key: idemKey,
      });
      assert.equal(sale1.error, null);
      assert.equal(Number(sale1.data.total_amount), 44000);

      const saleDup = await staffAClient.rpc("record_sale", {
        p_business_id: bizA.id,
        p_payment_method: "cash",
        p_items: [{ product_id: prodA.id, quantity: 2, unit: "Piece" }],
        p_idempotency_key: idemKey,
      });
      assert.equal(saleDup.error, null);
      assert.equal(saleDup.data.id, sale1.data.id);

      const { data: prodAfterSale } = await admin.from("products").select("quantity").eq("id", prodA.id).single();
      assert.equal(Number(prodAfterSale.quantity), 8);

      // 7. Concurrent stock operations cannot oversell (8 remaining; two concurrent 6-unit sales)
      const [race1, race2] = await Promise.all([
        staffAClient.rpc("record_sale", {
          p_business_id: bizA.id,
          p_payment_method: "cash",
          p_items: [{ product_id: prodA.id, quantity: 6, unit: "Piece" }],
          p_idempotency_key: `race-1-${suffix}`,
        }),
        staffAClient.rpc("record_sale", {
          p_business_id: bizA.id,
          p_payment_method: "cash",
          p_items: [{ product_id: prodA.id, quantity: 6, unit: "Piece" }],
          p_idempotency_key: `race-2-${suffix}`,
        }),
      ]);
      const successes = [race1, race2].filter((r) => !r.error);
      const failures = [race1, race2].filter((r) => Boolean(r.error));
      assert.equal(successes.length, 1, "Exactly one concurrent 6-unit sale should succeed");
      assert.equal(failures.length, 1, "Second concurrent 6-unit sale must fail to prevent overselling");

      const { data: prodAfterRace } = await admin.from("products").select("quantity").eq("id", prodA.id).single();
      assert.equal(Number(prodAfterRace.quantity), 2);

      // 8. Canonical record_stock_movement contract & idempotency
      const moveKey = `move-${suffix}`;
      const move1 = await ownerAClient.rpc("record_stock_movement", {
        p_business_id: bizA.id,
        p_product_id: prodA.id,
        p_quantity_change: 5,
        p_reason: "Supplier delivery",
        p_movement_type: "receive",
        p_idempotency_key: moveKey,
      });
      assert.equal(move1.error, null);
      assert.equal(move1.data.success, true);
      assert.equal(Number(move1.data.new_quantity), 7);
      assert.ok(move1.data.product && move1.data.movement);

      // 9. Expense authorization (staff lacks expenses.create; owner succeeds & deletes)
      assert.ok((await staffAClient.rpc("record_expense", {
        p_business_id: bizA.id,
        p_category: "Transport",
        p_amount: 3000,
        p_description: "Unauthorized staff expense",
      })).error);

      const exp1 = await ownerAClient.rpc("record_expense", {
        p_business_id: bizA.id,
        p_category: "Transport",
        p_amount: 3000,
        p_description: "Delivery fuel",
        p_idempotency_key: `exp-${suffix}`,
      });
      assert.equal(exp1.error, null);

      assert.ok((await staffAClient.rpc("delete_expense", {
        p_business_id: bizA.id,
        p_expense_id: exp1.data.id,
      })).error);

      const delExp = await ownerAClient.rpc("delete_expense", {
        p_business_id: bizA.id,
        p_expense_id: exp1.data.id,
      });
      assert.equal(delExp.error, null);

      // 10. Strict permission revocation (permissions = [] denies sales.create immediately)
      await admin
        .from("business_members")
        .update({ permissions: [] })
        .eq("business_id", bizA.id)
        .eq("user_id", staffA.id);

      assert.ok((await staffAClient.rpc("record_sale", {
        p_business_id: bizA.id,
        p_payment_method: "cash",
        p_items: [{ product_id: prodA.id, quantity: 1, unit: "Piece" }],
      })).error, "Revoking all permissions must immediately block record_sale without role fallback");

      // 11. Business onboarding protection (mismatched email rejected; pending cap enforced)
      assert.ok((await onboardingClient.rpc("create_business_with_owner", {
        p_business_name: `Spoof Shop ${suffix}`,
        p_full_name: "Test Owner",
        p_username: `spoof_${suffix}`,
        p_email: "someone-else@example.test",
      })).error, "Mismatched email must be rejected by create_business_with_owner");

      const onboard1 = await onboardingClient.rpc("create_business_with_owner", {
        p_business_name: `Valid Shop 1 ${suffix}`,
        p_full_name: "Real Owner",
        p_username: `owner_${suffix}`,
        p_email: onboardingUser.email,
      });
      assert.equal(onboard1.error, null);
      assert.equal(onboard1.data.status, "pending");

      const onboard2 = await onboardingClient.rpc("create_business_with_owner", {
        p_business_name: `Valid Shop 2 ${suffix}`,
        p_full_name: "Real Owner",
        p_username: `owner_${suffix}`,
        p_email: onboardingUser.email,
      });
      assert.equal(onboard2.error, null);

      // 3rd pending registration must be rejected by abuse cap (>= 2 pending)
      assert.ok((await onboardingClient.rpc("create_business_with_owner", {
        p_business_name: `Valid Shop 3 ${suffix}`,
        p_full_name: "Real Owner",
        p_username: `owner_${suffix}`,
        p_email: onboardingUser.email,
      })).error, "Pending business cap must reject 3rd concurrent pending registration");

      // 12. Platform admin RPCs denied to non-admins
      assert.ok((await ownerAClient.rpc("get_platform_businesses")).error);
      assert.ok((await ownerAClient.rpc("approve_business", { p_business_id: onboard1.data.id })).error);
    } finally {
      for (const uid of createdUsers) {
        await admin.auth.admin.deleteUser(uid);
      }
    }
  },
);
