-- =============================================================================
-- RwandaInventory: Part 2.7 — Forward-Only Hosted Production Reconciliation
-- File: supabase/migrations/20261213120000_part2_7_hosted_upgrade_reconciliation.sql
--
-- Purpose:
--   Reconciles the live hosted Supabase schema (project byosemkehkquaqqziwxv)
--   forward-only into full parity with the hardened Part 2.5 / Part 2.7 target
--   state WITHOUT replaying conflicting historical migrations 1-10, WITHOUT
--   dropping any business tables or existing columns (preserves profiles.phone
--   and private.platform_admin.singleton), WITHOUT deleting production data,
--   and WITHOUT using DROP ... CASCADE or altering cluster-wide roles.
--
-- Key reconciliations performed atomically:
--   1. Additive schema & nullability/default alignment (expenses.expense_date,
--      expenses.currency, expenses.idempotency_key, stock_movements.idempotency_key,
--      sale_items base/unit snapshot columns, private.platform_admin.active).
--   2. Timezone hygiene: standardizes all timestamptz column defaults to
--      pg_catalog.now() (removes 2-hour Kigali shift from timezone('utc', now())).
--   3. Adds idempotency unique indexes and safe NOT VALID integrity checks.
--   4. Drops all 36 legacy/conflicting hosted RLS policies that would otherwise
--      OR-bypass hardened policies (including broken packaging_configs tautology).
--   5. Drops return-type-conflicting and stale insecure function overloads
--      without CASCADE (record_sale 4-arg, record_expense 4-arg,
--      record_stock_movement 5-arg, old RETURNS businesses / TABLE RPCs, and
--      unused public.is_business_member / is_business_manager / check_business_access).
--   6. Revokes PUBLIC/anon/authenticated EXECUTE on public.rls_auto_enable() while
--      keeping the ensure_rls event trigger intact, and hardens hosted-only
--      private.protect_business_admin_fields() so service_role is not locked out.
--   7. Installs all 39 canonical hardened private.* and public.* functions with
--      strict least-privilege EXECUTE grants (zero anon SECURITY DEFINER RPCs).
--   8. Installs all 8 canonical triggers, exact table/column privilege lockdowns
--      (purchase-cost privacy, zero client TRUNCATE/REFERENCES/TRIGGER, zero
--      direct financial ledger or team writes), and all 31 canonical RLS policies.
-- =============================================================================

begin;

-- =============================================================================
-- 1. PRIVATE SCHEMA & ADDITIVE TABLE / COLUMN / DEFAULT RECONCILIATION
-- =============================================================================

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated, service_role;

-- 1.1 private.platform_admin: preserve hosted singleton column; add active flag
alter table private.platform_admin
  add column if not exists active boolean not null default true;
alter table private.platform_admin enable row level security;

-- 1.2 public.packaging_configs: preserve hosted PK (id) & unique (business_id, product_id)
alter table public.packaging_configs
  add column if not exists id uuid default pg_catalog.gen_random_uuid(),
  add column if not exists created_at timestamptz not null default pg_catalog.now();
update public.packaging_configs set id = pg_catalog.gen_random_uuid() where id is null;
alter table public.packaging_configs
  alter column id set not null,
  alter column base_unit set default 'Piece'::text,
  alter column factors set default '{"Piece": 1}'::jsonb,
  alter column updated_at set default pg_catalog.now();
create unique index if not exists packaging_configs_id_uidx on public.packaging_configs (id);

-- 1.3 public.sale_items: additive immutable unit/cost snapshot columns & safe defaults
alter table public.sale_items
  add column if not exists base_unit text,
  add column if not exists unit_factor numeric not null default 1,
  add column if not exists base_quantity numeric,
  add column if not exists base_buying_price numeric,
  add column if not exists base_selling_price numeric;
update public.sale_items set subtotal = coalesce(total_price, 0) where subtotal is null;
alter table public.sale_items
  alter column quantity set default 0,
  alter column unit set default 'Piece'::text,
  alter column unit_price set default 0,
  alter column total_price set default 0,
  alter column subtotal set default 0,
  alter column subtotal set not null,
  alter column created_at set default pg_catalog.now();

-- 1.4 public.sales: ensure idempotency_key + unique index + timezone-safe default
alter table public.sales
  add column if not exists reference text,
  add column if not exists idempotency_key text;
alter table public.sales
  alter column created_at set default pg_catalog.now();
create unique index if not exists sales_business_idempotency_key_uidx
  on public.sales (business_id, idempotency_key)
  where idempotency_key is not null and pg_catalog.btrim(idempotency_key) <> '';

-- 1.5 public.stock_movements: ensure idempotency_key + unique index + defaults
alter table public.stock_movements
  add column if not exists idempotency_key text;
alter table public.stock_movements
  alter column movement_type set default 'receive'::text,
  alter column quantity set default 0,
  alter column created_at set default pg_catalog.now();
create unique index if not exists stock_movements_business_idempotency_key_uidx
  on public.stock_movements (business_id, idempotency_key)
  where idempotency_key is not null and pg_catalog.btrim(idempotency_key) <> '';

-- 1.6 public.expenses: additive expense_date, currency, idempotency_key & safe defaults
alter table public.expenses
  add column if not exists expense_date date default (pg_catalog.timezone('utc', pg_catalog.now()))::date,
  add column if not exists currency text not null default 'RWF'::text,
  add column if not exists idempotency_key text;
update public.expenses set description = '' where description is null;
update public.expenses set expense_date = (pg_catalog.timezone('utc', created_at))::date where expense_date is null;
alter table public.expenses
  alter column category set default 'Other'::text,
  alter column amount set default 0,
  alter column description set default ''::text,
  alter column description set not null,
  alter column created_at set default pg_catalog.now();
create unique index if not exists expenses_business_idempotency_key_uidx
  on public.expenses (business_id, idempotency_key)
  where idempotency_key is not null and pg_catalog.btrim(idempotency_key) <> '';

-- 1.7 public.products, public.businesses, public.business_members, public.profiles, public.marketplace_listings
alter table public.products
  alter column package_unit set default 'Piece'::text,
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

alter table public.businesses
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

update public.business_members
  set status = case when coalesce(active, true) then 'active' else 'inactive' end
  where status is null;
update public.business_members
  set updated_at = coalesce(created_at, pg_catalog.now())
  where updated_at is null;
alter table public.business_members
  alter column status set default 'active'::text,
  alter column status set not null,
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now(),
  alter column updated_at set not null;

-- Preserves hosted public.profiles.phone column intact while normalizing NOT NULL flags
update public.profiles set permissions = '[]'::jsonb where permissions is null;
update public.profiles set active = true where active is null;
update public.profiles set status = 'active' where status is null;
update public.profiles set is_platform_admin = false where is_platform_admin is null;
alter table public.profiles
  alter column permissions set default '[]'::jsonb,
  alter column permissions set not null,
  alter column active set default true,
  alter column active set not null,
  alter column status set default 'active'::text,
  alter column status set not null,
  alter column is_platform_admin set default false,
  alter column is_platform_admin set not null,
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

alter table public.marketplace_listings
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

-- =============================================================================
-- 2. SAFE NOT VALID INTEGRITY CHECK CONSTRAINTS
-- =============================================================================

do $chk$
begin
  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'businesses_non_empty_name_chk' and conrelid = 'public.businesses'::regclass) then
    alter table public.businesses add constraint businesses_non_empty_name_chk
      check (char_length(btrim(name)) >= 1 and char_length(btrim(name)) <= 120) not valid;
  end if;

  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'products_non_negative_quantity_chk' and conrelid = 'public.products'::regclass) then
    alter table public.products add constraint products_non_negative_quantity_chk
      check (quantity >= 0::numeric) not valid;
  end if;

  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'products_non_negative_prices_chk' and conrelid = 'public.products'::regclass) then
    alter table public.products add constraint products_non_negative_prices_chk
      check (buying_price >= 0::numeric and selling_price >= 0::numeric and units_per_package > 0::numeric) not valid;
  end if;

  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'products_finite_bounds_chk' and conrelid = 'public.products'::regclass) then
    alter table public.products add constraint products_finite_bounds_chk
      check (
        quantity >= 0::numeric and quantity <= 1000000000::numeric
        and buying_price >= 0::numeric and buying_price <= '1000000000000'::bigint::numeric
        and selling_price >= 0::numeric and selling_price <= '1000000000000'::bigint::numeric
        and units_per_package > 0::numeric and units_per_package <= 1000000::numeric
      ) not valid;
  end if;

  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'sales_non_negative_total_chk' and conrelid = 'public.sales'::regclass) then
    alter table public.sales add constraint sales_non_negative_total_chk
      check (total_amount >= 0::numeric) not valid;
  end if;

  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'sale_items_valid_amounts_chk' and conrelid = 'public.sale_items'::regclass) then
    alter table public.sale_items add constraint sale_items_valid_amounts_chk
      check (quantity > 0::numeric and unit_price >= 0::numeric and buying_price >= 0::numeric and total_price >= 0::numeric) not valid;
  end if;

  if not exists (select 1 from pg_catalog.pg_constraint where conname = 'expenses_positive_amount_chk' and conrelid = 'public.expenses'::regclass) then
    alter table public.expenses add constraint expenses_positive_amount_chk
      check (amount > 0::numeric) not valid;
  end if;
end;
$chk$;

-- =============================================================================
-- 3. DROP ALL LEGACY / CONFLICTING RLS POLICIES (BEFORE DROPPING OLD HELPERS)
-- =============================================================================

