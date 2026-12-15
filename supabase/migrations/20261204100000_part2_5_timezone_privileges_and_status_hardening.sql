-- =============================================================================
-- RwandaInventory: Part 2.5 — Timezone Defaults, Table Privilege Hygiene,
--                  Numeric Finite Bounds & Operational Status Enforcement
-- File: supabase/migrations/20261204100000_part2_5_timezone_privileges_and_status_hardening.sql
--
-- Apply after 20261201120000_phase_a_part2_marketplace_and_storage_hardening.sql.
--
-- Repairs empirically discovered during Part 2.5 native PostgreSQL verification:
--   1. Timezone shift repair: Migrations 1-2 left DEFAULT timezone('utc', now())
--      on 15 timestamptz columns across 10 tables (including expenses.created_at,
--      which record_expense() relies on). Under Africa/Kigali (UTC+2), assigning
--      timestamp-without-time-zone back to timestamptz shifts stored timestamps
--      backwards by 7,200 seconds (2 hours). Standardizes all 15 defaults to
--      pg_catalog.now() while preserving expenses.expense_date as an explicit
--      UTC calendar date.
--   2. Privilege hardening:
--      - public.packaging_configs lacked REVOKE ALL / explicit GRANTs, leaving
--        anon and authenticated with TRUNCATE/REFERENCES/TRIGGER (and anon with
--        full table grants under Supabase default privileges).
--      - public.profiles, public.businesses, and public.business_members still
--        retained SELECT/REFERENCES/TRIGGER grants for anon and REFERENCES/TRIGGER
--        for authenticated.
--      - Drops dormant client write policies on public.business_members (writes
--        are server-only via /api/team-users or SECURITY DEFINER onboarding RPC).
--      - Enables RLS on private.platform_admin (zero client policies) and revokes
--        direct EXECUTE on trigger function private.protect_business_member_fields().
--      - Explicitly grants service_role on Marketplace tables so clean native
--        databases match Supabase privileges.
--   3. Consistent business-status & subscription enforcement on operational reads:
--      Aligns operational SELECT policies (products, packaging_configs,
--      stock_movements, sales, sale_items, expenses) and read RPCs
--      (get_business_products, get_business_sale_items) with get_business_stock(),
--      /api/team-users, and PermissionGuard by enforcing private.business_is_active().
--      Preserves businesses/profiles/business_members SELECT so status lock screens
--      and /subscription continue working for pending/suspended/expired accounts.
--   4. Inventory & numeric integrity:
--      - Enforces indivisible-unit integer validation in record_stock_movement()
--        (matching record_sale(): only Kg and Litre accept fractional quantities).
--      - Rejects NaN / Infinity numeric inputs on products and blank names on
--        businesses via safe NOT VALID constraints and trigger checks.
--   5. Runtime RPC & Marketplace anon RLS repairs (caught empirically on PG 19):
--      - approve_business() and reactivate_business() in Migration 8 called
--        pg_catalog.least(pg_catalog.greatest(...)), which crashes at runtime
--        with 42883 because LEAST/GREATEST are SQL syntax constructs, not
--        functions in pg_catalog. Replaces with standard SQL least(greatest(...)).
--      - marketplace_listings_public_select in Migration 9 called
--        private.business_is_active(business_id) directly for role `anon`, which
--        lacks EXECUTE on private.business_is_active(uuid) (42501 crash on
--        unauthenticated public Marketplace reads). Delegates to
--        private.marketplace_listing_is_eligible(id) (SECURITY DEFINER, already
--        granted to anon) so anon can read published listings of active businesses
--        without exposing private.business_is_active() directly to anon.
--      - "Conversation participants can read conversations" on
--        public.marketplace_conversations called STABLE function
--        private.marketplace_conversation_participant(id), which self-queried
--        public.marketplace_conversations under the calling statement's MVCC
--        snapshot and failed on INSERT ... RETURNING id (used by POST
--        /api/marketplace/conversations). Evaluates buyer_user_id and
--        seller_business_id directly on the candidate row instead.
-- =============================================================================

begin;

-- =============================================================================
-- 1. REPAIR ALL 15 TIMESTAMPTZ COLUMN DEFAULTS (REMOVE timezone('utc', now()))
-- =============================================================================

alter table public.businesses
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

alter table public.profiles
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

alter table public.business_members
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

alter table public.products
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

alter table public.packaging_configs
  alter column updated_at set default pg_catalog.now();

alter table public.stock_movements
  alter column created_at set default pg_catalog.now();

alter table public.sales
  alter column created_at set default pg_catalog.now();

alter table public.sale_items
  alter column created_at set default pg_catalog.now();

alter table public.expenses
  alter column created_at set default pg_catalog.now();

alter table public.marketplace_listings
  alter column created_at set default pg_catalog.now(),
  alter column updated_at set default pg_catalog.now();

-- =============================================================================
-- 2. LOCK DOWN TABLE/COLUMN PRIVILEGES & DEFENSE-IN-DEPTH RLS
-- =============================================================================

