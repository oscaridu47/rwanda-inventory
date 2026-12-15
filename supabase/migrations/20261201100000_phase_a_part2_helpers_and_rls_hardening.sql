-- =============================================================================
-- RwandaInventory: Phase A, Part 2 — Private Helpers, Multi-Tenant RLS,
--                  Subscription Enforcement & Column-Level Financial Privacy
-- File: supabase/migrations/20261201100000_phase_a_part2_helpers_and_rls_hardening.sql
--
-- SAFETY GUARANTEES:
-- 1. Forward-only & non-destructive: preserves all 6 earlier migrations intact.
-- 2. Full idempotency: ADD COLUMN IF NOT EXISTS, CREATE OR REPLACE,
--    DROP POLICY IF EXISTS before CREATE POLICY.
-- 3. Never overwrites an existing live private.is_platform_admin() definition;
--    only creates it if absent (e.g. on a fresh local database).
-- =============================================================================

begin;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated, service_role;

-- =============================================================================
-- 1. ADDITIVE SCHEMA ALIGNMENT (packaging_configs, sale_items, sales,
--    stock_movements, expenses)
-- =============================================================================

-- 1.1 Ensure packaging_configs has id and created_at expected by app/lib/packaging.ts
alter table public.packaging_configs
  add column if not exists id uuid default pg_catalog.gen_random_uuid();
alter table public.packaging_configs
  add column if not exists created_at timestamptz not null default pg_catalog.now();

update public.packaging_configs
set id = pg_catalog.gen_random_uuid()
where id is null;

alter table public.packaging_configs
  alter column id set not null;

create unique index if not exists packaging_configs_id_uidx
  on public.packaging_configs (id);

-- 1.2 Ensure sale_items has immutable unit/cost snapshot columns
alter table public.sale_items
  add column if not exists base_unit text;
alter table public.sale_items
  add column if not exists unit_factor numeric not null default 1;
alter table public.sale_items
  add column if not exists base_quantity numeric;
alter table public.sale_items
  add column if not exists base_buying_price numeric;
alter table public.sale_items
  add column if not exists base_selling_price numeric;

-- =============================================================================
-- 2. PRIVATE PLATFORM ADMIN & AUTHORIZATION HELPERS
-- =============================================================================

-- 2.1 Ensure private.platform_admin exists on clean local databases without
--     altering an existing live table structure.
create table if not exists private.platform_admin (
  user_id uuid primary key references auth.users(id) on delete cascade,
  active boolean not null default true,
  created_at timestamptz not null default pg_catalog.now()
);

revoke all on table private.platform_admin from public, anon, authenticated;
grant select on table private.platform_admin to service_role;

-- Only create private.is_platform_admin() if missing so existing live definitions
-- referencing custom live columns of private.platform_admin are preserved.
do $do$
begin
  if pg_catalog.to_regprocedure('private.is_platform_admin()') is null then
    execute $sql$
      create function private.is_platform_admin()
      returns boolean
      language sql
      stable
      security definer
      set search_path = ''
      set row_security = off
      as $fn$
        select
          (select auth.uid()) is not null
          and exists (
            select 1
            from private.platform_admin as pa
            where pa.user_id = (select auth.uid())
              and coalesce(pa.active, true) is true
          );
      $fn$;
    $sql$;
  end if;
end;
$do$;

revoke all on function private.is_platform_admin() from public, anon;
grant execute on function private.is_platform_admin() to authenticated, service_role, postgres;

-- Keep public.is_current_platform_admin() delegating cleanly to private.is_platform_admin()
create or replace function public.is_current_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select coalesce(private.is_platform_admin(), false);
$function$;

revoke all on function public.is_current_platform_admin() from public, anon;
grant execute on function public.is_current_platform_admin() to authenticated, service_role;