drop policy if exists "business_members_delete_policy" on public."business_members";
drop policy if exists "business_members_insert_policy" on public."business_members";
drop policy if exists "business_members_owner_manage" on public."business_members";
drop policy if exists "business_members_select_policy" on public."business_members";
drop policy if exists "business_members_tenant_select" on public."business_members";
drop policy if exists "business_members_update_policy" on public."business_members";
drop policy if exists "Managers can add business members" on public."business_members";
drop policy if exists "Managers can remove business members" on public."business_members";
drop policy if exists "Managers can update business members" on public."business_members";
drop policy if exists "Members can view business members" on public."business_members";
drop policy if exists "Authenticated users can create businesses" on public."businesses";
drop policy if exists "businesses_member_select" on public."businesses";
drop policy if exists "businesses_owner_update" on public."businesses";
drop policy if exists "businesses_select_policy" on public."businesses";
drop policy if exists "businesses_update_policy" on public."businesses";
drop policy if exists "Users can view their businesses" on public."businesses";
drop policy if exists "expenses_select_authorized" on public."expenses";
drop policy if exists "expenses_tenant_delete" on public."expenses";
drop policy if exists "expenses_tenant_insert" on public."expenses";
drop policy if exists "expenses_tenant_select" on public."expenses";
drop policy if exists "Buyers can start eligible listing conversations" on public."marketplace_conversations";
drop policy if exists "Conversation participants can read conversations" on public."marketplace_conversations";
drop policy if exists "Eligible listing media is public" on public."marketplace_listing_media";
drop policy if exists "Owners can delete their listing media" on public."marketplace_listing_media";
drop policy if exists "Owners can read their listing media" on public."marketplace_listing_media";
drop policy if exists "marketplace_listings_owner_delete" on public."marketplace_listings";
drop policy if exists "marketplace_listings_owner_insert" on public."marketplace_listings";
drop policy if exists "marketplace_listings_owner_select" on public."marketplace_listings";
drop policy if exists "marketplace_listings_owner_update" on public."marketplace_listings";
drop policy if exists "marketplace_listings_public_select" on public."marketplace_listings";
drop policy if exists "Conversation participants can read messages" on public."marketplace_messages";
drop policy if exists "marketplace_messages_participant_update" on public."marketplace_messages";
drop policy if exists "Participants can send their own messages" on public."marketplace_messages";
drop policy if exists "packaging_configs_delete_policy" on public."packaging_configs";
drop policy if exists "packaging_configs_insert_policy" on public."packaging_configs";
drop policy if exists "packaging_configs_select_policy" on public."packaging_configs";
drop policy if exists "packaging_configs_tenant_delete" on public."packaging_configs";
drop policy if exists "packaging_configs_tenant_insert" on public."packaging_configs";
drop policy if exists "packaging_configs_tenant_select" on public."packaging_configs";
drop policy if exists "packaging_configs_tenant_update" on public."packaging_configs";
drop policy if exists "packaging_configs_tenant_write" on public."packaging_configs";
drop policy if exists "packaging_configs_update_policy" on public."packaging_configs";
drop policy if exists "products_delete_authorized" on public."products";
drop policy if exists "products_insert_authorized" on public."products";
drop policy if exists "products_select_member" on public."products";
drop policy if exists "products_tenant_delete" on public."products";
drop policy if exists "products_tenant_insert" on public."products";
drop policy if exists "products_tenant_select" on public."products";
drop policy if exists "products_tenant_update" on public."products";
drop policy if exists "products_update_authorized" on public."products";
drop policy if exists "profiles_insert_policy" on public."profiles";
drop policy if exists "profiles_select_policy" on public."profiles";
drop policy if exists "profiles_self_insert" on public."profiles";
drop policy if exists "profiles_self_or_member_select" on public."profiles";
drop policy if exists "profiles_self_update" on public."profiles";
drop policy if exists "profiles_update_policy" on public."profiles";
drop policy if exists "Users can create their profile" on public."profiles";
drop policy if exists "Users can update their profile" on public."profiles";
drop policy if exists "Users can view their profile" on public."profiles";
drop policy if exists "sale_items_select_authorized" on public."sale_items";
drop policy if exists "sale_items_tenant_insert" on public."sale_items";
drop policy if exists "sale_items_tenant_select" on public."sale_items";
drop policy if exists "sales_select_authorized" on public."sales";
drop policy if exists "sales_tenant_insert" on public."sales";
drop policy if exists "sales_tenant_select" on public."sales";
drop policy if exists "stock_movements_select_history" on public."stock_movements";
drop policy if exists "stock_movements_tenant_insert" on public."stock_movements";
drop policy if exists "stock_movements_tenant_select" on public."stock_movements";
drop policy if exists "Owners can read their private listing media objects" on storage."objects";
drop policy if exists "Published listing media objects are readable" on storage."objects";

-- =============================================================================
-- 4. DROP CONFLICTING / STALE / UNUSED FUNCTION SIGNATURES (NO CASCADE)
-- =============================================================================

-- 4.1 Functions whose return type changed between hosted and Part 2.5
drop function if exists public.get_business_stock(uuid);
drop function if exists public.create_business_with_owner(text, text, text, text, text, text);
drop function if exists public.approve_business(uuid, integer);
drop function if exists public.reject_business(uuid);
drop function if exists public.suspend_business(uuid);
drop function if exists public.reactivate_business(uuid, integer);

-- 4.2 Legacy insecure / ambiguous overloads superseded by idempotent signatures
drop function if exists public.record_sale(uuid, text, text, jsonb);
drop function if exists public.record_expense(uuid, text, numeric, text);
drop function if exists public.record_stock_movement(uuid, uuid, numeric, text, text);

-- 4.3 Unused legacy SECURITY DEFINER helpers (policies referencing them were dropped above)
drop function if exists public.is_business_member(uuid);
drop function if exists public.is_business_manager(uuid);
drop function if exists public.check_business_access(uuid);
drop function if exists private.get_business_role(uuid);

-- 4.4 Harden public.rls_auto_enable() if present (keep ensure_rls event trigger working)
do $rls_ev$
begin
  if pg_catalog.to_regprocedure('public.rls_auto_enable()') is not null then
    revoke all on function public.rls_auto_enable() from public, anon, authenticated;
  end if;
end;
$rls_ev$;

-- 4.5 Harden hosted-only trigger functions if present (never lock out service_role/postgres)
do $hosted_tr$
begin
  if pg_catalog.to_regprocedure('private.protect_business_admin_fields()') is not null then
    execute $fn$
      create or replace function private.protect_business_admin_fields()
      returns trigger
      language plpgsql
      security definer
      set search_path to ''
      as $body$
      begin
        if session_user in ('postgres', 'supabase_admin')
           or current_user = 'service_role'
           or private.is_platform_admin() then
          return new;
        end if;

        if new.status is distinct from old.status
           or new.payment_status is distinct from old.payment_status
           or new.plan is distinct from old.plan
           or new.subscription_start_date is distinct from old.subscription_start_date
           or new.subscription_end_date is distinct from old.subscription_end_date then
          raise exception 'Only the platform administrator can change business approval or subscription fields'
            using errcode = '42501';
        end if;

        return new;
      end;
      $body$;
    $fn$;
    revoke all on function private.protect_business_admin_fields() from public, anon, authenticated;
  end if;

  if pg_catalog.to_regprocedure('private.set_business_updated_at()') is not null then
    revoke all on function private.set_business_updated_at() from public, anon, authenticated;
  end if;

  if pg_catalog.to_regprocedure('private.set_profile_updated_at()') is not null then
    revoke all on function private.set_profile_updated_at() from public, anon, authenticated;
  end if;
end;
$hosted_tr$;

-- =============================================================================
-- 5. INSTALL ALL 39 CANONICAL HARDENED FUNCTIONS & LEAST-PRIVILEGE GRANTS
-- =============================================================================

CREATE OR REPLACE FUNCTION private.is_platform_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
        select
          (select auth.uid()) is not null
          and exists (
            select 1
            from private.platform_admin as pa
            where pa.user_id = (select auth.uid())
              and coalesce(pa.active, true) is true
          );
      $function$;