-- 2.1 public.packaging_configs: revoke ALL (incl. TRUNCATE) from public/anon/authenticated
revoke all on table public.packaging_configs from public, anon, authenticated;
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'packaging_configs'
  loop
    execute pg_catalog.format(
      'revoke select (%I), insert (%I), update (%I), references (%I) on table public.packaging_configs from public, anon, authenticated',
      col, col, col, col
    );
  end loop;
end;
$do$;

grant select, insert, update, delete on table public.packaging_configs to authenticated;
grant all on table public.packaging_configs to service_role;

-- 2.2 public.profiles: strip residual anon SELECT/REFERENCES/TRIGGER & authenticated REFERENCES/TRIGGER
revoke all on table public.profiles from public, anon, authenticated;
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles'
  loop
    execute pg_catalog.format(
      'revoke select (%I), insert (%I), update (%I), references (%I) on table public.profiles from public, anon, authenticated',
      col, col, col, col
    );
  end loop;
end;
$do$;

grant select on table public.profiles to authenticated;
grant all on table public.profiles to service_role;

-- 2.3 public.businesses: strip residual anon privileges; keep authenticated SELECT + UPDATE(name) only
revoke all on table public.businesses from public, anon, authenticated;
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'businesses'
  loop
    execute pg_catalog.format(
      'revoke select (%I), insert (%I), update (%I), references (%I) on table public.businesses from public, anon, authenticated',
      col, col, col, col
    );
  end loop;
end;
$do$;

grant select on table public.businesses to authenticated;
grant update (name) on table public.businesses to authenticated;
grant all on table public.businesses to service_role;

-- 2.4 public.business_members: strip residual anon privileges & drop dormant client write policies
revoke all on table public.business_members from public, anon, authenticated;
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'business_members'
  loop
    execute pg_catalog.format(
      'revoke select (%I), insert (%I), update (%I), references (%I) on table public.business_members from public, anon, authenticated',
      col, col, col, col
    );
  end loop;
end;
$do$;

grant select on table public.business_members to authenticated;
grant all on table public.business_members to service_role;

drop policy if exists business_members_tenant_insert on public.business_members;
drop policy if exists business_members_tenant_update on public.business_members;
drop policy if exists business_members_tenant_delete on public.business_members;

-- 2.5 Ensure explicit service_role grants on Marketplace tables
grant all on table public.marketplace_listings to service_role;
grant all on table public.marketplace_listing_media to service_role;
grant all on table public.marketplace_conversations to service_role;
grant all on table public.marketplace_messages to service_role;

-- 2.6 Defense-in-depth RLS on private.platform_admin & revoke trigger direct EXECUTE
alter table private.platform_admin enable row level security;
revoke all on table private.platform_admin from public, anon, authenticated;
grant select on table private.platform_admin to service_role;

revoke all on function private.protect_business_member_fields() from public, anon, authenticated;

-- =============================================================================
-- 3. SAFE NOT VALID CONSTRAINTS FOR NON-EMPTY BUSINESS NAMES & FINITE NUMERICS
-- =============================================================================
-- In PostgreSQL numeric ordering, 'NaN' > 'Infinity' > finite numbers, so finite
-- upper bounds reject both 'NaN' and 'Infinity' on INSERT and UPDATE.

do $constraints$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'businesses_non_empty_name_chk'
      and conrelid = 'public.businesses'::regclass
  ) then
    alter table public.businesses
      add constraint businesses_non_empty_name_chk
      check (pg_catalog.char_length(pg_catalog.btrim(name)) between 1 and 120) not valid;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'products_finite_bounds_chk'
      and conrelid = 'public.products'::regclass
  ) then
    alter table public.products
      add constraint products_finite_bounds_chk
      check (
        quantity >= 0 and quantity <= 1000000000
        and buying_price >= 0 and buying_price <= 1000000000000
        and selling_price >= 0 and selling_price <= 1000000000000
        and units_per_package > 0 and units_per_package <= 1000000
      ) not valid;
  end if;
end;
$constraints$;

create or replace function private.protect_product_quantity_and_identity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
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

revoke all on function private.protect_product_quantity_and_identity() from public, anon, authenticated;

-- =============================================================================
-- 4. ENFORCE ACTIVE BUSINESS & SUBSCRIPTION STATUS ON OPERATIONAL READS
-- =============================================================================
-- Businesses, profiles, and business_members remain readable to members so
-- / and /subscription lock screens work; operational tables and RPCs enforce
-- private.business_is_active() consistently across reads and writes.

drop policy if exists products_tenant_select on public.products;
create policy products_tenant_select
  on public.products
  for select to authenticated
  using (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'products.view')
      or private.has_business_permission(business_id, 'stock.view')
      or private.has_business_permission(business_id, 'sales.view')
      or private.has_business_permission(business_id, 'reports.view')
      or private.has_business_permission(business_id, 'settings.manage')
    )
  );

drop policy if exists packaging_configs_tenant_select on public.packaging_configs;
create policy packaging_configs_tenant_select
  on public.packaging_configs
  for select to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_member(business_id)
    )
  );