-- 2.2 Canonical business eligibility helper (status + payment_status + subscription expiry)
-- Matches the existing application subscription policy in app/subscription/page.tsx
-- and approve_business()/reactivate_business().
create or replace function private.business_is_active(
  p_business_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function private.business_is_active(uuid) from public, anon;
grant execute on function private.business_is_active(uuid) to authenticated, service_role, postgres;

comment on function private.business_is_active(uuid) is
  'Returns true only when a business is active, payment_status is paid, and subscription_end_date is not expired.';

-- 2.3 Canonical active membership helper
create or replace function private.is_business_member(
  p_business_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function private.is_business_member(uuid) from public, anon;
grant execute on function private.is_business_member(uuid) to authenticated, service_role, postgres;

-- Alias kept for backward compatibility with policies calling user_is_active_business_member
create or replace function private.user_is_active_business_member(
  p_business_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select private.is_business_member(p_business_id);
$function$;

revoke all on function private.user_is_active_business_member(uuid) from public, anon;
grant execute on function private.user_is_active_business_member(uuid) to authenticated, service_role, postgres;

-- 2.4 Canonical active owner helper
create or replace function private.is_business_owner(
  p_business_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function private.is_business_owner(uuid) from public, anon;
grant execute on function private.is_business_owner(uuid) to authenticated, service_role, postgres;

-- 2.5 One-time safe backfill for legacy rows where business_members.permissions IS NULL
-- Never modifies rows that already store an explicit JSON array (including '[]'::jsonb,
-- which represents an employee whose permissions were intentionally revoked).
update public.business_members
set permissions = case role
  when 'owner' then jsonb_build_array(
    'dashboard.view',
    'products.view', 'products.create', 'products.edit', 'products.delete',
    'stock.view', 'stock.receive', 'stock.adjust', 'stock.history',
    'sales.view', 'sales.create', 'sales.history',
    'reports.view',
    'expenses.view', 'expenses.create', 'expenses.delete',
    'accounts.view', 'accounts.create', 'accounts.manage',
    'settings.manage'
  )
  when 'manager' then jsonb_build_array(
    'dashboard.view',
    'products.view', 'products.create', 'products.edit',
    'stock.view', 'stock.receive', 'stock.adjust', 'stock.history',
    'sales.view', 'sales.create', 'sales.history',
    'reports.view',
    'expenses.view', 'expenses.create',
    'accounts.view'
  )
  when 'staff' then jsonb_build_array(
    'dashboard.view',
    'products.view',
    'stock.view', 'stock.receive',
    'sales.view', 'sales.create', 'sales.history'
  )
  when 'worker' then jsonb_build_array(
    'dashboard.view',
    'products.view',
    'stock.view', 'stock.receive'
  )
  else '[]'::jsonb
end
where permissions is null;

-- 2.6 Canonical permission helper (FIXES SEC-05: NO fallback to role defaults!)
-- Owners always hold all business permissions.
-- Non-owners are authorized STRICTLY by their explicit business_members.permissions array.
-- If an owner revokes a permission (including setting permissions = '[]'::jsonb),
-- the database denies access immediately.
create or replace function private.has_business_permission(
  p_business_id uuid,
  p_permission text
)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function private.has_business_permission(uuid, text) from public, anon;
grant execute on function private.has_business_permission(uuid, text) to authenticated, service_role, postgres;

-- Unify legacy helper name to delegate directly to private.has_business_permission
create or replace function private.user_has_business_permission(
  p_business_id uuid,
  p_permission text
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select private.has_business_permission(p_business_id, p_permission);
$function$;

revoke all on function private.user_has_business_permission(uuid, text) from public, anon;
grant execute on function private.user_has_business_permission(uuid, text) to authenticated, service_role, postgres;

-- 2.7 Financial cost / buying_price visibility helper (SEC-13)
create or replace function private.can_view_buying_price(
  p_business_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select
    private.is_business_owner(p_business_id)
    or private.has_business_permission(p_business_id, 'reports.view')
    or private.has_business_permission(p_business_id, 'products.edit')
    or private.has_business_permission(p_business_id, 'products.create');
$function$;

revoke all on function private.can_view_buying_price(uuid) from public, anon;
grant execute on function private.can_view_buying_price(uuid) to authenticated, service_role, postgres;

-- =============================================================================
-- 3. DIRECT PRODUCT QUANTITY & IDENTITY TAMPERING PROTECTION (Workstream F)
-- =============================================================================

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

  if new.quantity is null or new.quantity < 0 then
    raise exception 'Product quantity cannot be negative.' using errcode = '22023';
  end if;

  if new.buying_price is null or new.buying_price < 0 then
    raise exception 'Product buying_price cannot be negative.' using errcode = '22023';
  end if;

  if new.selling_price is null or new.selling_price < 0 then
    raise exception 'Product selling_price cannot be negative.' using errcode = '22023';
  end if;

  if new.units_per_package is null or new.units_per_package <= 0 then
    raise exception 'Product units_per_package must be greater than zero.' using errcode = '22023';
  end if;

  new.updated_at := pg_catalog.now();
  return new;
end;
$function$;

-- Also ensure private.sync_business_member_status() uses timezone-safe pg_catalog.now()
-- and strict search_path = '' on already-migrated databases running only Migrations 7-9.
create or replace function private.sync_business_member_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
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

revoke all on function private.sync_business_member_status() from public, anon, authenticated;

revoke all on function private.protect_product_quantity_and_identity() from public, anon, authenticated;

drop trigger if exists protect_product_quantity_and_identity_trigger on public.products;
create trigger protect_product_quantity_and_identity_trigger
  before update on public.products
  for each row
  execute function private.protect_product_quantity_and_identity();

-- =============================================================================
-- 4. CONSOLIDATE RLS POLICIES & LOCK DOWN TABLE/COLUMN PRIVILEGES
-- =============================================================================

-- 4.1 public.businesses
drop policy if exists businesses_member_select on public.businesses;
create policy businesses_member_select
  on public.businesses
  for select to authenticated
  using (
    private.is_business_member(id)
    or private.is_platform_admin()
  );

drop policy if exists businesses_owner_update on public.businesses;
create policy businesses_owner_update
  on public.businesses
  for update to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(id)
      and private.has_business_permission(id, 'settings.manage')
    )
  )
  with check (
    private.is_platform_admin()
    or (
      private.business_is_active(id)
      and private.has_business_permission(id, 'settings.manage')
    )
  );

-- 4.2 public.profiles (multi-business safe SELECT; zero direct client DML)
drop policy if exists profiles_self_or_member_select on public.profiles;
drop policy if exists profiles_self_insert on public.profiles;
drop policy if exists profiles_self_update on public.profiles;
create policy profiles_self_or_member_select
  on public.profiles
  for select to authenticated
  using (
    id = (select auth.uid())
    or private.is_platform_admin()
    or exists (
      select 1
      from public.business_members as bm
      where bm.user_id = profiles.id
        and private.has_business_permission(bm.business_id, 'accounts.view')
    )
  );

-- 4.3 public.business_members (strict SELECT; writes via /api/team-users or onboarding RPC)
drop policy if exists business_members_tenant_select on public.business_members;
create policy business_members_tenant_select
  on public.business_members
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or private.has_business_permission(business_id, 'accounts.view')
    or private.is_platform_admin()
  );

-- 4.4 public.products — single canonical policy per command + strict column privileges
drop policy if exists products_tenant_select on public.products;
drop policy if exists products_insert_authorized on public.products;
drop policy if exists products_tenant_insert on public.products;
drop policy if exists products_update_authorized on public.products;
drop policy if exists products_tenant_update on public.products;
drop policy if exists products_delete_authorized on public.products;
drop policy if exists products_tenant_delete on public.products;

create policy products_tenant_select
  on public.products
  for select to authenticated
  using (
    private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'products.view')
      or private.has_business_permission(business_id, 'stock.view')
      or private.has_business_permission(business_id, 'sales.view')
      or private.has_business_permission(business_id, 'reports.view')
      or private.has_business_permission(business_id, 'settings.manage')
    )
  );

create policy products_tenant_insert
  on public.products
  for insert to authenticated
  with check (
    private.business_is_active(business_id)
    and private.has_business_permission(business_id, 'products.create')
  );

-- Only products.edit (or owner) may update existing products; products.create is removed.
create policy products_tenant_update
  on public.products
  for update to authenticated
  using (
    private.business_is_active(business_id)
    and private.has_business_permission(business_id, 'products.edit')
  )
  with check (
    private.business_is_active(business_id)
    and private.has_business_permission(business_id, 'products.edit')
  );

create policy products_tenant_delete
  on public.products
  for delete to authenticated
  using (
    private.business_is_active(business_id)
    and private.has_business_permission(business_id, 'products.delete')
  );

-- Column-level privileges on public.products:
--   1. Revoke direct SELECT on buying_price (read via get_business_products RPC which masks unauthorized callers).
--   2. Revoke direct UPDATE on quantity, unit, business_id, id, created_at (stock changes via RPC only).
revoke all on table public.products from public, anon, authenticated;
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'products'
  loop
    execute format('revoke select (%I), insert (%I), update (%I) on table public.products from public, anon, authenticated', col, col, col);
  end loop;
end;
$do$;

grant select (
  id,
  business_id,
  name,
  barcode,
  category,
  quantity,
  unit,
  package_unit,
  units_per_package,
  selling_price,
  created_at,
  updated_at
) on table public.products to authenticated;

grant insert (
  business_id,
  name,
  barcode,
  category,
  quantity,
  unit,
  package_unit,
  units_per_package,
  buying_price,
  selling_price
) on table public.products to authenticated;

grant update (
  name,
  barcode,
  category,
  package_unit,
  units_per_package,
  buying_price,
  selling_price,
  updated_at
) on table public.products to authenticated;

grant delete on table public.products to authenticated;
grant all on table public.products to service_role;

-- 4.5 public.packaging_configs — consolidate duplicate write policies into one per command
drop policy if exists packaging_configs_tenant_select on public.packaging_configs;
drop policy if exists packaging_configs_tenant_write on public.packaging_configs;
drop policy if exists packaging_configs_insert_policy on public.packaging_configs;
drop policy if exists packaging_configs_update_policy on public.packaging_configs;
drop policy if exists packaging_configs_delete_policy on public.packaging_configs;

create policy packaging_configs_tenant_select
  on public.packaging_configs
  for select to authenticated
  using (
    private.is_business_member(business_id)
    or private.is_platform_admin()
  );

create policy packaging_configs_tenant_insert
  on public.packaging_configs
  for insert to authenticated
  with check (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and exists (
        select 1
        from public.products as p
        where p.id = packaging_configs.product_id
          and p.business_id = packaging_configs.business_id
      )
      and (
        private.has_business_permission(business_id, 'settings.manage')
        or private.has_business_permission(business_id, 'products.edit')
        or private.has_business_permission(business_id, 'products.create')
      )
    )
  );

