-- =============================================================================
-- LOCAL-ONLY TEST HARNESS — NOT AN APPLICATION MIGRATION
-- File: tests/db/helpers/supabase-local-compat-harness.sql
--
-- Purpose:
--   Provides a minimal, faithful PostgreSQL compatibility layer for testing
--   RwandaInventory SQL migrations, RLS policies, roles, triggers, and RPCs
--   against a local native Windows PostgreSQL server (127.0.0.1:5432) ONLY.
--
-- Explicit limitations (never claim these replace real Supabase services):
--   - auth.users / auth.uid() / auth.jwt() simulate PostgREST JWT claim GUCs
--     only; they do NOT emulate Supabase Auth (GoTrue) signup, password hashing,
--     JWT signing/verification, MFA, rate limits, or email confirmation.
--   - storage.buckets / storage.objects provide the table/RLS surface checked
--     by migrations and register_marketplace_media(); they do NOT emulate
--     Supabase Storage HTTP uploads, S3 object persistence, or signed URLs.
--   - Does NOT emulate PostgREST HTTP/schema-cache routing, Realtime WAL
--     streaming, or Supabase Edge Functions.
-- =============================================================================

begin;

-- Safety guard: refuse to execute against anything other than a Part 2.5 local test DB
do $guard$
begin
  if current_database() not like 'rwandainventory_part25_%' then
    raise exception 'REFUSED: Compatibility harness may only run on a rwandainventory_part25_* local test database (current: %).', current_database();
  end if;
end;
$guard$;

-- 1. Roles (idempotent cluster-level roles with realistic Supabase privileges)
do $roles$
begin
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'anon') then
    create role anon nologin noinherit nosuperuser nocreatedb nocreaterole nobypassrls;
  end if;

  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'authenticated') then
    create role authenticated nologin noinherit nosuperuser nocreatedb nocreaterole nobypassrls;
  end if;

  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'service_role') then
    create role service_role nologin noinherit nosuperuser nocreatedb nocreaterole bypassrls;
  end if;

  -- Dedicated non-superuser login role matching Supabase's authenticator pattern
  -- so tests execute with session_user <> 'postgres' and genuine RLS enforcement.
  if not exists (select 1 from pg_catalog.pg_roles where rolname = 'rwandainventory_part25_authenticator') then
    create role rwandainventory_part25_authenticator
      login noinherit nosuperuser nocreatedb nocreaterole nobypassrls;
  end if;

  grant anon to rwandainventory_part25_authenticator;
  grant authenticated to rwandainventory_part25_authenticator;
  grant service_role to rwandainventory_part25_authenticator;
end;
$roles$;

-- Grant database connect ONLY on this Part 2.5 test database
do $db_grant$
begin
  execute format(
    'grant connect on database %I to rwandainventory_part25_authenticator',
    current_database()
  );
end;
$db_grant$;

-- 2. Public schema access & Supabase cloud-equivalent default privileges
-- Matching Supabase's default behavior (auto_expose_new_tables = true) ensures
-- tests catch any table where migrations forgot explicit REVOKE/GRANT hardening.
grant usage on schema public to anon, authenticated, service_role;

alter default privileges in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public
  grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public
  grant execute on functions to anon, authenticated, service_role;

-- 3. Minimal auth schema (JWT subject claims driven strictly by transaction GUCs)
create schema if not exists auth;
revoke all on schema auth from public;
grant usage on schema auth to anon, authenticated, service_role;

create table if not exists auth.users (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  email text unique,
  raw_app_meta_data jsonb not null default '{}'::jsonb,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now()
);

revoke all on table auth.users from public, anon, authenticated;
grant all on table auth.users to service_role;

-- Reads PostgREST-style request.jwt.claims GUC; returns {} when unauthenticated.
create or replace function auth.jwt()
returns jsonb
language sql
stable
set search_path = ''
as $function$
  select coalesce(
    nullif(pg_catalog.current_setting('request.jwt.claims', true), ''),
    '{}'
  )::jsonb;
$function$;

-- Never hardcodes a user identity: returns NULL when unauthenticated or unset,
-- and returns the exact UUID from request.jwt.claims->>'sub' when authenticated.
create or replace function auth.uid()
returns uuid
language sql
stable
set search_path = ''
as $function$
  select nullif(
    coalesce(
      nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''),
      (auth.jwt() ->> 'sub')
    ),
    ''
  )::uuid;
$function$;

create or replace function auth.role()
returns text
language sql
stable
set search_path = ''
as $function$
  select nullif(
    coalesce(
      nullif(pg_catalog.current_setting('request.jwt.claim.role', true), ''),
      (auth.jwt() ->> 'role')
    ),
    ''
  );
$function$;

revoke all on function auth.jwt() from public;
revoke all on function auth.uid() from public;
revoke all on function auth.role() from public;
grant execute on function auth.jwt() to anon, authenticated, service_role;
grant execute on function auth.uid() to anon, authenticated, service_role;
grant execute on function auth.role() to anon, authenticated, service_role;

-- 4. Minimal storage schema (SQL policy & metadata verification only)
create schema if not exists storage;
revoke all on schema storage from public;
grant usage on schema storage to anon, authenticated, service_role;

create table if not exists storage.buckets (
  id text primary key,
  name text not null,
  public boolean not null default false,
  file_size_limit bigint,
  allowed_mime_types text[],
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now()
);

create table if not exists storage.objects (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  bucket_id text not null references storage.buckets(id) on delete cascade,
  name text not null,
  owner uuid references auth.users(id) on delete set null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  unique (bucket_id, name)
);

alter table storage.buckets enable row level security;
alter table storage.objects enable row level security;

revoke all on table storage.buckets from public, anon, authenticated;
grant select on table storage.buckets to anon, authenticated;
grant all on table storage.buckets to service_role;

-- Grant DML on storage.objects so RLS (not missing table grants) is genuinely tested:
-- with SELECT-only RLS policies from migrations, client INSERT/UPDATE/DELETE must fail.
revoke all on table storage.objects from public, anon, authenticated;
grant select, insert, update, delete on table storage.objects to anon, authenticated;
grant all on table storage.objects to service_role;

commit;