drop policy if exists stock_movements_tenant_select on public.stock_movements;
create policy stock_movements_tenant_select
  on public.stock_movements
  for select to authenticated
  using (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'stock.history')
      or private.has_business_permission(business_id, 'stock.view')
      or private.has_business_permission(business_id, 'reports.view')
    )
  );

drop policy if exists sales_tenant_select on public.sales;
create policy sales_tenant_select
  on public.sales
  for select to authenticated
  using (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'sales.view')
      or private.has_business_permission(business_id, 'sales.history')
      or private.has_business_permission(business_id, 'reports.view')
      or private.has_business_permission(business_id, 'expenses.view')
    )
  );

drop policy if exists sale_items_tenant_select on public.sale_items;
create policy sale_items_tenant_select
  on public.sale_items
  for select to authenticated
  using (
    exists (
      select 1
      from public.sales as s
      where s.id = sale_items.sale_id
        and private.business_is_active(s.business_id)
        and private.is_business_member(s.business_id)
        and (
          private.is_business_owner(s.business_id)
          or private.has_business_permission(s.business_id, 'sales.view')
          or private.has_business_permission(s.business_id, 'sales.history')
          or private.has_business_permission(s.business_id, 'reports.view')
          or private.has_business_permission(s.business_id, 'expenses.view')
        )
    )
  );

drop policy if exists expenses_tenant_select on public.expenses;
create policy expenses_tenant_select
  on public.expenses
  for select to authenticated
  using (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'expenses.view')
      or private.has_business_permission(business_id, 'reports.view')
    )
  );

create or replace function public.get_business_products(
  p_business_id uuid
)
returns table (
  id uuid,
  business_id uuid,
  name text,
  barcode text,
  category text,
  quantity numeric,
  unit text,
  package_unit text,
  units_per_package numeric,
  buying_price numeric,
  selling_price numeric,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.get_business_products(uuid) from public, anon;
grant execute on function public.get_business_products(uuid) to authenticated, service_role;

create or replace function public.get_business_sale_items(
  p_business_id uuid,
  p_sale_ids uuid[] default null
)
returns table (
  id uuid,
  sale_id uuid,
  business_id uuid,
  product_id uuid,
  product_name text,
  unit text,
  quantity numeric,
  unit_price numeric,
  buying_price numeric,
  total_price numeric,
  subtotal numeric,
  base_unit text,
  unit_factor numeric,
  base_quantity numeric,
  base_buying_price numeric,
  base_selling_price numeric,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.get_business_sale_items(uuid, uuid[]) from public, anon;
grant execute on function public.get_business_sale_items(uuid, uuid[]) to authenticated, service_role;

-- =============================================================================
-- 5. ENFORCE INDIVISIBLE-UNIT QUANTITIES IN record_stock_movement & EXPLICIT
--    pg_catalog.now() IN record_expense
-- =============================================================================

create or replace function public.record_stock_movement(
  p_business_id uuid,
  p_product_id uuid,
  p_quantity_change numeric,
  p_reason text default '',
  p_movement_type text default 'receive',
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.record_stock_movement(uuid, uuid, numeric, text, text, text) from public, anon;
grant execute on function public.record_stock_movement(uuid, uuid, numeric, text, text, text) to authenticated, service_role;

create or replace function public.record_expense(
  p_business_id uuid,
  p_category text,
  p_amount numeric,
  p_description text default '',
  p_expense_date date default null,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.record_expense(uuid, text, numeric, text, date, text) from public, anon;
grant execute on function public.record_expense(uuid, text, numeric, text, date, text) to authenticated, service_role;

-- =============================================================================
-- 6. RUNTIME REPAIRS: approve_business, reactivate_business & ANON MARKETPLACE
-- =============================================================================

create or replace function public.approve_business(
  p_business_id uuid,
  p_subscription_days integer default 30
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.approve_business(uuid, integer) from public, anon;
grant execute on function public.approve_business(uuid, integer) to authenticated, service_role;

create or replace function public.reactivate_business(
  p_business_id uuid,
  p_subscription_days integer default 30
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.reactivate_business(uuid, integer) from public, anon;
grant execute on function public.reactivate_business(uuid, integer) to authenticated, service_role;

-- Repair anon public Marketplace visibility without granting anon direct EXECUTE
-- on private.business_is_active(uuid).
drop policy if exists marketplace_listings_public_select on public.marketplace_listings;
create policy marketplace_listings_public_select
  on public.marketplace_listings
  for select to anon, authenticated
  using (
    is_published is true
    and (select private.marketplace_listing_is_eligible(id))
  );

-- Repair INSERT ... RETURNING id on public.marketplace_conversations:
-- Evaluating buyer_user_id and seller_business_id directly on the candidate row
-- avoids the MVCC snapshot visibility failure of self-querying inside a STABLE
-- SECURITY DEFINER helper during INSERT ... RETURNING.
drop policy if exists "Conversation participants can read conversations" on public.marketplace_conversations;
create policy "Conversation participants can read conversations"
  on public.marketplace_conversations
  for select to authenticated
  using (
    buyer_user_id = (select auth.uid())
    or (
      private.is_business_owner(seller_business_id)
      and private.business_is_active(seller_business_id)
    )
  );

commit;