create policy packaging_configs_tenant_update
  on public.packaging_configs
  for update to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and exists (
        select 1
        from public.products as p
        where p.id = packaging_configs.product_id
          and p.business_id = packaging_configs.business_id
      )
      and (
        private.has_business_permission(business_id, 'settings.manage')
        or private.has_business_permission(business_id, 'products.edit')
      )
    )
  )
  with check (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and exists (
        select 1
        from public.products as p
        where p.id = packaging_configs.product_id
          and p.business_id = packaging_configs.business_id
      )
      and (
        private.has_business_permission(business_id, 'settings.manage')
        or private.has_business_permission(business_id, 'products.edit')
      )
    )
  );

create policy packaging_configs_tenant_delete
  on public.packaging_configs
  for delete to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and (
        private.has_business_permission(business_id, 'settings.manage')
        or private.has_business_permission(business_id, 'products.delete')
      )
    )
  );

-- 4.6 Financial & stock ledger tables: REVOKE all direct client INSERT/UPDATE/DELETE
-- All writes MUST go through SECURITY DEFINER RPCs (record_sale, record_stock_movement,
-- record_expense, delete_expense).

-- public.stock_movements
drop policy if exists stock_movements_tenant_select on public.stock_movements;
drop policy if exists stock_movements_tenant_insert on public.stock_movements;