revoke all on function private."is_platform_admin"() from public, anon, authenticated, service_role;
grant execute on function private."is_platform_admin"() to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.business_is_active(p_business_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select
    p_business_id is not null
    and exists (
      select 1
      from public.businesses as b
      where b.id = p_business_id
        and b.status = 'active'
        and b.payment_status = 'paid'
        and (
          b.subscription_end_date is null
          or b.subscription_end_date > pg_catalog.now()
        )
    );
$function$;
revoke all on function private."business_is_active"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."business_is_active"(p_business_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.is_business_member(p_business_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select
    (select auth.uid()) is not null
    and p_business_id is not null
    and exists (
      select 1
      from public.business_members as bm
      where bm.business_id = p_business_id
        and bm.user_id = (select auth.uid())
        and coalesce(bm.active, true) is true
        and coalesce(bm.status, 'active') = 'active'
    );
$function$;
revoke all on function private."is_business_member"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."is_business_member"(p_business_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.user_is_active_business_member(p_business_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select private.is_business_member(p_business_id);
$function$;
revoke all on function private."user_is_active_business_member"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."user_is_active_business_member"(p_business_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.is_business_owner(p_business_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select
    (select auth.uid()) is not null
    and p_business_id is not null
    and exists (
      select 1
      from public.business_members as bm
      where bm.business_id = p_business_id
        and bm.user_id = (select auth.uid())
        and bm.role = 'owner'
        and coalesce(bm.active, true) is true
        and coalesce(bm.status, 'active') = 'active'
    );
$function$;
revoke all on function private."is_business_owner"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."is_business_owner"(p_business_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.has_business_permission(p_business_id uuid, p_permission text)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_role text;
  v_perms jsonb;
begin
  if v_uid is null or p_business_id is null or p_permission is null then
    return false;
  end if;

  select
    bm.role,
    pg_catalog.to_jsonb(bm.permissions)
  into v_role, v_perms
  from public.business_members as bm
  where bm.business_id = p_business_id
    and bm.user_id = v_uid
    and coalesce(bm.active, true) is true
    and coalesce(bm.status, 'active') = 'active'
  limit 1;

  if v_role is null then
    return false;
  end if;

  if v_role = 'owner' then
    return true;
  end if;

  if v_perms is not null and pg_catalog.jsonb_typeof(v_perms) = 'array' then
    return v_perms ? p_permission;
  end if;

  -- Fail closed when permissions is null or malformed.
  return false;
end;
$function$;
revoke all on function private."has_business_permission"(p_business_id uuid, p_permission text) from public, anon, authenticated, service_role;
grant execute on function private."has_business_permission"(p_business_id uuid, p_permission text) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.user_has_business_permission(p_business_id uuid, p_permission text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select private.has_business_permission(p_business_id, p_permission);
$function$;
revoke all on function private."user_has_business_permission"(p_business_id uuid, p_permission text) from public, anon, authenticated, service_role;
grant execute on function private."user_has_business_permission"(p_business_id uuid, p_permission text) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.can_view_buying_price(p_business_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select
    private.is_business_owner(p_business_id)
    or private.has_business_permission(p_business_id, 'reports.view')
    or private.has_business_permission(p_business_id, 'products.edit')
    or private.has_business_permission(p_business_id, 'products.create');
$function$;
revoke all on function private."can_view_buying_price"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."can_view_buying_price"(p_business_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.marketplace_owner_can_manage(p_business_id uuid, p_seller_name text DEFAULT NULL::text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select
    (select auth.uid()) is not null
    and p_business_id is not null
    and private.is_business_owner(p_business_id)
    and private.business_is_active(p_business_id);
$function$;
revoke all on function private."marketplace_owner_can_manage"(p_business_id uuid, p_seller_name text) from public, anon, authenticated, service_role;
grant execute on function private."marketplace_owner_can_manage"(p_business_id uuid, p_seller_name text) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.marketplace_listing_is_eligible(p_listing_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select exists (
    select 1
    from public.marketplace_listings as listing
    where listing.id = p_listing_id
      and listing.is_published is true
      and private.business_is_active(listing.business_id)
  );
$function$;
revoke all on function private."marketplace_listing_is_eligible"(p_listing_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."marketplace_listing_is_eligible"(p_listing_id uuid) to anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.marketplace_conversation_participant(p_conversation_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select exists (
    select 1
    from public.marketplace_conversations as conversation
    where conversation.id = p_conversation_id
      and (
        conversation.buyer_user_id = (select auth.uid())
        or (
          private.is_business_owner(conversation.seller_business_id)
          and private.business_is_active(conversation.seller_business_id)
        )
      )
  );
$function$;
revoke all on function private."marketplace_conversation_participant"(p_conversation_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."marketplace_conversation_participant"(p_conversation_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.marketplace_can_start_conversation(p_listing_id uuid, p_buyer_user_id uuid, p_seller_business_id uuid, p_seller_user_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select
    (select auth.uid()) is not null
    and p_buyer_user_id = (select auth.uid())
    and p_buyer_user_id <> p_seller_user_id
    and not exists (
      select 1
      from public.business_members as buyer_owner
      where buyer_owner.business_id = p_seller_business_id
        and buyer_owner.user_id = p_buyer_user_id
        and buyer_owner.role = 'owner'
        and coalesce(buyer_owner.active, true) is true
        and coalesce(buyer_owner.status, 'active') = 'active'
    )
    and exists (
      select 1
      from public.marketplace_listings as listing
      join public.business_members as seller
        on seller.business_id = listing.business_id
      where listing.id = p_listing_id
        and listing.business_id = p_seller_business_id
        and listing.is_published is true
        and private.business_is_active(listing.business_id)
        and seller.user_id = p_seller_user_id
        and seller.role = 'owner'
        and coalesce(seller.active, true) is true
        and coalesce(seller.status, 'active') = 'active'
    );
$function$;
revoke all on function private."marketplace_can_start_conversation"(p_listing_id uuid, p_buyer_user_id uuid, p_seller_business_id uuid, p_seller_user_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."marketplace_can_start_conversation"(p_listing_id uuid, p_buyer_user_id uuid, p_seller_business_id uuid, p_seller_user_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.marketplace_media_is_public(p_object_path text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select exists (
    select 1
    from public.marketplace_listing_media as media
    join public.marketplace_listings as listing
      on listing.id = media.listing_id
    where media.object_path = p_object_path
      and listing.is_published is true
      and private.business_is_active(listing.business_id)
  );
$function$;
revoke all on function private."marketplace_media_is_public"(p_object_path text) from public, anon, authenticated, service_role;
grant execute on function private."marketplace_media_is_public"(p_object_path text) to anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.marketplace_media_owner_can_manage(p_object_path text)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select exists (
    select 1
    from public.marketplace_listing_media as media
    where media.object_path = p_object_path
      and private.marketplace_owner_can_manage(media.business_id, null)
  );
$function$;
revoke all on function private."marketplace_media_owner_can_manage"(p_object_path text) from public, anon, authenticated, service_role;
grant execute on function private."marketplace_media_owner_can_manage"(p_object_path text) to authenticated, service_role;

CREATE OR REPLACE FUNCTION private.marketplace_message_can_be_marked_read(p_message_id uuid, p_conversation_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET row_security TO 'off'
AS $function$
  select exists (
    select 1
    from public.marketplace_messages as message
    join public.marketplace_conversations as conversation
      on conversation.id = message.conversation_id
    where message.id = p_message_id
      and message.conversation_id = p_conversation_id
      and message.sender_user_id <> (select auth.uid())
      and (select private.marketplace_conversation_participant(
        conversation.id
      ))
  );
$function$;
revoke all on function private."marketplace_message_can_be_marked_read"(p_message_id uuid, p_conversation_id uuid) from public, anon, authenticated, service_role;
grant execute on function private."marketplace_message_can_be_marked_read"(p_message_id uuid, p_conversation_id uuid) to authenticated;

CREATE OR REPLACE FUNCTION private.enforce_marketplace_media_limits()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET row_security TO 'off'
AS $function$
declare
  existing_photos integer;
  existing_videos integer;
begin
  perform 1
  from public.marketplace_listings
  where id = new.listing_id
    and business_id = new.business_id
  for update;

  if not found then
    raise exception 'Listing is unavailable for media';
  end if;

  select
    count(*) filter (where media_kind = 'photo'),
    count(*) filter (where media_kind = 'video')
  into existing_photos, existing_videos
  from public.marketplace_listing_media
  where listing_id = new.listing_id;

  if new.media_kind = 'photo'
     and (new.byte_size > 8388608 or existing_photos >= 5) then
    raise exception 'Listing photo count or size limit exceeded';
  end if;

  if new.media_kind = 'video'
     and (new.byte_size > 41943040 or existing_videos >= 1) then
    raise exception 'Listing video count or size limit exceeded';
  end if;

  return new;
end;
$function$;
revoke all on function private."enforce_marketplace_media_limits"() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.marketplace_touch_conversation()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET row_security TO 'off'
AS $function$
begin
  update public.marketplace_conversations
  set last_message_at = new.created_at
  where id = new.conversation_id;
  return new;
end;
$function$;
revoke all on function private."marketplace_touch_conversation"() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.propagate_business_name_to_listings()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
begin
  if new.name is distinct from old.name then
    update public.marketplace_listings
    set seller_business_name = pg_catalog.btrim(new.name)
    where business_id = new.id;
  end if;
  return new;
end;
$function$;
revoke all on function private."propagate_business_name_to_listings"() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.protect_business_member_fields()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if private.is_platform_admin() then
    return new;
  end if;

  if new.business_id is distinct from old.business_id then
    raise exception 'Cannot modify business_id of a business member';
  end if;

  if new.user_id is distinct from old.user_id then
    raise exception 'Cannot modify user_id of a business member';
  end if;

  if old.role = 'owner' and new.role <> 'owner' then
    raise exception 'Cannot demote the business owner';
  end if;

  if old.role <> 'owner' and new.role = 'owner' then
    raise exception 'Cannot promote a member to owner';
  end if;

  return new;
end;
$function$;
revoke all on function private."protect_business_member_fields"() from public, anon, authenticated, service_role;
grant execute on function private."protect_business_member_fields"() to service_role;

CREATE OR REPLACE FUNCTION private.protect_product_quantity_and_identity()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_allow_stock_mutation text := pg_catalog.current_setting('rwandainventory.allow_stock_mutation', true);
  v_role text := pg_catalog.current_setting('role', true);
begin
  if new.id is distinct from old.id then
    raise exception 'Cannot modify product id.' using errcode = '42501';
  end if;

  if new.business_id is distinct from old.business_id then
    raise exception 'Cannot move a product to another business.' using errcode = '42501';
  end if;

  if new.created_at is distinct from old.created_at then
    raise exception 'Cannot modify product created_at.' using errcode = '42501';
  end if;

  if new.unit is distinct from old.unit then
    raise exception 'Base unit cannot be changed after product creation.' using errcode = '42501';
  end if;

  if new.quantity is distinct from old.quantity then
    if coalesce(v_allow_stock_mutation, '') <> 'true'
       and coalesce(v_role, '') <> 'service_role'
       and session_user not in ('postgres', 'supabase_admin') then
      raise exception 'Direct updates to products.quantity are not allowed. Use record_stock_movement or record_sale.'
        using errcode = '42501';
    end if;
  end if;

  if new.quantity is null or new.quantity < 0 or new.quantity > 1000000000 then
    raise exception 'Product quantity must be a valid non-negative number.' using errcode = '22023';
  end if;

  if new.buying_price is null or new.buying_price < 0 or new.buying_price > 1000000000000 then
    raise exception 'Product buying_price must be a valid non-negative number.' using errcode = '22023';
  end if;

  if new.selling_price is null or new.selling_price < 0 or new.selling_price > 1000000000000 then
    raise exception 'Product selling_price must be a valid non-negative number.' using errcode = '22023';
  end if;

  if new.units_per_package is null or new.units_per_package <= 0 or new.units_per_package > 1000000 then
    raise exception 'Product units_per_package must be a valid positive number.' using errcode = '22023';
  end if;

  new.updated_at := pg_catalog.now();
  return new;
end;
$function$;
revoke all on function private."protect_product_quantity_and_identity"() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.set_marketplace_listing_updated_at()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  new.updated_at := pg_catalog.now();
  return new;
end;
$function$;
revoke all on function private."set_marketplace_listing_updated_at"() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.sync_business_member_status()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if tg_op = 'INSERT' then
    if new.active is null then
      new.active := (coalesce(new.status, 'active') = 'active');
    end if;
    if new.status is null or pg_catalog.btrim(new.status) = '' then
      new.status := case when new.active then 'active' else 'inactive' end;
    end if;
  elsif tg_op = 'UPDATE' then
    if new.active is distinct from old.active then
      new.status := case when new.active then 'active' else 'inactive' end;
    elsif new.status is distinct from old.status then
      new.active := (new.status = 'active');
    end if;
  end if;
  new.updated_at := pg_catalog.now();
  return new;
end;
$function$;
revoke all on function private."sync_business_member_status"() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.sync_marketplace_listing_seller_name()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_business_name text;
begin
  if tg_op = 'UPDATE' and new.business_id is distinct from old.business_id then
    raise exception 'Listing business_id cannot be reassigned.' using errcode = '42501';
  end if;

  select pg_catalog.btrim(b.name)
  into v_business_name
  from public.businesses as b
  where b.id = new.business_id;

  if v_business_name is null or v_business_name = '' then
    raise exception 'Associated business not found.' using errcode = '23503';
  end if;

  new.seller_business_name := v_business_name;
  return new;
end;
$function$;
revoke all on function private."sync_marketplace_listing_seller_name"() from public, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.approve_business(p_business_id uuid, p_subscription_days integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_business public.businesses%rowtype;
  v_days integer := least(greatest(coalesce(p_subscription_days, 30), 1), 3650);
  v_now timestamptz := pg_catalog.now();
begin
  if not private.is_platform_admin() then
    raise exception 'Only platform administrators can approve businesses.' using errcode = '42501';
  end if;

  update public.businesses
  set
    status = 'active',
    payment_status = 'paid',
    subscription_start_date = v_now,
    subscription_end_date = v_now + pg_catalog.make_interval(days => v_days),
    updated_at = v_now
  where id = p_business_id
  returning * into v_business;

  if v_business.id is null then
    raise exception 'Business not found.' using errcode = 'P0002';
  end if;

  return pg_catalog.to_jsonb(v_business);
end;
$function$;
revoke all on function public."approve_business"(p_business_id uuid, p_subscription_days integer) from public, anon, authenticated, service_role;
grant execute on function public."approve_business"(p_business_id uuid, p_subscription_days integer) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.create_business_with_owner(p_business_name text, p_full_name text, p_username text, p_email text, p_phone text DEFAULT NULL::text, p_address text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_auth_email text;
  v_clean_business_name text := pg_catalog.btrim(coalesce(p_business_name, ''));
  v_clean_full_name text := pg_catalog.btrim(coalesce(p_full_name, ''));
  v_clean_username text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_username, '')));
  v_clean_email text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_email, '')));
  v_clean_phone text := nullif(pg_catalog.btrim(coalesce(p_phone, '')), '');
  v_clean_address text := nullif(pg_catalog.btrim(coalesce(p_address, '')), '');
  v_existing_profile public.profiles%rowtype;
  v_pending_count integer;
  v_recent_count integer;
  v_business public.businesses%rowtype;
  v_now timestamptz := pg_catalog.now();
  v_all_permissions jsonb := jsonb_build_array(
    'dashboard.view',
    'products.view', 'products.create', 'products.edit', 'products.delete',
    'stock.view', 'stock.receive', 'stock.adjust', 'stock.history',
    'sales.view', 'sales.create', 'sales.history',
    'reports.view',
    'expenses.view', 'expenses.create', 'expenses.delete',
    'accounts.view', 'accounts.create', 'accounts.manage',
    'settings.manage'
  );
begin
  if v_uid is null then
    raise exception 'Authentication is required to register a business.' using errcode = '42501';
  end if;

  if private.is_platform_admin() then
    raise exception 'Platform administrator accounts cannot self-register tenant businesses.'
      using errcode = '42501';
  end if;

  -- Authoritative email from auth.users
  select pg_catalog.lower(pg_catalog.btrim(coalesce(u.email, '')))
  into v_auth_email
  from auth.users as u
  where u.id = v_uid;

  if v_auth_email is null or v_auth_email = '' then
    raise exception 'Your authentication account must have a verified email address.'
      using errcode = '42501';
  end if;

  if v_clean_email <> '' and v_clean_email <> v_auth_email then
    raise exception 'Registration email must match the authenticated account.'
      using errcode = '42501';
  end if;

  -- Strict input validation
  if pg_catalog.char_length(v_clean_business_name) < 2
     or pg_catalog.char_length(v_clean_business_name) > 120 then
    raise exception 'Business name must be between 2 and 120 characters.' using errcode = '22023';
  end if;

  if pg_catalog.char_length(v_clean_full_name) < 2
     or pg_catalog.char_length(v_clean_full_name) > 120 then
    raise exception 'Full name must be between 2 and 120 characters.' using errcode = '22023';
  end if;

  if v_clean_username !~ '^[a-z0-9._-]{3,32}$' then
    raise exception 'Username must be 3-32 characters using lowercase letters, numbers, dots, underscores, or hyphens.'
      using errcode = '22023';
  end if;

  if v_clean_phone is not null and pg_catalog.char_length(v_clean_phone) > 30 then
    raise exception 'Phone number must be 30 characters or fewer.' using errcode = '22023';
  end if;

  if v_clean_address is not null and pg_catalog.char_length(v_clean_address) > 200 then
    raise exception 'Address must be 200 characters or fewer.' using errcode = '22023';
  end if;

  -- Serialize concurrent registration calls from the same user
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('create_business:' || v_uid::text, 0)
  );

  -- Prevent deactivated profiles from registering or reactivating themselves
  select *
  into v_existing_profile
  from public.profiles
  where id = v_uid;

  if found and (coalesce(v_existing_profile.active, true) is false or coalesce(v_existing_profile.status, 'active') <> 'active') then
    raise exception 'Your account is inactive and cannot register a business.'
      using errcode = '42501';
  end if;

  -- Prevent username hijacking across users
  if exists (
    select 1
    from public.profiles as p
    where pg_catalog.lower(coalesce(p.username, '')) = v_clean_username
      and p.id <> v_uid
  ) then
    raise exception 'That username is already in use.' using errcode = '23505';
  end if;

  -- Abuse & duplicate submission protection (multi-business preserved for legitimate owners)
  select count(*)
  into v_pending_count
  from public.business_members as bm
  join public.businesses as b
    on b.id = bm.business_id
  where bm.user_id = v_uid
    and bm.role = 'owner'
    and b.status = 'pending';

  if v_pending_count >= 2 then
    raise exception 'You already have pending business registrations awaiting approval.'
      using errcode = '42501';
  end if;

  select count(*)
  into v_recent_count
  from public.business_members as bm
  join public.businesses as b
    on b.id = bm.business_id
  where bm.user_id = v_uid
    and bm.role = 'owner'
    and b.created_at > (v_now - interval '24 hours');

  if v_recent_count >= 3 then
    raise exception 'Business registration limit reached. Please try again later.'
      using errcode = '42501';
  end if;

  if exists (
    select 1
    from public.business_members as bm
    join public.businesses as b
      on b.id = bm.business_id
    where bm.user_id = v_uid
      and bm.role = 'owner'
      and pg_catalog.lower(pg_catalog.btrim(b.name)) = pg_catalog.lower(v_clean_business_name)
      and b.created_at > (v_now - interval '10 minutes')
  ) then
    raise exception 'A business registration with this name was just submitted.'
      using errcode = '23505';
  end if;

  -- Create business in pending approval state
  insert into public.businesses (
    name,
    phone,
    address,
    currency,
    status,
    payment_status,
    plan,
    created_at,
    updated_at
  ) values (
    v_clean_business_name,
    v_clean_phone,
    v_clean_address,
    'RWF',
    'pending',
    'pending',
    'Basic',
    v_now,
    v_now
  )
  returning * into v_business;

  -- Create profile if missing; if already present, NEVER overwrite privileged fields
  -- (is_platform_admin, role, permissions, active, status, email, or existing business_id).
  if v_existing_profile.id is null then
    insert into public.profiles (
      id,
      name,
      full_name,
      username,
      email,
      role,
      permissions,
      business_id,
      active,
      status,
      is_platform_admin,
      created_at,
      updated_at
    ) values (
      v_uid,
      v_clean_full_name,
      v_clean_full_name,
      v_clean_username,
      v_auth_email,
      'owner',
      v_all_permissions,
      v_business.id,
      true,
      'active',
      false,
      v_now,
      v_now
    );
  else
    update public.profiles
    set
      name = coalesce(nullif(pg_catalog.btrim(coalesce(name, '')), ''), v_clean_full_name),
      full_name = coalesce(nullif(pg_catalog.btrim(coalesce(full_name, '')), ''), v_clean_full_name),
      username = coalesce(nullif(pg_catalog.btrim(coalesce(username, '')), ''), v_clean_username),
      business_id = coalesce(business_id, v_business.id),
      updated_at = v_now
    where id = v_uid;
  end if;

  -- Create initial owner membership for the newly created business
  insert into public.business_members (
    business_id,
    user_id,
    role,
    status,
    active,
    permissions,
    created_at,
    updated_at
  ) values (
    v_business.id,
    v_uid,
    'owner',
    'active',
    true,
    v_all_permissions,
    v_now,
    v_now
  );

  return pg_catalog.to_jsonb(v_business);
end;
$function$;
revoke all on function public."create_business_with_owner"(p_business_name text, p_full_name text, p_username text, p_email text, p_phone text, p_address text) from public, anon, authenticated, service_role;
grant execute on function public."create_business_with_owner"(p_business_name text, p_full_name text, p_username text, p_email text, p_phone text, p_address text) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.delete_expense(p_business_id uuid, p_expense_id uuid)
 RETURNS expenses
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_user_id uuid := (select auth.uid());
  v_expense public.expenses%rowtype;
begin
  if v_user_id is null then
    raise exception 'You must be authenticated.' using errcode = '42501';
  end if;

  if private.is_platform_admin() then
    raise exception 'The platform administrator cannot delete business expenses.'
      using errcode = '42501';
  end if;

  if not private.is_business_member(p_business_id) then
    raise exception 'You do not belong to this business.' using errcode = '42501';
  end if;

  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active or its subscription has expired.'
      using errcode = '42501';
  end if;

  if not private.has_business_permission(p_business_id, 'expenses.delete') then
    raise exception 'You do not have permission to delete expenses.' using errcode = '42501';
  end if;

  select *
  into v_expense
  from public.expenses
  where id = p_expense_id
    and business_id = p_business_id
  for update;

  if not found then
    raise exception 'Expense not found.' using errcode = 'P0002';
  end if;

  delete from public.expenses
  where id = p_expense_id
    and business_id = p_business_id;

  return v_expense;
end;
$function$;
revoke all on function public."delete_expense"(p_business_id uuid, p_expense_id uuid) from public, anon, authenticated, service_role;
grant execute on function public."delete_expense"(p_business_id uuid, p_expense_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_business_products(p_business_id uuid)
 RETURNS TABLE(id uuid, business_id uuid, name text, barcode text, category text, quantity numeric, unit text, package_unit text, units_per_package numeric, buying_price numeric, selling_price numeric, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_can_view_cost boolean;
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  if not private.is_business_member(p_business_id) then
    raise exception 'Unauthorized access to business products.' using errcode = '42501';
  end if;

  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active or its subscription has expired.'
      using errcode = '42501';
  end if;

  if not (
    private.is_business_owner(p_business_id)
    or private.has_business_permission(p_business_id, 'products.view')
    or private.has_business_permission(p_business_id, 'stock.view')
    or private.has_business_permission(p_business_id, 'sales.view')
    or private.has_business_permission(p_business_id, 'reports.view')
    or private.has_business_permission(p_business_id, 'settings.manage')
  ) then
    raise exception 'You do not have permission to view products.' using errcode = '42501';
  end if;

  v_can_view_cost := private.can_view_buying_price(p_business_id);

  return query
  select
    p.id,
    p.business_id,
    p.name,
    p.barcode,
    p.category,
    p.quantity,
    p.unit,
    p.package_unit,
    p.units_per_package,
    case when v_can_view_cost then p.buying_price else null end as buying_price,
    p.selling_price,
    p.created_at,
    p.updated_at
  from public.products as p
  where p.business_id = p_business_id
  order by p.created_at desc;
end;
$function$;
revoke all on function public."get_business_products"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function public."get_business_products"(p_business_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_business_sale_items(p_business_id uuid, p_sale_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS TABLE(id uuid, sale_id uuid, business_id uuid, product_id uuid, product_name text, unit text, quantity numeric, unit_price numeric, buying_price numeric, total_price numeric, subtotal numeric, base_unit text, unit_factor numeric, base_quantity numeric, base_buying_price numeric, base_selling_price numeric, created_at timestamp with time zone)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_can_view_cost boolean;
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  if not private.is_business_member(p_business_id) then
    raise exception 'Unauthorized access to sale items.' using errcode = '42501';
  end if;

  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active or its subscription has expired.'
      using errcode = '42501';
  end if;

  if not (
    private.is_business_owner(p_business_id)
    or private.has_business_permission(p_business_id, 'sales.view')
    or private.has_business_permission(p_business_id, 'sales.history')
    or private.has_business_permission(p_business_id, 'reports.view')
    or private.has_business_permission(p_business_id, 'expenses.view')
  ) then
    raise exception 'You do not have permission to view sale items.' using errcode = '42501';
  end if;

  v_can_view_cost := private.can_view_buying_price(p_business_id);

  return query
  select
    si.id,
    si.sale_id,
    s.business_id,
    si.product_id,
    si.product_name,
    si.unit,
    si.quantity,
    si.unit_price,
    case when v_can_view_cost then si.buying_price else null end as buying_price,
    si.total_price,
    si.subtotal,
    si.base_unit,
    si.unit_factor,
    si.base_quantity,
    case when v_can_view_cost then si.base_buying_price else null end as base_buying_price,
    si.base_selling_price,
    si.created_at
  from public.sale_items as si
  join public.sales as s
    on s.id = si.sale_id
  where s.business_id = p_business_id
    and (p_sale_ids is null or si.sale_id = any(p_sale_ids))
  order by si.created_at asc;
end;
$function$;
revoke all on function public."get_business_sale_items"(p_business_id uuid, p_sale_ids uuid[]) from public, anon, authenticated, service_role;
grant execute on function public."get_business_sale_items"(p_business_id uuid, p_sale_ids uuid[]) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_business_stock(p_business_id uuid)
 RETURNS SETOF products
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_can_view_cost boolean;
  v_row public.products%rowtype;
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active or its subscription has expired.'
      using errcode = '42501';
  end if;

  if not (
    private.is_business_owner(p_business_id)
    or private.has_business_permission(p_business_id, 'stock.view')
    or private.has_business_permission(p_business_id, 'products.view')
  ) then
    raise exception 'Unauthorized access to business stock.' using errcode = '42501';
  end if;

  v_can_view_cost := private.can_view_buying_price(p_business_id);

  for v_row in
    select *
    from public.products
    where business_id = p_business_id
    order by created_at desc
  loop
    if not v_can_view_cost then
      v_row.buying_price := null;
    end if;
    return next v_row;
  end loop;
end;
$function$;
revoke all on function public."get_business_stock"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function public."get_business_stock"(p_business_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_marketplace_conversation_participant_label(p_conversation_id uuid)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.marketplace_conversations%rowtype;
  v_label text;
begin
  if v_uid is null or p_conversation_id is null then
    return null;
  end if;

  if not private.marketplace_conversation_participant(p_conversation_id) then
    raise exception 'Conversation not found or access denied.' using errcode = '42501';
  end if;

  select *
  into v_conv
  from public.marketplace_conversations
  where id = p_conversation_id;

  if v_conv.buyer_user_id = v_uid then
    select pg_catalog.btrim(b.name)
    into v_label
    from public.businesses as b
    where b.id = v_conv.seller_business_id;
    return coalesce(nullif(v_label, ''), 'Seller');
  else
    select coalesce(
      nullif(pg_catalog.btrim(p.full_name), ''),
      nullif(pg_catalog.btrim(p.name), ''),
      nullif(pg_catalog.btrim(p.username), '')
    )
    into v_label
    from public.profiles as p
    where p.id = v_conv.buyer_user_id;
    return coalesce(v_label, 'Marketplace Buyer');
  end if;
end;
$function$;
revoke all on function public."get_marketplace_conversation_participant_label"(p_conversation_id uuid) from public, anon, authenticated, service_role;
grant execute on function public."get_marketplace_conversation_participant_label"(p_conversation_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_platform_businesses()
 RETURNS SETOF businesses
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
begin
  if not private.is_platform_admin() then
    raise exception 'Only platform administrators can list all businesses.' using errcode = '42501';
  end if;

  return query
  select *
  from public.businesses
  order by created_at desc;
end;
$function$;
revoke all on function public."get_platform_businesses"() from public, anon, authenticated, service_role;
grant execute on function public."get_platform_businesses"() to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.is_current_platform_admin()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
  select coalesce(private.is_platform_admin(), false);
$function$;
revoke all on function public."is_current_platform_admin"() from public, anon, authenticated, service_role;
grant execute on function public."is_current_platform_admin"() to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.reactivate_business(p_business_id uuid, p_subscription_days integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_business public.businesses%rowtype;
  v_days integer := least(greatest(coalesce(p_subscription_days, 30), 1), 3650);
  v_now timestamptz := pg_catalog.now();
begin
  if not private.is_platform_admin() then
    raise exception 'Only platform administrators can reactivate businesses.' using errcode = '42501';
  end if;

  update public.businesses
  set
    status = 'active',
    payment_status = 'paid',
    subscription_start_date = v_now,
    subscription_end_date = v_now + pg_catalog.make_interval(days => v_days),
    updated_at = v_now
  where id = p_business_id
  returning * into v_business;

  if v_business.id is null then
    raise exception 'Business not found.' using errcode = 'P0002';
  end if;

  return pg_catalog.to_jsonb(v_business);
end;
$function$;
revoke all on function public."reactivate_business"(p_business_id uuid, p_subscription_days integer) from public, anon, authenticated, service_role;
grant execute on function public."reactivate_business"(p_business_id uuid, p_subscription_days integer) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_expense(p_business_id uuid, p_category text, p_amount numeric, p_description text DEFAULT ''::text, p_expense_date date DEFAULT NULL::date, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_category text := coalesce(nullif(pg_catalog.btrim(coalesce(p_category, '')), ''), 'Other');
  v_description text := pg_catalog.btrim(coalesce(p_description, ''));
  v_idempotency_key text := nullif(pg_catalog.btrim(coalesce(p_idempotency_key, '')), '');
  v_now timestamptz := pg_catalog.now();
  v_expense_date date := coalesce(p_expense_date, (pg_catalog.timezone('utc', v_now))::date);
  v_currency text;
  v_existing public.expenses%rowtype;
  v_expense public.expenses%rowtype;
begin
  if v_uid is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  if private.is_platform_admin() then
    raise exception 'Platform administrators cannot record tenant business expenses.'
      using errcode = '42501';
  end if;

  if p_business_id is null then
    raise exception 'Business ID is required.' using errcode = '22023';
  end if;

  if not private.is_business_member(p_business_id) then
    raise exception 'You are not an active member of this business.' using errcode = '42501';
  end if;

  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active or its subscription has expired.'
      using errcode = '42501';
  end if;

  if not private.has_business_permission(p_business_id, 'expenses.create') then
    raise exception 'You do not have permission to record expenses.' using errcode = '42501';
  end if;

  if p_amount is null or p_amount <= 0 or p_amount > 1000000000000 then
    raise exception 'Expense amount must be a valid positive number.' using errcode = '22023';
  end if;

  if pg_catalog.char_length(v_category) > 60 then
    raise exception 'Expense category must be 60 characters or fewer.' using errcode = '22023';
  end if;

  if v_description = '' or pg_catalog.char_length(v_description) > 500 then
    raise exception 'Expense description is required and must be 500 characters or fewer.'
      using errcode = '22023';
  end if;

  if v_expense_date < date '2000-01-01'
     or v_expense_date > ((pg_catalog.timezone('utc', v_now))::date + 1) then
    raise exception 'Expense date is out of allowed range.' using errcode = '22023';
  end if;

  if v_idempotency_key is not null and pg_catalog.char_length(v_idempotency_key) > 128 then
    raise exception 'Invalid idempotency key.' using errcode = '22023';
  end if;

  if v_idempotency_key is not null then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('expense:' || p_business_id::text || ':' || v_idempotency_key, 0)
    );

    select *
    into v_existing
    from public.expenses
    where business_id = p_business_id
      and idempotency_key = v_idempotency_key
    limit 1;

    if v_existing.id is not null then
      return pg_catalog.to_jsonb(v_existing);
    end if;
  end if;

  select coalesce(nullif(pg_catalog.btrim(b.currency), ''), 'RWF')
  into v_currency
  from public.businesses as b
  where b.id = p_business_id;

  insert into public.expenses (
    business_id,
    user_id,
    category,
    amount,
    currency,
    description,
    expense_date,
    idempotency_key,
    created_at
  ) values (
    p_business_id,
    v_uid,
    v_category,
    pg_catalog.round(p_amount, 2),
    coalesce(v_currency, 'RWF'),
    v_description,
    v_expense_date,
    v_idempotency_key,
    v_now
  )
  returning * into v_expense;

  return pg_catalog.to_jsonb(v_expense);
end;
$function$;
revoke all on function public."record_expense"(p_business_id uuid, p_category text, p_amount numeric, p_description text, p_expense_date date, p_idempotency_key text) from public, anon, authenticated, service_role;
grant execute on function public."record_expense"(p_business_id uuid, p_category text, p_amount numeric, p_description text, p_expense_date date, p_idempotency_key text) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_sale(p_business_id uuid, p_payment_method text, p_customer_name text DEFAULT NULL::text, p_items jsonb DEFAULT '[]'::jsonb, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_uid uuid := (select auth.uid());
  v_payment_method text := pg_catalog.lower(pg_catalog.btrim(coalesce(p_payment_method, 'cash')));
  v_customer_name text := nullif(pg_catalog.btrim(coalesce(p_customer_name, '')), '');
  v_idempotency_key text := nullif(pg_catalog.btrim(coalesce(p_idempotency_key, '')), '');
  v_existing_sale public.sales%rowtype;
  v_sale public.sales%rowtype;
  v_item jsonb;
  v_product_ids uuid[];
  v_locked_count integer;
  v_product public.products%rowtype;
  v_factors jsonb;
  v_base_unit text;
  v_sold_unit text;
  v_qty numeric;
  v_factor numeric;
  v_base_qty numeric;
  v_expected_unit_price numeric;
  v_client_unit_price numeric;
  v_unit_price numeric;
  v_base_buying_price numeric;
  v_buying_price numeric;
  v_line_total numeric;
  v_total_amount numeric := 0;
  v_now timestamptz := pg_catalog.now();
begin
  -- 1. Authentication & Authorization
  if v_uid is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  if p_business_id is null then
    raise exception 'Business ID is required.' using errcode = '22023';
  end if;

  if not private.is_business_member(p_business_id) then
    raise exception 'You are not an active member of this business.' using errcode = '42501';
  end if;

  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active or its subscription has expired.'
      using errcode = '42501';
  end if;

  if not private.has_business_permission(p_business_id, 'sales.create') then
    raise exception 'You do not have permission to record sales.' using errcode = '42501';
  end if;

  -- 2. Input validation
  if v_payment_method not in ('cash', 'mobile_money', 'card', 'credit', 'bank_transfer', 'other') then
    raise exception 'Invalid payment method.' using errcode = '22023';
  end if;

  if v_customer_name is not null and pg_catalog.char_length(v_customer_name) > 120 then
    raise exception 'Customer name must be 120 characters or fewer.' using errcode = '22023';
  end if;

  if v_idempotency_key is not null and pg_catalog.char_length(v_idempotency_key) > 128 then
    raise exception 'Invalid idempotency key.' using errcode = '22023';
  end if;

  if p_items is null
     or pg_catalog.jsonb_typeof(p_items) <> 'array'
     or pg_catalog.jsonb_array_length(p_items) = 0 then
    raise exception 'At least one sale item is required.' using errcode = '22023';
  end if;

  if pg_catalog.jsonb_array_length(p_items) > 200 then
    raise exception 'A single sale cannot exceed 200 items.' using errcode = '22023';
  end if;

  -- 3. Idempotency protection (serialized per business + key)
  if v_idempotency_key is not null then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('sale:' || p_business_id::text || ':' || v_idempotency_key, 0)
    );

    select *
    into v_existing_sale
    from public.sales
    where business_id = p_business_id
      and idempotency_key = v_idempotency_key
    limit 1;

    if v_existing_sale.id is not null then
      return pg_catalog.to_jsonb(v_existing_sale);
    end if;
  end if;

  -- 4. Validate all product_ids and lock affected products in deterministic UUID order
  --    to prevent deadlocks and concurrent overselling.
  begin
    select pg_catalog.array_agg(distinct (elem ->> 'product_id')::uuid order by (elem ->> 'product_id')::uuid)
    into v_product_ids
    from pg_catalog.jsonb_array_elements(p_items) as elem;
  exception
    when invalid_text_representation then
      raise exception 'Each sale item must include a valid product_id UUID.' using errcode = '22023';
  end;

  if v_product_ids is null or pg_catalog.array_length(v_product_ids, 1) is null then
    raise exception 'Each sale item must include a valid product_id.' using errcode = '22023';
  end if;

  select count(*)
  into v_locked_count
  from (
    select p.id
    from public.products as p
    where p.business_id = p_business_id
      and p.id = any(v_product_ids)
    order by p.id asc
    for update
  ) as locked_rows;

  if v_locked_count <> pg_catalog.array_length(v_product_ids, 1) then
    raise exception 'One or more products were not found in this business inventory.'
      using errcode = '42501';
  end if;

  -- 5. Enable transaction-local stock mutation flag for the trigger
  perform pg_catalog.set_config('rwandainventory.allow_stock_mutation', 'true', true);

  -- 6. Create sale header
  insert into public.sales (
    business_id,
    user_id,
    total_amount,
    payment_method,
    customer_name,
    idempotency_key,
    created_at
  ) values (
    p_business_id,
    v_uid,
    0,
    v_payment_method,
    v_customer_name,
    v_idempotency_key,
    v_now
  )
  returning * into v_sale;

  -- 7. Process every item atomically with authoritative pricing & unit validation
  for v_item in
    select value from pg_catalog.jsonb_array_elements(p_items)
  loop
    select *
    into v_product
    from public.products
    where id = (v_item ->> 'product_id')::uuid
      and business_id = p_business_id;

    if v_product.id is null then
      raise exception 'Product not found in business inventory.' using errcode = '42501';
    end if;

    begin
      v_qty := (v_item ->> 'quantity')::numeric;
    exception
      when invalid_text_representation then
        raise exception 'Sale item quantity must be a valid number.' using errcode = '22023';
    end;

    if v_qty is null or v_qty <= 0 or v_qty > 1000000000 then
      raise exception 'Sale item quantity must be greater than zero.' using errcode = '22023';
    end if;

    v_sold_unit := coalesce(nullif(pg_catalog.btrim(v_item ->> 'unit'), ''), v_product.unit);

    -- Enforce indivisible units (matches app unitAllowsFraction: only Kg and Litre allow fractions)
    if v_sold_unit not in ('Kg', 'Litre') and v_qty <> pg_catalog.trunc(v_qty) then
      raise exception 'Fractional quantities are not allowed for unit "%".', v_sold_unit
        using errcode = '22023';
    end if;

    -- Strict unit conversion resolution (NEVER silently falls back to factor 1)
    v_factor := null;
    if v_sold_unit = v_product.unit then
      v_factor := 1;
    else
      select pc.base_unit, pc.factors
      into v_base_unit, v_factors
      from public.packaging_configs as pc
      where pc.business_id = p_business_id
        and pc.product_id = v_product.id;

      if v_factors is not null
         and v_base_unit = v_product.unit
         and (v_factors ? v_sold_unit) then
        begin
          if (v_factors ->> v_sold_unit)::numeric > 0 then
            v_factor := (v_factors ->> v_sold_unit)::numeric;
          end if;
        exception
          when invalid_text_representation then
            v_factor := null;
        end;
      end if;

      if v_factor is null
         and v_product.package_unit = v_sold_unit
         and coalesce(v_product.units_per_package, 0) > 0 then
        v_factor := v_product.units_per_package;
      end if;
    end if;

    if v_factor is null or v_factor <= 0 then
      raise exception 'Unit "%" is not configured for product "%".', v_sold_unit, v_product.name
        using errcode = '22023';
    end if;

    v_base_qty := pg_catalog.round(v_qty * v_factor, 6);
    if v_base_qty <= 0 then
      raise exception 'Calculated base quantity must be positive.' using errcode = '22023';
    end if;

    if coalesce(v_product.quantity, 0) < v_base_qty then
      raise exception 'Insufficient stock for % (available: % %, required: % %).',
        v_product.name, v_product.quantity, v_product.unit, v_base_qty, v_product.unit
        using errcode = 'P0001';
    end if;

    -- Authoritative server-side selling price (no discount/override feature exists in app)
    if v_product.selling_price is null or v_product.selling_price <= 0 then
      raise exception 'Product "%" does not have a valid selling price configured.', v_product.name
        using errcode = '22023';
    end if;

    v_expected_unit_price := pg_catalog.round(v_product.selling_price * v_factor, 2);

    -- If the client supplied unit_price, reject any tampered/negative/zero/mismatched value
    if (v_item ? 'unit_price') and (v_item ->> 'unit_price') is not null then
      begin
        v_client_unit_price := (v_item ->> 'unit_price')::numeric;
      exception
        when invalid_text_representation then
          raise exception 'Invalid unit_price supplied.' using errcode = '22023';
      end;

      if v_client_unit_price <= 0 then
        raise exception 'Unit price must be greater than zero.' using errcode = '22023';
      end if;

      if pg_catalog.abs(v_client_unit_price - v_expected_unit_price) > 0.01 then
        raise exception 'Unauthorized price override: unit price does not match the authorized product price.'
          using errcode = '42501';
      end if;
    end if;

    v_unit_price := v_expected_unit_price;
    v_base_buying_price := coalesce(v_product.buying_price, 0);
    v_buying_price := pg_catalog.round(v_base_buying_price * v_factor, 2);
    v_line_total := pg_catalog.round(v_qty * v_unit_price, 2);
    v_total_amount := pg_catalog.round(v_total_amount + v_line_total, 2);

    update public.products
    set
      quantity = coalesce(quantity, 0) - v_base_qty,
      updated_at = v_now
    where id = v_product.id
      and business_id = p_business_id;

    insert into public.sale_items (
      sale_id,
      business_id,
      product_id,
      product_name,
      unit,
      quantity,
      unit_price,
      buying_price,
      total_price,
      subtotal,
      base_unit,
      unit_factor,
      base_quantity,
      base_buying_price,
      base_selling_price,
      created_at
    ) values (
      v_sale.id,
      p_business_id,
      v_product.id,
      v_product.name,
      v_sold_unit,
      v_qty,
      v_unit_price,
      v_buying_price,
      v_line_total,
      v_line_total,
      v_product.unit,
      v_factor,
      v_base_qty,
      v_base_buying_price,
      v_product.selling_price,
      v_now
    );

    insert into public.stock_movements (
      business_id,
      product_id,
      user_id,
      movement_type,
      type,
      quantity,
      unit,
      base_quantity,
      unit_factor,
      reason,
      note,
      created_at
    ) values (
      p_business_id,
      v_product.id,
      v_uid,
      'sale',
      'sale',
      -v_base_qty,
      v_sold_unit,
      -v_base_qty,
      v_factor,
      pg_catalog.format('Sale: %s %s', v_qty, v_sold_unit),
      pg_catalog.format('Sale: %s %s', v_qty, v_sold_unit),
      v_now
    );
  end loop;

  update public.sales
  set total_amount = v_total_amount
  where id = v_sale.id
    and business_id = p_business_id
  returning * into v_sale;

  return pg_catalog.to_jsonb(v_sale);
end;
$function$;
revoke all on function public."record_sale"(p_business_id uuid, p_payment_method text, p_customer_name text, p_items jsonb, p_idempotency_key text) from public, anon, authenticated, service_role;
grant execute on function public."record_sale"(p_business_id uuid, p_payment_method text, p_customer_name text, p_items jsonb, p_idempotency_key text) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_stock_movement(p_business_id uuid, p_product_id uuid, p_quantity_change numeric, p_reason text DEFAULT ''::text, p_movement_type text DEFAULT 'receive'::text, p_idempotency_key text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_user_id uuid := (select auth.uid());
  v_reason text := pg_catalog.btrim(coalesce(p_reason, ''));
  v_idempotency_key text := nullif(pg_catalog.btrim(coalesce(p_idempotency_key, '')), '');
  v_type text;
  v_existing_movement public.stock_movements%rowtype;
  v_product public.products%rowtype;
  v_movement public.stock_movements%rowtype;
  v_new_quantity numeric;
  v_can_view_cost boolean;
  v_now timestamptz := pg_catalog.now();
begin
  if v_user_id is null then
    raise exception 'Not authenticated.' using errcode = '42501';
  end if;

  if p_business_id is null then
    raise exception 'Business ID is required.' using errcode = '22023';
  end if;

  if p_product_id is null then
    raise exception 'Product ID is required.' using errcode = '22023';
  end if;

  if not private.is_business_member(p_business_id) then
    raise exception 'You are not an active member of this business.' using errcode = '42501';
  end if;

  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active or its subscription has expired.'
      using errcode = '42501';
  end if;

  if pg_catalog.lower(pg_catalog.btrim(coalesce(p_movement_type, ''))) in ('receive', 'received') then
    v_type := 'receive';
  elsif pg_catalog.lower(pg_catalog.btrim(coalesce(p_movement_type, ''))) in ('adjustment', 'adjust') then
    v_type := 'adjustment';
  else
    raise exception 'Invalid stock movement type.' using errcode = '22023';
  end if;

  if v_type = 'receive' then
    if not private.has_business_permission(p_business_id, 'stock.receive') then
      raise exception 'You do not have permission to receive stock.' using errcode = '42501';
    end if;
  else
    if not private.has_business_permission(p_business_id, 'stock.adjust') then
      raise exception 'You do not have permission to adjust stock.' using errcode = '42501';
    end if;
  end if;

  if p_quantity_change is null or p_quantity_change = 0 or pg_catalog.abs(p_quantity_change) > 1000000000 then
    raise exception 'Quantity change must be a valid non-zero number.' using errcode = '22023';
  end if;

  if v_type = 'receive' and p_quantity_change <= 0 then
    raise exception 'Received quantity must be greater than zero.' using errcode = '22023';
  end if;

  if v_reason = '' then
    raise exception 'Reason is required.' using errcode = '22023';
  end if;

  if pg_catalog.char_length(v_reason) > 300 then
    raise exception 'Reason must be 300 characters or fewer.' using errcode = '22023';
  end if;

  if v_idempotency_key is not null and pg_catalog.char_length(v_idempotency_key) > 128 then
    raise exception 'Invalid idempotency key.' using errcode = '22023';
  end if;

  v_can_view_cost := private.can_view_buying_price(p_business_id);

  if v_idempotency_key is not null then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('stock_movement:' || p_business_id::text || ':' || v_idempotency_key, 0)
    );

    select *
    into v_existing_movement
    from public.stock_movements
    where business_id = p_business_id
      and idempotency_key = v_idempotency_key
    limit 1;

    if v_existing_movement.id is not null then
      select *
      into v_product
      from public.products
      where id = v_existing_movement.product_id
        and business_id = p_business_id;

      if not v_can_view_cost then
        v_product.buying_price := null;
      end if;

      return jsonb_build_object(
        'success', true,
        'new_quantity', v_product.quantity,
        'product', pg_catalog.to_jsonb(v_product),
        'movement', pg_catalog.to_jsonb(v_existing_movement)
      );
    end if;
  end if;

  select *
  into v_product
  from public.products
  where id = p_product_id
    and business_id = p_business_id
  for update;

  if not found then
    raise exception 'Product not found in this business.' using errcode = 'P0002';
  end if;

  -- Match record_sale() & packaging.ts unitAllowsFraction: only Kg and Litre allow fractions
  if v_product.unit not in ('Kg', 'Litre') and p_quantity_change <> pg_catalog.trunc(p_quantity_change) then
    raise exception 'Fractional stock quantities are not allowed for unit "%".', v_product.unit
      using errcode = '22023';
  end if;

  v_new_quantity := pg_catalog.round(coalesce(v_product.quantity, 0) + p_quantity_change, 6);

  if v_new_quantity < 0 then
    raise exception 'Stock quantity cannot be negative.' using errcode = 'P0001';
  end if;

  if v_new_quantity > 1000000000 then
    raise exception 'Stock quantity exceeds allowed limit.' using errcode = '22023';
  end if;

  perform pg_catalog.set_config('rwandainventory.allow_stock_mutation', 'true', true);

  update public.products
  set
    quantity = v_new_quantity,
    updated_at = v_now
  where id = p_product_id
    and business_id = p_business_id
  returning * into v_product;

  insert into public.stock_movements (
    business_id,
    product_id,
    user_id,
    movement_type,
    type,
    quantity,
    unit,
    base_quantity,
    unit_factor,
    reason,
    note,
    idempotency_key,
    created_at
  ) values (
    p_business_id,
    p_product_id,
    v_user_id,
    v_type,
    v_type,
    p_quantity_change,
    v_product.unit,
    p_quantity_change,
    1,
    v_reason,
    v_reason,
    v_idempotency_key,
    v_now
  )
  returning * into v_movement;

  if not v_can_view_cost then
    v_product.buying_price := null;
  end if;

  return jsonb_build_object(
    'success', true,
    'new_quantity', v_new_quantity,
    'product', pg_catalog.to_jsonb(v_product),
    'movement', pg_catalog.to_jsonb(v_movement)
  );
end;
$function$;
revoke all on function public."record_stock_movement"(p_business_id uuid, p_product_id uuid, p_quantity_change numeric, p_reason text, p_movement_type text, p_idempotency_key text) from public, anon, authenticated, service_role;
grant execute on function public."record_stock_movement"(p_business_id uuid, p_product_id uuid, p_quantity_change numeric, p_reason text, p_movement_type text, p_idempotency_key text) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.register_marketplace_media(p_id uuid, p_listing_id uuid, p_business_id uuid, p_object_path text, p_media_kind text, p_content_type text, p_byte_size bigint, p_sort_order integer)
 RETURNS marketplace_listing_media
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_listing_exists boolean;
  object_metadata jsonb;
  expected_extension text;
  expected_kind text;
  registered_media public.marketplace_listing_media%rowtype;
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  select exists (
    select 1
    from public.marketplace_listings
    where id = p_listing_id
      and business_id = p_business_id
  )
  into v_listing_exists;

  if not v_listing_exists
     or not (select private.marketplace_owner_can_manage(p_business_id, null)) then
    raise exception 'Only an active owner of an active, paid business can register listing media'
      using errcode = '42501';
  end if;

  if p_byte_size is null or p_byte_size <= 0 then
    raise exception 'Media byte size must be positive.' using errcode = '22023';
  end if;

  if p_sort_order is null or p_sort_order < 0 then
    raise exception 'Media sort order must be non-negative.' using errcode = '22023';
  end if;

  expected_extension := case p_content_type
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
    when 'image/webp' then 'webp'
    when 'video/mp4' then 'mp4'
    when 'video/webm' then 'webm'
    else null
  end;

  expected_kind := case p_content_type
    when 'image/jpeg' then 'photo'
    when 'image/png' then 'photo'
    when 'image/webp' then 'photo'
    when 'video/mp4' then 'video'
    when 'video/webm' then 'video'
    else null
  end;

  if expected_extension is null
     or expected_kind is null
     or p_media_kind <> expected_kind
     or p_object_path <> pg_catalog.format(
       '%s/%s/%s.%s',
       p_business_id,
       p_listing_id,
       p_id,
       expected_extension
     ) then
    raise exception 'Marketplace media path, kind, or content type is invalid.'
      using errcode = '22023';
  end if;

  select metadata
    into object_metadata
  from storage.objects
  where bucket_id = 'marketplace-media'
    and name = p_object_path;

  if object_metadata is null
     or object_metadata ->> 'mimetype' <> p_content_type
     or coalesce(object_metadata ->> 'size', '') !~ '^[0-9]+$'
     or (object_metadata ->> 'size')::bigint <> p_byte_size then
    raise exception 'Uploaded Marketplace media object metadata is inconsistent.'
      using errcode = '22023';
  end if;

  insert into public.marketplace_listing_media (
    id, listing_id, business_id, object_path, media_kind,
    content_type, byte_size, sort_order
  ) values (
    p_id, p_listing_id, p_business_id, p_object_path, p_media_kind,
    p_content_type, p_byte_size, p_sort_order
  ) returning * into registered_media;

  return registered_media;
end;
$function$;
revoke all on function public."register_marketplace_media"(p_id uuid, p_listing_id uuid, p_business_id uuid, p_object_path text, p_media_kind text, p_content_type text, p_byte_size bigint, p_sort_order integer) from public, anon, authenticated, service_role;
grant execute on function public."register_marketplace_media"(p_id uuid, p_listing_id uuid, p_business_id uuid, p_object_path text, p_media_kind text, p_content_type text, p_byte_size bigint, p_sort_order integer) to service_role, authenticated;

CREATE OR REPLACE FUNCTION public.reject_business(p_business_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_business public.businesses%rowtype;
  v_now timestamptz := pg_catalog.now();
begin
  if not private.is_platform_admin() then
    raise exception 'Only platform administrators can reject businesses.' using errcode = '42501';
  end if;

  update public.businesses
  set
    status = 'rejected',
    updated_at = v_now
  where id = p_business_id
  returning * into v_business;

  if v_business.id is null then
    raise exception 'Business not found.' using errcode = 'P0002';
  end if;

  return pg_catalog.to_jsonb(v_business);
end;
$function$;
revoke all on function public."reject_business"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function public."reject_business"(p_business_id uuid) to authenticated, service_role;

CREATE OR REPLACE FUNCTION public.suspend_business(p_business_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
 SET row_security TO 'off'
AS $function$
declare
  v_business public.businesses%rowtype;
  v_now timestamptz := pg_catalog.now();
begin
  if not private.is_platform_admin() then
    raise exception 'Only platform administrators can suspend businesses.' using errcode = '42501';
  end if;

  update public.businesses
  set
    status = 'suspended',
    updated_at = v_now
  where id = p_business_id
  returning * into v_business;

  if v_business.id is null then
    raise exception 'Business not found.' using errcode = 'P0002';
  end if;

  return pg_catalog.to_jsonb(v_business);
end;
$function$;
revoke all on function public."suspend_business"(p_business_id uuid) from public, anon, authenticated, service_role;
grant execute on function public."suspend_business"(p_business_id uuid) to authenticated, service_role;

-- =============================================================================
-- 6. INSTALL ALL 8 CANONICAL APPLICATION TRIGGERS
-- =============================================================================

set local search_path = public, pg_catalog;
drop trigger if exists "protect_business_member_fields_trigger" on public."business_members";
CREATE TRIGGER protect_business_member_fields_trigger BEFORE UPDATE ON business_members FOR EACH ROW EXECUTE FUNCTION private.protect_business_member_fields();
drop trigger if exists "sync_business_members_status_trigger" on public."business_members";
CREATE TRIGGER sync_business_members_status_trigger BEFORE INSERT OR UPDATE ON business_members FOR EACH ROW EXECUTE FUNCTION private.sync_business_member_status();
drop trigger if exists "propagate_business_name_to_listings_trigger" on public."businesses";
CREATE TRIGGER propagate_business_name_to_listings_trigger AFTER UPDATE OF name ON businesses FOR EACH ROW EXECUTE FUNCTION private.propagate_business_name_to_listings();
drop trigger if exists "enforce_marketplace_media_limits_before_insert" on public."marketplace_listing_media";
CREATE TRIGGER enforce_marketplace_media_limits_before_insert BEFORE INSERT ON marketplace_listing_media FOR EACH ROW EXECUTE FUNCTION private.enforce_marketplace_media_limits();
drop trigger if exists "set_marketplace_listings_updated_at" on public."marketplace_listings";
CREATE TRIGGER set_marketplace_listings_updated_at BEFORE UPDATE ON marketplace_listings FOR EACH ROW EXECUTE FUNCTION private.set_marketplace_listing_updated_at();
drop trigger if exists "sync_marketplace_listing_seller_name_trigger" on public."marketplace_listings";
CREATE TRIGGER sync_marketplace_listing_seller_name_trigger BEFORE INSERT OR UPDATE ON marketplace_listings FOR EACH ROW EXECUTE FUNCTION private.sync_marketplace_listing_seller_name();
drop trigger if exists "update_marketplace_conversation_activity" on public."marketplace_messages";
CREATE TRIGGER update_marketplace_conversation_activity AFTER INSERT ON marketplace_messages FOR EACH ROW EXECUTE FUNCTION private.marketplace_touch_conversation();
drop trigger if exists "protect_product_quantity_and_identity_trigger" on public."products";
CREATE TRIGGER protect_product_quantity_and_identity_trigger BEFORE UPDATE ON products FOR EACH ROW EXECUTE FUNCTION private.protect_product_quantity_and_identity();

-- =============================================================================
-- 7. TABLE-LEVEL & COLUMN-LEVEL PRIVILEGE LOCKDOWN (ALL 14 TABLES)
-- =============================================================================

-- 7.1 Revoke all table-level AND column-level privileges from public/anon/authenticated
--     on all 14 application tables so no stale grants (e.g. TRUNCATE, buying_price SELECT,
--     direct ledger writes) can survive from the hosted baseline.
do $priv_reset$
declare
  r record;
  c record;
begin
  for r in
    select schemaname, tablename
    from (values
      ('private', 'platform_admin'),
      ('public', 'businesses'),
      ('public', 'profiles'),
      ('public', 'business_members'),
      ('public', 'products'),
      ('public', 'packaging_configs'),
      ('public', 'stock_movements'),
      ('public', 'sales'),
      ('public', 'sale_items'),
      ('public', 'expenses'),
      ('public', 'marketplace_listings'),
      ('public', 'marketplace_listing_media'),
      ('public', 'marketplace_conversations'),
      ('public', 'marketplace_messages')
    ) as t(schemaname, tablename)
  loop
    execute pg_catalog.format(
      'revoke all on table %I.%I from public, anon, authenticated',
      r.schemaname, r.tablename
    );
    for c in
      select column_name
      from information_schema.columns
      where table_schema = r.schemaname
        and table_name = r.tablename
    loop
      execute pg_catalog.format(
        'revoke select (%I), insert (%I), update (%I), references (%I) on table %I.%I from public, anon, authenticated',
        c.column_name, c.column_name, c.column_name, c.column_name, r.schemaname, r.tablename
      );
    end loop;
  end loop;
end;
$priv_reset$;

-- 7.2 Re-grant exact least-privilege table & column access
grant select on table private.platform_admin to service_role;

grant select on table public.profiles to authenticated;
grant all on table public.profiles to service_role;

grant select on table public.businesses to authenticated;
grant update (name) on table public.businesses to authenticated;
grant all on table public.businesses to service_role;

grant select on table public.business_members to authenticated;
grant all on table public.business_members to service_role;

grant select, insert, update, delete on table public.packaging_configs to authenticated;
grant all on table public.packaging_configs to service_role;

-- Financial ledger tables: SELECT only for authenticated; all writes strictly via RPCs
grant select on table public.stock_movements to authenticated;
grant all on table public.stock_movements to service_role;
grant select on table public.sales to authenticated;
grant all on table public.sales to service_role;
grant select on table public.expenses to authenticated;
grant all on table public.expenses to service_role;

-- public.products: purchase-cost column privacy (no buying_price SELECT; no quantity/unit UPDATE)
grant select (
  id, business_id, name, barcode, category, quantity, unit,
  package_unit, units_per_package, selling_price, created_at, updated_at
) on table public.products to authenticated;
grant insert (
  business_id, name, barcode, category, quantity, unit,
  package_unit, units_per_package, buying_price, selling_price
) on table public.products to authenticated;
grant update (
  name, barcode, category, package_unit, units_per_package,
  buying_price, selling_price, updated_at
) on table public.products to authenticated;
grant delete on table public.products to authenticated;
grant all on table public.products to service_role;

-- public.sale_items: purchase-cost column privacy (no buying_price / base_buying_price SELECT)
grant select (
  id, sale_id, business_id, product_id, product_name, quantity, unit,
  unit_price, total_price, subtotal, base_unit, unit_factor,
  base_quantity, base_selling_price, created_at
) on table public.sale_items to authenticated;
grant all on table public.sale_items to service_role;

-- Marketplace tables: least-privilege column & table grants
grant select (
  id, business_id, seller_business_name, product_name, description,
  price_rwf, category, is_published, created_at, updated_at
) on table public.marketplace_listings to anon, authenticated;
grant insert (
  business_id, seller_business_name, product_name, description,
  price_rwf, category, is_published
) on table public.marketplace_listings to authenticated;
grant update (
  seller_business_name, product_name, description,
  price_rwf, category, is_published
) on table public.marketplace_listings to authenticated;
grant delete on table public.marketplace_listings to authenticated;
grant all on table public.marketplace_listings to service_role;

grant select (
  id, listing_id, business_id, object_path, media_kind,
  content_type, byte_size, sort_order, created_at
) on table public.marketplace_listing_media to anon, authenticated;
grant delete on table public.marketplace_listing_media to authenticated;
grant all on table public.marketplace_listing_media to service_role;

grant select on table public.marketplace_conversations to authenticated;
grant insert (listing_id, buyer_user_id, seller_business_id, seller_user_id) on table public.marketplace_conversations to authenticated;
grant all on table public.marketplace_conversations to service_role;

grant select on table public.marketplace_messages to authenticated;
grant insert (conversation_id, sender_user_id, body) on table public.marketplace_messages to authenticated;
grant update (read_at) on table public.marketplace_messages to authenticated;
grant all on table public.marketplace_messages to service_role;

-- =============================================================================
-- 8. INSTALL ALL 31 CANONICAL HARDENED RLS POLICIES (29 PUBLIC + 2 STORAGE)
-- =============================================================================

set local search_path = public, pg_catalog;
create policy "business_members_tenant_select" on public."business_members" as permissive for SELECT to authenticated
  using (((user_id = ( SELECT auth.uid() AS uid)) OR private.has_business_permission(business_id, 'accounts.view'::text) OR private.is_platform_admin()));
create policy "businesses_member_select" on public."businesses" as permissive for SELECT to authenticated
  using ((private.is_business_member(id) OR private.is_platform_admin()));
create policy "businesses_owner_update" on public."businesses" as permissive for UPDATE to authenticated
  using ((private.is_platform_admin() OR (private.business_is_active(id) AND private.has_business_permission(id, 'settings.manage'::text))))
  with check ((private.is_platform_admin() OR (private.business_is_active(id) AND private.has_business_permission(id, 'settings.manage'::text))));
create policy "expenses_tenant_select" on public."expenses" as permissive for SELECT to authenticated
  using ((private.business_is_active(business_id) AND private.is_business_member(business_id) AND (private.is_business_owner(business_id) OR private.has_business_permission(business_id, 'expenses.view'::text) OR private.has_business_permission(business_id, 'reports.view'::text))));
create policy "Buyers can start eligible listing conversations" on public."marketplace_conversations" as permissive for INSERT to authenticated
  with check (( SELECT private.marketplace_can_start_conversation(marketplace_conversations.listing_id, marketplace_conversations.buyer_user_id, marketplace_conversations.seller_business_id, marketplace_conversations.seller_user_id) AS marketplace_can_start_conversation));
create policy "Conversation participants can read conversations" on public."marketplace_conversations" as permissive for SELECT to authenticated
  using (((buyer_user_id = ( SELECT auth.uid() AS uid)) OR (private.is_business_owner(seller_business_id) AND private.business_is_active(seller_business_id))));
create policy "Eligible listing media is public" on public."marketplace_listing_media" as permissive for SELECT to anon,authenticated
  using (( SELECT private.marketplace_listing_is_eligible(marketplace_listing_media.listing_id) AS marketplace_listing_is_eligible));
create policy "Owners can delete their listing media" on public."marketplace_listing_media" as permissive for DELETE to authenticated
  using (( SELECT private.marketplace_owner_can_manage(marketplace_listing_media.business_id, NULL::text) AS marketplace_owner_can_manage));
create policy "Owners can read their listing media" on public."marketplace_listing_media" as permissive for SELECT to authenticated
  using (( SELECT private.marketplace_owner_can_manage(marketplace_listing_media.business_id, NULL::text) AS marketplace_owner_can_manage));
create policy "marketplace_listings_owner_delete" on public."marketplace_listings" as permissive for DELETE to authenticated
  using (( SELECT private.marketplace_owner_can_manage(marketplace_listings.business_id, NULL::text) AS marketplace_owner_can_manage));
create policy "marketplace_listings_owner_insert" on public."marketplace_listings" as permissive for INSERT to authenticated
  with check (( SELECT private.marketplace_owner_can_manage(marketplace_listings.business_id, NULL::text) AS marketplace_owner_can_manage));
create policy "marketplace_listings_owner_select" on public."marketplace_listings" as permissive for SELECT to authenticated
  using (( SELECT private.marketplace_owner_can_manage(marketplace_listings.business_id, NULL::text) AS marketplace_owner_can_manage));
create policy "marketplace_listings_owner_update" on public."marketplace_listings" as permissive for UPDATE to authenticated
  using (( SELECT private.marketplace_owner_can_manage(marketplace_listings.business_id, NULL::text) AS marketplace_owner_can_manage))
  with check (( SELECT private.marketplace_owner_can_manage(marketplace_listings.business_id, NULL::text) AS marketplace_owner_can_manage));
create policy "marketplace_listings_public_select" on public."marketplace_listings" as permissive for SELECT to anon,authenticated
  using (((is_published IS TRUE) AND ( SELECT private.marketplace_listing_is_eligible(marketplace_listings.id) AS marketplace_listing_is_eligible)));
create policy "Conversation participants can read messages" on public."marketplace_messages" as permissive for SELECT to authenticated
  using (( SELECT private.marketplace_conversation_participant(marketplace_messages.conversation_id) AS marketplace_conversation_participant));
create policy "Participants can send their own messages" on public."marketplace_messages" as permissive for INSERT to authenticated
  with check (((sender_user_id = ( SELECT auth.uid() AS uid)) AND ( SELECT private.marketplace_conversation_participant(marketplace_messages.conversation_id) AS marketplace_conversation_participant)));
create policy "marketplace_messages_participant_update" on public."marketplace_messages" as permissive for UPDATE to authenticated
  using (((read_at IS NULL) AND (sender_user_id <> ( SELECT auth.uid() AS uid)) AND ( SELECT private.marketplace_message_can_be_marked_read(marketplace_messages.id, marketplace_messages.conversation_id) AS marketplace_message_can_be_marked_read)))
  with check (((read_at IS NOT NULL) AND (sender_user_id <> ( SELECT auth.uid() AS uid)) AND ( SELECT private.marketplace_message_can_be_marked_read(marketplace_messages.id, marketplace_messages.conversation_id) AS marketplace_message_can_be_marked_read)));
create policy "packaging_configs_tenant_delete" on public."packaging_configs" as permissive for DELETE to authenticated
  using ((private.is_platform_admin() OR (private.business_is_active(business_id) AND (private.has_business_permission(business_id, 'settings.manage'::text) OR private.has_business_permission(business_id, 'products.delete'::text)))));
create policy "packaging_configs_tenant_insert" on public."packaging_configs" as permissive for INSERT to authenticated
  with check ((private.is_platform_admin() OR (private.business_is_active(business_id) AND (EXISTS ( SELECT 1
   FROM products p
  WHERE ((p.id = packaging_configs.product_id) AND (p.business_id = packaging_configs.business_id)))) AND (private.has_business_permission(business_id, 'settings.manage'::text) OR private.has_business_permission(business_id, 'products.edit'::text) OR private.has_business_permission(business_id, 'products.create'::text)))));
create policy "packaging_configs_tenant_select" on public."packaging_configs" as permissive for SELECT to authenticated
  using ((private.is_platform_admin() OR (private.business_is_active(business_id) AND private.is_business_member(business_id))));
create policy "packaging_configs_tenant_update" on public."packaging_configs" as permissive for UPDATE to authenticated
  using ((private.is_platform_admin() OR (private.business_is_active(business_id) AND (EXISTS ( SELECT 1
   FROM products p
  WHERE ((p.id = packaging_configs.product_id) AND (p.business_id = packaging_configs.business_id)))) AND (private.has_business_permission(business_id, 'settings.manage'::text) OR private.has_business_permission(business_id, 'products.edit'::text)))))
  with check ((private.is_platform_admin() OR (private.business_is_active(business_id) AND (EXISTS ( SELECT 1
   FROM products p
  WHERE ((p.id = packaging_configs.product_id) AND (p.business_id = packaging_configs.business_id)))) AND (private.has_business_permission(business_id, 'settings.manage'::text) OR private.has_business_permission(business_id, 'products.edit'::text)))));
create policy "products_tenant_delete" on public."products" as permissive for DELETE to authenticated
  using ((private.business_is_active(business_id) AND private.has_business_permission(business_id, 'products.delete'::text)));
create policy "products_tenant_insert" on public."products" as permissive for INSERT to authenticated
  with check ((private.business_is_active(business_id) AND private.has_business_permission(business_id, 'products.create'::text)));
create policy "products_tenant_select" on public."products" as permissive for SELECT to authenticated
  using ((private.business_is_active(business_id) AND private.is_business_member(business_id) AND (private.is_business_owner(business_id) OR private.has_business_permission(business_id, 'products.view'::text) OR private.has_business_permission(business_id, 'stock.view'::text) OR private.has_business_permission(business_id, 'sales.view'::text) OR private.has_business_permission(business_id, 'reports.view'::text) OR private.has_business_permission(business_id, 'settings.manage'::text))));
create policy "products_tenant_update" on public."products" as permissive for UPDATE to authenticated
  using ((private.business_is_active(business_id) AND private.has_business_permission(business_id, 'products.edit'::text)))
  with check ((private.business_is_active(business_id) AND private.has_business_permission(business_id, 'products.edit'::text)));
create policy "profiles_self_or_member_select" on public."profiles" as permissive for SELECT to authenticated
  using (((id = ( SELECT auth.uid() AS uid)) OR private.is_platform_admin() OR (EXISTS ( SELECT 1
   FROM business_members bm
  WHERE ((bm.user_id = profiles.id) AND private.has_business_permission(bm.business_id, 'accounts.view'::text))))));
create policy "sale_items_tenant_select" on public."sale_items" as permissive for SELECT to authenticated
  using ((EXISTS ( SELECT 1
   FROM sales s
  WHERE ((s.id = sale_items.sale_id) AND private.business_is_active(s.business_id) AND private.is_business_member(s.business_id) AND (private.is_business_owner(s.business_id) OR private.has_business_permission(s.business_id, 'sales.view'::text) OR private.has_business_permission(s.business_id, 'sales.history'::text) OR private.has_business_permission(s.business_id, 'reports.view'::text) OR private.has_business_permission(s.business_id, 'expenses.view'::text))))));
create policy "sales_tenant_select" on public."sales" as permissive for SELECT to authenticated
  using ((private.business_is_active(business_id) AND private.is_business_member(business_id) AND (private.is_business_owner(business_id) OR private.has_business_permission(business_id, 'sales.view'::text) OR private.has_business_permission(business_id, 'sales.history'::text) OR private.has_business_permission(business_id, 'reports.view'::text) OR private.has_business_permission(business_id, 'expenses.view'::text))));
create policy "stock_movements_tenant_select" on public."stock_movements" as permissive for SELECT to authenticated
  using ((private.business_is_active(business_id) AND private.is_business_member(business_id) AND (private.is_business_owner(business_id) OR private.has_business_permission(business_id, 'stock.history'::text) OR private.has_business_permission(business_id, 'stock.view'::text) OR private.has_business_permission(business_id, 'reports.view'::text))));
create policy "Owners can read their private listing media objects" on storage."objects" as permissive for SELECT to authenticated
  using (((bucket_id = 'marketplace-media'::text) AND ( SELECT private.marketplace_media_owner_can_manage(objects.name) AS marketplace_media_owner_can_manage)));
create policy "Published listing media objects are readable" on storage."objects" as permissive for SELECT to anon,authenticated
  using (((bucket_id = 'marketplace-media'::text) AND ( SELECT private.marketplace_media_is_public(objects.name) AS marketplace_media_is_public)));

commit;
