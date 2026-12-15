-- =============================================================================
-- RwandaInventory: Marketplace Listings Baseline Migration (Idempotent)
-- File: supabase/migrations/20261015000000_marketplace_listings.sql
--
-- Creates the private authorization helper and public.marketplace_listings table
-- with strict constraints, indexes, updated_at trigger, and RLS policies.
-- =============================================================================

begin;

do $migration$
begin
  if not exists (
    select 1
    from pg_catalog.pg_roles
    where rolname = current_user
      and (rolsuper or rolbypassrls)
  ) then
    raise exception 'Run this migration with a role that bypasses row-level security';
  end if;

  if pg_catalog.to_regclass('public.businesses') is null
     or pg_catalog.to_regclass('public.business_members') is null then
    raise exception 'Core businesses and business_members tables must exist before applying Marketplace migrations';
  end if;
end;
$migration$;

create schema if not exists private;

revoke all on schema private from public;
grant usage on schema private to anon, authenticated;

create or replace function private.marketplace_owner_can_manage(
  p_business_id uuid,
  p_seller_name text default null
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
      join public.businesses as b
        on b.id = bm.business_id
      where bm.business_id = p_business_id
        and bm.user_id = (select auth.uid())
        and bm.role = 'owner'
        and coalesce(bm.active, true) is true
        and coalesce(bm.status, 'active') = 'active'
        and b.id = p_business_id
        and b.status = 'active'
        and b.payment_status = 'paid'
        and (
          p_seller_name is null
          or pg_catalog.btrim(b.name) = pg_catalog.btrim(p_seller_name)
        )
    );
$function$;

revoke all on function private.marketplace_owner_can_manage(uuid, text)
  from public, anon, authenticated;
grant execute on function private.marketplace_owner_can_manage(uuid, text)
  to authenticated;

create table if not exists public.marketplace_listings (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null
    references public.businesses(id) on delete cascade,
  seller_business_name text not null
    check (char_length(pg_catalog.btrim(seller_business_name)) between 1 and 120),
  product_name text not null
    check (char_length(pg_catalog.btrim(product_name)) between 2 and 120),
  description text not null default ''
    check (char_length(description) <= 1200),
  price_rwf numeric not null
    check (price_rwf >= 1 and price_rwf <= 1000000000),
  category text not null default 'General'
    check (char_length(pg_catalog.btrim(category)) between 2 and 60),
  is_published boolean not null default true,
  created_at timestamptz not null default timezone('utc', now()),
  updated_at timestamptz not null default timezone('utc', now())
);

alter table public.marketplace_listings add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.marketplace_listings add column if not exists seller_business_name text;
alter table public.marketplace_listings add column if not exists product_name text;
alter table public.marketplace_listings add column if not exists description text default '';
alter table public.marketplace_listings add column if not exists price_rwf numeric;
alter table public.marketplace_listings add column if not exists category text default 'General';
alter table public.marketplace_listings add column if not exists is_published boolean default true;
alter table public.marketplace_listings add column if not exists created_at timestamptz default timezone('utc', now());
alter table public.marketplace_listings add column if not exists updated_at timestamptz default timezone('utc', now());

create index if not exists marketplace_listings_published_created_idx
  on public.marketplace_listings (is_published, created_at desc);

create index if not exists marketplace_listings_business_created_idx
  on public.marketplace_listings (business_id, created_at desc);

create or replace function private.set_marketplace_listing_updated_at()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  new.updated_at := pg_catalog.timezone('utc', pg_catalog.now());
  return new;
end;
$function$;

revoke all on function private.set_marketplace_listing_updated_at()
  from public, anon, authenticated;

create or replace trigger set_marketplace_listings_updated_at
  before update on public.marketplace_listings
  for each row
  execute function private.set_marketplace_listing_updated_at();

alter table public.marketplace_listings enable row level security;

revoke all on table public.marketplace_listings
  from public, anon, authenticated;

grant select (
  id,
  business_id,
  seller_business_name,
  product_name,
  description,
  price_rwf,
  category,
  is_published,
  created_at,
  updated_at
) on table public.marketplace_listings to anon, authenticated;

grant insert (
  business_id,
  seller_business_name,
  product_name,
  description,
  price_rwf,
  category,
  is_published
) on table public.marketplace_listings to authenticated;

grant update (
  seller_business_name,
  product_name,
  description,
  price_rwf,
  category,
  is_published
) on table public.marketplace_listings to authenticated;

grant delete on table public.marketplace_listings to authenticated;

drop policy if exists marketplace_listings_public_select on public.marketplace_listings;
create policy marketplace_listings_public_select
  on public.marketplace_listings
  for select to anon, authenticated
  using (
    is_published is true
    and exists (
      select 1
      from public.businesses as b
      where b.id = marketplace_listings.business_id
        and b.status = 'active'
        and b.payment_status = 'paid'
    )
  );

drop policy if exists marketplace_listings_owner_select on public.marketplace_listings;
create policy marketplace_listings_owner_select
  on public.marketplace_listings
  for select to authenticated
  using (
    (select private.marketplace_owner_can_manage(
      business_id,
      seller_business_name
    ))
  );

drop policy if exists marketplace_listings_owner_insert on public.marketplace_listings;
create policy marketplace_listings_owner_insert
  on public.marketplace_listings
  for insert to authenticated
  with check (
    (select private.marketplace_owner_can_manage(
      business_id,
      seller_business_name
    ))
  );

drop policy if exists marketplace_listings_owner_update on public.marketplace_listings;
create policy marketplace_listings_owner_update
  on public.marketplace_listings
  for update to authenticated
  using (
    (select private.marketplace_owner_can_manage(
      business_id,
      seller_business_name
    ))
  )
  with check (
    (select private.marketplace_owner_can_manage(
      business_id,
      seller_business_name
    ))
  );

drop policy if exists marketplace_listings_owner_delete on public.marketplace_listings;
create policy marketplace_listings_owner_delete
  on public.marketplace_listings
  for delete to authenticated
  using (
    (select private.marketplace_owner_can_manage(
      business_id,
      seller_business_name
    ))
  );

commit;
