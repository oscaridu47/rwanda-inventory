-- =============================================================================
-- RwandaInventory: Safe, Idempotent Baseline Core Schema & RPC Migration
-- File: supabase/migrations/20261001000000_baseline_core_schema.sql
--
-- SAFETY GUARANTEES:
-- 1. Zero destructive commands (never removes tables, functions, or columns).
-- 2. Full idempotency (CREATE TABLE IF NOT EXISTS, ALTER TABLE ADD COLUMN IF NOT EXISTS,
--    CREATE INDEX IF NOT EXISTS, CREATE OR REPLACE FUNCTION, CREATE OR REPLACE TRIGGER,
--    DROP POLICY IF EXISTS before CREATE POLICY).
-- =============================================================================

begin;

create extension if not exists pgcrypto;

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to anon, authenticated, service_role;

-- =============================================================================
-- 1. CORE TABLES (IDEMPOTENT CREATION & COLUMN ENSURE)
-- =============================================================================

-- 1.1 public.businesses
create table if not exists public.businesses (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  phone text,
  address text,
  currency text not null default 'RWF',
  status text not null default 'pending',
  payment_status text not null default 'pending',
  plan text not null default 'Basic',
  subscription_start_date timestamptz,
  subscription_end_date timestamptz,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.businesses add column if not exists name text;
alter table public.businesses add column if not exists phone text;
alter table public.businesses add column if not exists address text;
alter table public.businesses add column if not exists currency text default 'RWF';
alter table public.businesses add column if not exists status text default 'pending';
alter table public.businesses add column if not exists payment_status text default 'pending';
alter table public.businesses add column if not exists plan text default 'Basic';
alter table public.businesses add column if not exists subscription_start_date timestamptz;
alter table public.businesses add column if not exists subscription_end_date timestamptz;
alter table public.businesses add column if not exists created_at timestamptz default timezone('utc', now());
alter table public.businesses add column if not exists updated_at timestamptz default timezone('utc', now());

-- 1.2 public.profiles
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text,
  full_name text,
  username text,
  email text,
  role text default 'owner',
  permissions jsonb not null default '[]'::jsonb,
  business_id uuid references public.businesses(id) on delete set null,
  active boolean not null default true,
  status text not null default 'active',
  is_platform_admin boolean not null default false,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.profiles add column if not exists name text;
alter table public.profiles add column if not exists full_name text;
alter table public.profiles add column if not exists username text;
alter table public.profiles add column if not exists email text;
alter table public.profiles add column if not exists role text default 'owner';
alter table public.profiles add column if not exists permissions jsonb default '[]'::jsonb;
alter table public.profiles add column if not exists business_id uuid references public.businesses(id) on delete set null;
alter table public.profiles add column if not exists active boolean default true;
alter table public.profiles add column if not exists status text default 'active';
alter table public.profiles add column if not exists is_platform_admin boolean default false;
alter table public.profiles add column if not exists created_at timestamptz default timezone('utc', now());
alter table public.profiles add column if not exists updated_at timestamptz default timezone('utc', now());

-- 1.3 public.business_members
create table if not exists public.business_members (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'staff',
  status text not null default 'active',
  active boolean not null default true,
  permissions jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now()),
  unique (business_id, user_id)
);

alter table public.business_members add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.business_members add column if not exists user_id uuid references auth.users(id) on delete cascade;
alter table public.business_members add column if not exists role text default 'staff';
alter table public.business_members add column if not exists status text default 'active';
alter table public.business_members add column if not exists active boolean default true;
alter table public.business_members add column if not exists permissions jsonb default '[]'::jsonb;
alter table public.business_members add column if not exists created_at timestamptz default timezone('utc', now());
alter table public.business_members add column if not exists updated_at timestamptz default timezone('utc', now());

create index if not exists business_members_user_id_idx
  on public.business_members (user_id);
create index if not exists business_members_business_id_idx
  on public.business_members (business_id);

-- Keep business_members.active and business_members.status synchronized
create or replace function private.sync_business_member_status()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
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

create or replace trigger sync_business_members_status_trigger
  before insert or update on public.business_members
  for each row
  execute function private.sync_business_member_status();

-- 1.4 public.products
create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  barcode text,
  category text,
  quantity numeric not null default 0,
  unit text not null default 'Piece',
  package_unit text default 'Piece',
  units_per_package numeric not null default 1,
  buying_price numeric not null default 0,
  selling_price numeric not null default 0,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.products add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.products add column if not exists name text;