create policy stock_movements_tenant_select
  on public.stock_movements
  for select to authenticated
  using (
    private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'stock.history')
      or private.has_business_permission(business_id, 'stock.view')
      or private.has_business_permission(business_id, 'reports.view')
    )
  );

revoke all on table public.stock_movements from public, anon, authenticated;
grant select on table public.stock_movements to authenticated;
grant all on table public.stock_movements to service_role;

-- public.sales
drop policy if exists sales_tenant_select on public.sales;
drop policy if exists sales_tenant_insert on public.sales;

create policy sales_tenant_select
  on public.sales
  for select to authenticated
  using (
    private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'sales.view')
      or private.has_business_permission(business_id, 'sales.history')
      or private.has_business_permission(business_id, 'reports.view')
      or private.has_business_permission(business_id, 'expenses.view')
    )
  );

revoke all on table public.sales from public, anon, authenticated;
grant select on table public.sales to authenticated;
grant all on table public.sales to service_role;

-- public.sale_items (revoke buying_price & base_buying_price from direct SELECT)
drop policy if exists sale_items_tenant_select on public.sale_items;
drop policy if exists sale_items_tenant_insert on public.sale_items;

create policy sale_items_tenant_select
  on public.sale_items
  for select to authenticated
  using (
    exists (
      select 1
      from public.sales as s
      where s.id = sale_items.sale_id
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

revoke all on table public.sale_items from public, anon, authenticated;
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'sale_items'
  loop
    execute format('revoke select (%I), insert (%I), update (%I) on table public.sale_items from public, anon, authenticated', col, col, col);
  end loop;
end;
$do$;

grant select (
  id,
  sale_id,
  business_id,
  product_id,
  product_name,
  unit,
  quantity,
  unit_price,
  total_price,
  subtotal,
  base_unit,
  unit_factor,
  base_quantity,
  base_selling_price,
  created_at
) on table public.sale_items to authenticated;

grant all on table public.sale_items to service_role;

-- public.expenses
drop policy if exists expenses_tenant_select on public.expenses;
drop policy if exists expenses_tenant_insert on public.expenses;
drop policy if exists expenses_tenant_delete on public.expenses;

create policy expenses_tenant_select
  on public.expenses
  for select to authenticated
  using (
    private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'expenses.view')
      or private.has_business_permission(business_id, 'reports.view')
    )
  );

revoke all on table public.expenses from public, anon, authenticated;
grant select on table public.expenses to authenticated;
grant all on table public.expenses to service_role;

-- =============================================================================
-- 5. COST-MASKED SECURE READ RPCs (Workstream E3 & D)
-- =============================================================================

-- 5.1 get_business_stock(p_business_id): enforces active business + stock.view
--     and redacts buying_price to NULL when caller lacks cost visibility.
create or replace function public.get_business_stock(
  p_business_id uuid
)
returns setof public.products
language plpgsql
stable
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.get_business_stock(uuid) from public, anon;
grant execute on function public.get_business_stock(uuid) to authenticated, service_role;

-- 5.2 get_business_products(p_business_id): canonical product catalog reader
--     that masks buying_price to NULL for unauthorized employees.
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

-- 5.3 get_business_sale_items(p_business_id, p_sale_ids): canonical sale-item reader
--     that masks buying_price and base_buying_price to NULL for unauthorized employees.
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

commit;