alter table public.products add column if not exists barcode text;
alter table public.products add column if not exists category text;
alter table public.products add column if not exists quantity numeric default 0;
alter table public.products add column if not exists unit text default 'Piece';
alter table public.products add column if not exists package_unit text default 'Piece';
alter table public.products add column if not exists units_per_package numeric default 1;
alter table public.products add column if not exists buying_price numeric default 0;
alter table public.products add column if not exists selling_price numeric default 0;
alter table public.products add column if not exists created_at timestamptz default timezone('utc', now());
alter table public.products add column if not exists updated_at timestamptz default timezone('utc', now());

create index if not exists products_business_created_idx
  on public.products (business_id, created_at desc);
create index if not exists products_business_barcode_idx
  on public.products (business_id, barcode);

-- 1.5 public.packaging_configs
create table if not exists public.packaging_configs (
  business_id uuid not null references public.businesses(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  base_unit text not null default 'Piece',
  factors jsonb not null default '{"Piece": 1}'::jsonb,
  updated_at timestamptz not null default timezone('utc', now()),
  primary key (business_id, product_id)
);

alter table public.packaging_configs add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.packaging_configs add column if not exists product_id uuid references public.products(id) on delete cascade;
alter table public.packaging_configs add column if not exists base_unit text default 'Piece';
alter table public.packaging_configs add column if not exists factors jsonb default '{"Piece": 1}'::jsonb;
alter table public.packaging_configs add column if not exists updated_at timestamptz default timezone('utc', now());

create index if not exists packaging_configs_business_idx
  on public.packaging_configs (business_id);

-- 1.6 public.stock_movements
create table if not exists public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  product_id uuid not null references public.products(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  movement_type text not null default 'receive',
  type text,
  quantity numeric not null default 0,
  unit text,
  base_quantity numeric,
  unit_factor numeric default 1,
  reason text,
  note text,
  created_at timestamptz not null default timezone('utc', now())
);

alter table public.stock_movements add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.stock_movements add column if not exists product_id uuid references public.products(id) on delete cascade;
alter table public.stock_movements add column if not exists user_id uuid references auth.users(id) on delete set null;
alter table public.stock_movements add column if not exists movement_type text default 'receive';
alter table public.stock_movements add column if not exists type text;
alter table public.stock_movements add column if not exists quantity numeric default 0;
alter table public.stock_movements add column if not exists unit text;
alter table public.stock_movements add column if not exists base_quantity numeric;
alter table public.stock_movements add column if not exists unit_factor numeric default 1;
alter table public.stock_movements add column if not exists reason text;
alter table public.stock_movements add column if not exists note text;
alter table public.stock_movements add column if not exists created_at timestamptz default timezone('utc', now());

create index if not exists stock_movements_business_created_idx
  on public.stock_movements (business_id, created_at desc);
create index if not exists stock_movements_product_created_idx
  on public.stock_movements (product_id, created_at desc);

-- 1.7 public.sales
create table if not exists public.sales (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  total_amount numeric not null default 0,
  payment_method text not null default 'cash',
  customer_name text,
  reference text,
  idempotency_key text,
  created_at timestamptz not null default timezone('utc', now())
);

alter table public.sales add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.sales add column if not exists user_id uuid references auth.users(id) on delete set null;
alter table public.sales add column if not exists total_amount numeric default 0;
alter table public.sales add column if not exists payment_method text default 'cash';
alter table public.sales add column if not exists customer_name text;
alter table public.sales add column if not exists reference text;
alter table public.sales add column if not exists idempotency_key text;
alter table public.sales add column if not exists created_at timestamptz default timezone('utc', now());

create index if not exists sales_business_created_idx
  on public.sales (business_id, created_at desc);

-- 1.8 public.sale_items
create table if not exists public.sale_items (
  id uuid primary key default gen_random_uuid(),
  sale_id uuid not null references public.sales(id) on delete cascade,
  business_id uuid references public.businesses(id) on delete cascade,
  product_id uuid references public.products(id) on delete set null,
  product_name text not null,
  unit text not null default 'Piece',
  quantity numeric not null default 0,
  unit_price numeric not null default 0,
  buying_price numeric not null default 0,
  total_price numeric not null default 0,
  subtotal numeric not null default 0,
  created_at timestamptz not null default timezone('utc', now())
);

alter table public.sale_items add column if not exists sale_id uuid references public.sales(id) on delete cascade;
alter table public.sale_items add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.sale_items add column if not exists product_id uuid references public.products(id) on delete set null;
alter table public.sale_items add column if not exists product_name text;
alter table public.sale_items add column if not exists unit text default 'Piece';
alter table public.sale_items add column if not exists quantity numeric default 0;
alter table public.sale_items add column if not exists unit_price numeric default 0;
alter table public.sale_items add column if not exists buying_price numeric default 0;
alter table public.sale_items add column if not exists total_price numeric default 0;
alter table public.sale_items add column if not exists subtotal numeric default 0;
alter table public.sale_items add column if not exists created_at timestamptz default timezone('utc', now());

create index if not exists sale_items_sale_id_idx
  on public.sale_items (sale_id);
create index if not exists sale_items_business_id_idx
  on public.sale_items (business_id);

-- 1.9 public.expenses
create table if not exists public.expenses (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  category text not null default 'Other',
  amount numeric not null default 0,
  description text not null default '',
  created_at timestamptz not null default timezone('utc', now())
);

alter table public.expenses add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.expenses add column if not exists user_id uuid references auth.users(id) on delete set null;
alter table public.expenses add column if not exists category text default 'Other';
alter table public.expenses add column if not exists amount numeric default 0;
alter table public.expenses add column if not exists description text default '';
alter table public.expenses add column if not exists created_at timestamptz default timezone('utc', now());

create index if not exists expenses_business_created_idx
  on public.expenses (business_id, created_at desc);

-- =============================================================================
-- 2. TENANT ISOLATION & PERMISSION HELPERS (PRIVATE SCHEMA)
-- =============================================================================
-- Part 2.5 clean-boot dependency fix: define private.platform_admin and the four
-- canonical private authorization helpers here with their real security logic so
-- downstream migrations (20261031120000, 20261031130000) resolve cleanly from an
-- empty database without weakening RLS or clobbering an existing live definition.

create table if not exists private.platform_admin (
  user_id uuid primary key references auth.users(id) on delete cascade,
  active boolean not null default true,
  created_at timestamptz not null default pg_catalog.now()
);

revoke all on table private.platform_admin from public, anon, authenticated;
grant select on table private.platform_admin to service_role;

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

  return false;
end;
$function$;

revoke all on function private.has_business_permission(uuid, text) from public, anon;
grant execute on function private.has_business_permission(uuid, text) to authenticated, service_role, postgres;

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

revoke all on function private.user_is_active_business_member(uuid) from public, anon;
grant execute on function private.user_is_active_business_member(uuid) to authenticated, service_role, postgres;
revoke all on function private.user_has_business_permission(uuid, text) from public, anon;
grant execute on function private.user_has_business_permission(uuid, text) to authenticated, service_role, postgres;

-- =============================================================================
-- 3. CORE RPC FUNCTIONS (NON-DESTRUCTIVE, IDEMPOTENT)
-- =============================================================================
-- Each RPC is created or replaced safely. If an existing live database already
-- defines one of these functions with a different return type or parameter name,
-- the DO block logs a notice and preserves the existing function rather than
-- dropping or breaking it.

-- 3.1 is_current_platform_admin()
do $do$
begin
  execute $sql$
    create or replace function public.is_current_platform_admin()
    returns boolean
    language plpgsql
    stable
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_uid uuid := (select auth.uid());
      v_is_admin boolean := false;
    begin
      if v_uid is null then
        return false;
      end if;

      select
        coalesce(p.is_platform_admin, false)
        or lower(coalesce(p.role, '')) in ('platform_admin', 'super_admin', 'admin')
      into v_is_admin
      from public.profiles as p
      where p.id = v_uid;

      if coalesce(v_is_admin, false) then
        return true;
      end if;

      select
        coalesce((u.raw_app_meta_data ->> 'is_platform_admin')::boolean, false)
        or coalesce((u.raw_user_meta_data ->> 'is_platform_admin')::boolean, false)
        or lower(coalesce(u.raw_app_meta_data ->> 'role', '')) in ('platform_admin', 'super_admin', 'admin')
      into v_is_admin
      from auth.users as u
      where u.id = v_uid;

      return coalesce(v_is_admin, false);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.is_current_platform_admin() to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.is_current_platform_admin(): %', sqlerrm;
end;
$do$;

-- 3.2 create_business_with_owner(...)
do $do$
begin
  execute $sql$
    create or replace function public.create_business_with_owner(
      p_business_name text,
      p_full_name text,
      p_username text,
      p_email text,
      p_phone text default null,
      p_address text default null
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_uid uuid := (select auth.uid());
      v_business public.businesses;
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
        raise exception 'Authentication is required to register a business.';
      end if;

      if pg_catalog.btrim(coalesce(p_business_name, '')) = '' then
        raise exception 'Business name is required.';
      end if;

      insert into public.businesses (
        name,
        phone,
        address,
        currency,
        status,
        payment_status,
        plan
      ) values (
        pg_catalog.btrim(p_business_name),
        nullif(pg_catalog.btrim(coalesce(p_phone, '')), ''),
        nullif(pg_catalog.btrim(coalesce(p_address, '')), ''),
        'RWF',
        'pending',
        'pending',
        'Basic'
      )
      returning * into v_business;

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
        status
      ) values (
        v_uid,
        pg_catalog.btrim(coalesce(p_full_name, '')),
        pg_catalog.btrim(coalesce(p_full_name, '')),
        lower(pg_catalog.btrim(coalesce(p_username, ''))),
        lower(pg_catalog.btrim(coalesce(p_email, ''))),
        'owner',
        v_all_permissions,
        v_business.id,
        true,
        'active'
      )
      on conflict (id) do update set
        name = excluded.name,
        full_name = excluded.full_name,
        username = excluded.username,
        email = excluded.email,
        role = 'owner',
        permissions = excluded.permissions,
        business_id = excluded.business_id,
        active = true,
        status = 'active',
        updated_at = pg_catalog.timezone('utc', pg_catalog.now());

      insert into public.business_members (
        business_id,
        user_id,
        role,
        status,
        active,
        permissions
      ) values (
        v_business.id,
        v_uid,
        'owner',
        'active',
        true,
        v_all_permissions
      )
      on conflict (business_id, user_id) do update set
        role = 'owner',
        status = 'active',
        active = true,
        permissions = excluded.permissions,
        updated_at = pg_catalog.timezone('utc', pg_catalog.now());

      return to_jsonb(v_business);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.create_business_with_owner(text, text, text, text, text, text) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.create_business_with_owner(...): %', sqlerrm;
end;
$do$;

-- 3.3 Platform Admin Business Management RPCs
do $do$
begin
  execute $sql$
    create or replace function public.get_platform_businesses()
    returns setof public.businesses
    language plpgsql
    stable
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    begin
      if not public.is_current_platform_admin() then
        raise exception 'Only platform administrators can list all businesses.';
      end if;

      return query
      select *
      from public.businesses
      order by created_at desc;
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.get_platform_businesses() to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.get_platform_businesses(): %', sqlerrm;
end;
$do$;

do $do$
begin
  execute $sql$
    create or replace function public.approve_business(
      p_business_id uuid,
      p_subscription_days integer default 30
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_business public.businesses;
      v_days integer := greatest(coalesce(p_subscription_days, 30), 1);
    begin
      if not public.is_current_platform_admin() then
        raise exception 'Only platform administrators can approve businesses.';
      end if;

      update public.businesses
      set
        status = 'active',
        payment_status = 'paid',
        subscription_start_date = pg_catalog.timezone('utc', pg_catalog.now()),
        subscription_end_date = pg_catalog.timezone('utc', pg_catalog.now()) + (v_days || ' days')::interval,
        updated_at = pg_catalog.timezone('utc', pg_catalog.now())
      where id = p_business_id
      returning * into v_business;

      if v_business.id is null then
        raise exception 'Business not found.';
      end if;

      return to_jsonb(v_business);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.approve_business(uuid, integer) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.approve_business(...): %', sqlerrm;
end;
$do$;

do $do$
begin
  execute $sql$
    create or replace function public.reject_business(
      p_business_id uuid
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_business public.businesses;
    begin
      if not public.is_current_platform_admin() then
        raise exception 'Only platform administrators can reject businesses.';
      end if;

      update public.businesses
      set
        status = 'rejected',
        updated_at = pg_catalog.timezone('utc', pg_catalog.now())
      where id = p_business_id
      returning * into v_business;

      if v_business.id is null then
        raise exception 'Business not found.';
      end if;

      return to_jsonb(v_business);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.reject_business(uuid) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.reject_business(...): %', sqlerrm;
end;
$do$;

do $do$
begin
  execute $sql$
    create or replace function public.suspend_business(
      p_business_id uuid
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_business public.businesses;
    begin
      if not public.is_current_platform_admin() then
        raise exception 'Only platform administrators can suspend businesses.';
      end if;

      update public.businesses
      set
        status = 'suspended',
        updated_at = pg_catalog.timezone('utc', pg_catalog.now())
      where id = p_business_id
      returning * into v_business;

      if v_business.id is null then
        raise exception 'Business not found.';
      end if;

      return to_jsonb(v_business);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.suspend_business(uuid) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.suspend_business(...): %', sqlerrm;
end;
$do$;

do $do$
begin
  execute $sql$
    create or replace function public.reactivate_business(
      p_business_id uuid,
      p_subscription_days integer default 30
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_business public.businesses;
      v_days integer := greatest(coalesce(p_subscription_days, 30), 1);
    begin
      if not public.is_current_platform_admin() then
        raise exception 'Only platform administrators can reactivate businesses.';
      end if;

      update public.businesses
      set
        status = 'active',
        payment_status = 'paid',
        subscription_start_date = pg_catalog.timezone('utc', pg_catalog.now()),
        subscription_end_date = pg_catalog.timezone('utc', pg_catalog.now()) + (v_days || ' days')::interval,
        updated_at = pg_catalog.timezone('utc', pg_catalog.now())
      where id = p_business_id
      returning * into v_business;

      if v_business.id is null then
        raise exception 'Business not found.';
      end if;

      return to_jsonb(v_business);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.reactivate_business(uuid, integer) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.reactivate_business(...): %', sqlerrm;
end;
$do$;

-- 3.4 get_business_stock(p_business_id uuid)
do $do$
begin
  execute $sql$
    create or replace function public.get_business_stock(
      p_business_id uuid
    )
    returns setof public.products
    language plpgsql
    stable
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    begin
      if not private.user_is_active_business_member(p_business_id) then
        raise exception 'Unauthorized access to business stock.';
      end if;

      return query
      select *
      from public.products
      where business_id = p_business_id
      order by created_at desc;
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.get_business_stock(uuid) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.get_business_stock(uuid): %', sqlerrm;
end;
$do$;

-- 3.5 record_stock_movement(...)
do $do$
begin
  execute $sql$
    create or replace function public.record_stock_movement(
      p_business_id uuid,
      p_product_id uuid,
      p_quantity_change numeric,
      p_reason text default '',
      p_movement_type text default 'receive'
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_uid uuid := (select auth.uid());
      v_product public.products;
      v_movement public.stock_movements;
      v_new_quantity numeric;
      v_type text := case
        when lower(coalesce(p_movement_type, 'receive')) in ('adjustment', 'adjust') then 'adjustment'
        else 'receive'
      end;
    begin
      if v_uid is null then
        raise exception 'Authentication required.';
      end if;

      if v_type = 'receive' then
        if not (
          private.user_has_business_permission(p_business_id, 'stock.receive')
          or private.user_has_business_permission(p_business_id, 'products.create')
        ) then
          raise exception 'You do not have permission to receive stock.';
        end if;
      else
        if not private.user_has_business_permission(p_business_id, 'stock.adjust') then
          raise exception 'You do not have permission to adjust stock.';
        end if;
      end if;

      if p_quantity_change is null or p_quantity_change = 0 then
        raise exception 'Quantity change must be non-zero.';
      end if;

      select *
      into v_product
      from public.products
      where id = p_product_id
        and business_id = p_business_id
      for update;

      if v_product.id is null then
        raise exception 'Product not found for this business.';
      end if;

      v_new_quantity := coalesce(v_product.quantity, 0) + p_quantity_change;
      if v_new_quantity < 0 then
        raise exception 'Insufficient stock for this operation.';
      end if;

      update public.products
      set
        quantity = v_new_quantity,
        updated_at = pg_catalog.timezone('utc', pg_catalog.now())
      where id = v_product.id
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
        note
      ) values (
        p_business_id,
        v_product.id,
        v_uid,
        v_type,
        v_type,
        p_quantity_change,
        v_product.unit,
        p_quantity_change,
        1,
        coalesce(nullif(pg_catalog.btrim(p_reason), ''), 'Stock update'),
        coalesce(nullif(pg_catalog.btrim(p_reason), ''), 'Stock update')
      )
      returning * into v_movement;

      return jsonb_build_object(
        'product', to_jsonb(v_product),
        'movement', to_jsonb(v_movement)
      );
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.record_stock_movement(uuid, uuid, numeric, text, text) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.record_stock_movement(...): %', sqlerrm;
end;
$do$;

-- 3.6 record_sale(...)
do $do$
begin
  execute $sql$
    create or replace function public.record_sale(
      p_business_id uuid,
      p_payment_method text,
      p_customer_name text default null,
      p_items jsonb default '[]'::jsonb
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_uid uuid := (select auth.uid());
      v_sale public.sales;
      v_item jsonb;
      v_product public.products;
      v_factors jsonb;
      v_base_unit text;
      v_sold_unit text;
      v_qty numeric;
      v_factor numeric;
      v_base_qty numeric;
      v_unit_price numeric;
      v_buying_price numeric;
      v_line_total numeric;
      v_total_amount numeric := 0;
    begin
      if v_uid is null then
        raise exception 'Authentication required.';
      end if;

      if not private.user_has_business_permission(p_business_id, 'sales.create') then
        raise exception 'You do not have permission to record sales.';
      end if;

      if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
        raise exception 'At least one sale item is required.';
      end if;

      insert into public.sales (
        business_id,
        user_id,
        total_amount,
        payment_method,
        customer_name
      ) values (
        p_business_id,
        v_uid,
        0,
        coalesce(nullif(pg_catalog.btrim(p_payment_method), ''), 'cash'),
        nullif(pg_catalog.btrim(coalesce(p_customer_name, '')), '')
      )
      returning * into v_sale;

      for v_item in select * from jsonb_array_elements(p_items)
      loop
        select *
        into v_product
        from public.products
        where id = (v_item ->> 'product_id')::uuid
          and business_id = p_business_id
        for update;

        if v_product.id is null then
          raise exception 'Product not found in business inventory.';
        end if;

        v_qty := coalesce((v_item ->> 'quantity')::numeric, 0);
        if v_qty <= 0 then
          raise exception 'Sale item quantity must be greater than zero.';
        end if;

        v_sold_unit := coalesce(nullif(pg_catalog.btrim(v_item ->> 'unit'), ''), v_product.unit);
        v_factor := 1;

        if v_sold_unit <> v_product.unit then
          select pc.base_unit, pc.factors
          into v_base_unit, v_factors
          from public.packaging_configs as pc
          where pc.business_id = p_business_id
            and pc.product_id = v_product.id;

          if v_factors is not null
             and v_base_unit = v_product.unit
             and (v_factors ? v_sold_unit)
             and coalesce((v_factors ->> v_sold_unit)::numeric, 0) > 0 then
            v_factor := (v_factors ->> v_sold_unit)::numeric;
          elsif v_product.package_unit = v_sold_unit
                and coalesce(v_product.units_per_package, 1) > 0 then
            v_factor := v_product.units_per_package;
          end if;
        end if;

        v_base_qty := v_qty * v_factor;

        if coalesce(v_product.quantity, 0) < v_base_qty then
          raise exception 'Insufficient stock for % (available: % %, required: % %).',
            v_product.name, v_product.quantity, v_product.unit, v_base_qty, v_product.unit;
        end if;

        v_unit_price := coalesce(
          (v_item ->> 'unit_price')::numeric,
          coalesce(v_product.selling_price, 0) * v_factor
        );
        v_buying_price := coalesce(v_product.buying_price, 0) * v_factor;
        v_line_total := v_qty * v_unit_price;
        v_total_amount := v_total_amount + v_line_total;

        update public.products
        set
          quantity = coalesce(quantity, 0) - v_base_qty,
          updated_at = pg_catalog.timezone('utc', pg_catalog.now())
        where id = v_product.id;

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
          subtotal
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
          v_line_total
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
          note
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
          format('Sale: %s %s', v_qty, v_sold_unit),
          format('Sale: %s %s', v_qty, v_sold_unit)
        );
      end loop;

      update public.sales
      set total_amount = v_total_amount
      where id = v_sale.id
      returning * into v_sale;

      return to_jsonb(v_sale);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.record_sale(uuid, text, text, jsonb) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.record_sale(...): %', sqlerrm;
end;
$do$;

-- 3.7 record_expense(...) & delete_expense(...)
do $do$
begin
  execute $sql$
    create or replace function public.record_expense(
      p_business_id uuid,
      p_category text,
      p_amount numeric,
      p_description text default ''
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_uid uuid := (select auth.uid());
      v_expense public.expenses;
    begin
      if v_uid is null then
        raise exception 'Authentication required.';
      end if;

      if not private.user_has_business_permission(p_business_id, 'expenses.create') then
        raise exception 'You do not have permission to record expenses.';
      end if;

      if p_amount is null or p_amount <= 0 then
        raise exception 'Expense amount must be greater than zero.';
      end if;

      insert into public.expenses (
        business_id,
        user_id,
        category,
        amount,
        description
      ) values (
        p_business_id,
        v_uid,
        coalesce(nullif(pg_catalog.btrim(p_category), ''), 'Other'),
        p_amount,
        coalesce(pg_catalog.btrim(p_description), '')
      )
      returning * into v_expense;

      return to_jsonb(v_expense);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.record_expense(uuid, text, numeric, text) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.record_expense(...): %', sqlerrm;
end;
$do$;

do $do$
begin
  execute $sql$
    create or replace function public.delete_expense(
      p_business_id uuid,
      p_expense_id uuid
    )
    returns jsonb
    language plpgsql
    security definer
    set search_path = pg_catalog, public
    set row_security = off
    as $function$
    declare
      v_uid uuid := (select auth.uid());
      v_expense public.expenses;
    begin
      if v_uid is null then
        raise exception 'Authentication required.';
      end if;

      if not private.user_has_business_permission(p_business_id, 'expenses.delete') then
        raise exception 'You do not have permission to delete expenses.';
      end if;

      delete from public.expenses
      where id = p_expense_id
        and business_id = p_business_id
      returning * into v_expense;

      if v_expense.id is null then
        raise exception 'Expense not found.';
      end if;

      return to_jsonb(v_expense);
    end;
    $function$;
  $sql$;
  execute 'grant execute on function public.delete_expense(uuid, uuid) to authenticated';
exception
  when others then
    raise notice 'Preserving existing public.delete_expense(...): %', sqlerrm;
end;
$do$;

-- =============================================================================
-- 4. ROW LEVEL SECURITY (RLS) & TENANT-ISOLATION POLICIES
-- =============================================================================

alter table public.businesses enable row level security;
alter table public.profiles enable row level security;
alter table public.business_members enable row level security;
alter table public.products enable row level security;
alter table public.packaging_configs enable row level security;
alter table public.stock_movements enable row level security;
alter table public.sales enable row level security;
alter table public.sale_items enable row level security;
alter table public.expenses enable row level security;

-- 4.1 public.businesses policies
drop policy if exists businesses_member_select on public.businesses;
create policy businesses_member_select
  on public.businesses
  for select to authenticated
  using (
    private.user_is_active_business_member(id)
    or public.is_current_platform_admin()
  );

drop policy if exists businesses_owner_update on public.businesses;
create policy businesses_owner_update
  on public.businesses
  for update to authenticated
  using (
    private.user_has_business_permission(id, 'settings.manage')
    or public.is_current_platform_admin()
  )
  with check (
    private.user_has_business_permission(id, 'settings.manage')
    or public.is_current_platform_admin()
  );

-- 4.2 public.profiles policies
drop policy if exists profiles_self_or_member_select on public.profiles;
create policy profiles_self_or_member_select
  on public.profiles
  for select to authenticated
  using (
    id = (select auth.uid())
    or (business_id is not null and private.user_is_active_business_member(business_id))
    or public.is_current_platform_admin()
  );

drop policy if exists profiles_self_insert on public.profiles;
create policy profiles_self_insert
  on public.profiles
  for insert to authenticated
  with check (
    id = (select auth.uid())
  );

drop policy if exists profiles_self_update on public.profiles;
create policy profiles_self_update
  on public.profiles
  for update to authenticated
  using (
    id = (select auth.uid())
  )
  with check (
    id = (select auth.uid())
  );

-- 4.3 public.business_members policies
drop policy if exists business_members_tenant_select on public.business_members;
create policy business_members_tenant_select
  on public.business_members
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or private.user_is_active_business_member(business_id)
    or public.is_current_platform_admin()
  );

drop policy if exists business_members_owner_manage on public.business_members;
create policy business_members_owner_manage
  on public.business_members
  for all to authenticated
  using (
    private.user_has_business_permission(business_id, 'accounts.manage')
  )
  with check (
    private.user_has_business_permission(business_id, 'accounts.manage')
  );

-- 4.4 public.products policies
drop policy if exists products_tenant_select on public.products;
create policy products_tenant_select
  on public.products
  for select to authenticated
  using (
    private.user_is_active_business_member(business_id)
  );

drop policy if exists products_tenant_insert on public.products;
create policy products_tenant_insert
  on public.products
  for insert to authenticated
  with check (
    private.user_has_business_permission(business_id, 'products.create')
  );

drop policy if exists products_tenant_update on public.products;
create policy products_tenant_update
  on public.products
  for update to authenticated
  using (
    private.user_has_business_permission(business_id, 'products.edit')
    or private.user_has_business_permission(business_id, 'products.create')
  )
  with check (
    private.user_has_business_permission(business_id, 'products.edit')
    or private.user_has_business_permission(business_id, 'products.create')
  );

drop policy if exists products_tenant_delete on public.products;
create policy products_tenant_delete
  on public.products
  for delete to authenticated
  using (
    private.user_has_business_permission(business_id, 'products.delete')
  );

-- 4.5 public.packaging_configs policies
drop policy if exists packaging_configs_tenant_select on public.packaging_configs;
create policy packaging_configs_tenant_select
  on public.packaging_configs
  for select to authenticated
  using (
    private.user_is_active_business_member(business_id)
  );

drop policy if exists packaging_configs_tenant_write on public.packaging_configs;
create policy packaging_configs_tenant_write
  on public.packaging_configs
  for all to authenticated
  using (
    private.user_has_business_permission(business_id, 'products.edit')
    or private.user_has_business_permission(business_id, 'products.create')
    or private.user_has_business_permission(business_id, 'settings.manage')
  )
  with check (
    private.user_has_business_permission(business_id, 'products.edit')
    or private.user_has_business_permission(business_id, 'products.create')
    or private.user_has_business_permission(business_id, 'settings.manage')
  );

-- 4.6 public.stock_movements policies
drop policy if exists stock_movements_tenant_select on public.stock_movements;
create policy stock_movements_tenant_select
  on public.stock_movements
  for select to authenticated
  using (
    private.user_is_active_business_member(business_id)
  );

drop policy if exists stock_movements_tenant_insert on public.stock_movements;
create policy stock_movements_tenant_insert
  on public.stock_movements
  for insert to authenticated
  with check (
    private.user_has_business_permission(business_id, 'stock.receive')
    or private.user_has_business_permission(business_id, 'stock.adjust')
    or private.user_has_business_permission(business_id, 'products.create')
    or private.user_has_business_permission(business_id, 'sales.create')
  );

-- 4.7 public.sales policies
drop policy if exists sales_tenant_select on public.sales;
create policy sales_tenant_select
  on public.sales
  for select to authenticated
  using (
    private.user_is_active_business_member(business_id)
  );

drop policy if exists sales_tenant_insert on public.sales;
create policy sales_tenant_insert
  on public.sales
  for insert to authenticated
  with check (
    private.user_has_business_permission(business_id, 'sales.create')
  );

-- 4.8 public.sale_items policies
drop policy if exists sale_items_tenant_select on public.sale_items;
create policy sale_items_tenant_select
  on public.sale_items
  for select to authenticated
  using (
    (business_id is not null and private.user_is_active_business_member(business_id))
    or exists (
      select 1
      from public.sales as s
      where s.id = sale_items.sale_id
        and private.user_is_active_business_member(s.business_id)
    )
  );

drop policy if exists sale_items_tenant_insert on public.sale_items;
create policy sale_items_tenant_insert
  on public.sale_items
  for insert to authenticated
  with check (
    (business_id is not null and private.user_has_business_permission(business_id, 'sales.create'))
    or exists (
      select 1
      from public.sales as s
      where s.id = sale_items.sale_id
        and private.user_has_business_permission(s.business_id, 'sales.create')
    )
  );

-- 4.9 public.expenses policies
drop policy if exists expenses_tenant_select on public.expenses;
create policy expenses_tenant_select
  on public.expenses
  for select to authenticated
  using (
    private.user_is_active_business_member(business_id)
  );

drop policy if exists expenses_tenant_insert on public.expenses;
create policy expenses_tenant_insert
  on public.expenses
  for insert to authenticated
  with check (
    private.user_has_business_permission(business_id, 'expenses.create')
  );

drop policy if exists expenses_tenant_delete on public.expenses;
create policy expenses_tenant_delete
  on public.expenses
  for delete to authenticated
  using (
    private.user_has_business_permission(business_id, 'expenses.delete')
  );

commit;
