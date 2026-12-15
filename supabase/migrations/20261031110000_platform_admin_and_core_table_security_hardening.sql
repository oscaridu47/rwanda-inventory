-- =============================================================================
-- Migration: 20261031110000_platform_admin_and_core_table_security_hardening.sql
-- Description: Hardens platform administrator authorization and locks down
--              profiles, businesses, and business_members table- and column-level
--              privileges against client-side tampering.
-- =============================================================================

begin;

-- =============================================================================
-- 1. CRITICAL FIX: is_current_platform_admin()
-- =============================================================================
-- Trust ONLY public.profiles.is_platform_admin where profiles.id = auth.uid(),
-- profiles.active = true, and profiles.status = 'active'.
-- Completely remove reliance on raw_user_meta_data, raw_app_meta_data, and profiles.role strings.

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

  select coalesce(p.is_platform_admin, false)
  into v_is_admin
  from public.profiles as p
  where p.id = v_uid
    and p.active is true
    and p.status = 'active';

  return coalesce(v_is_admin, false);
end;
$function$;

-- Ensure proper execution privileges
revoke all on function public.is_current_platform_admin() from public, anon;
grant execute on function public.is_current_platform_admin() to authenticated, service_role;

-- =============================================================================
-- 2. HARDEN public.profiles
-- =============================================================================
-- Registration uses create_business_with_owner() (SECURITY DEFINER).
-- Employee creation/updates use app/api/team-users/route.ts (service_role).
-- Clients must NEVER perform direct INSERT, UPDATE, DELETE, or TRUNCATE on public.profiles.

-- 2.1 Revoke table-level DML and TRUNCATE
revoke insert, update, delete, truncate on table public.profiles from authenticated, anon, public;

-- 2.2 Dynamically revoke any existing column-level privileges from authenticated, anon, public
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'profiles'
  loop
    execute format('revoke insert (%I), update (%I) on table public.profiles from authenticated, anon, public', col, col);
  end loop;
end;
$do$;

-- 2.3 Ensure service_role retains full access and authenticated retains SELECT
grant select on table public.profiles to authenticated;
grant all on table public.profiles to service_role;

-- 2.4 Drop obsolete client write policies
drop policy if exists profiles_self_insert on public.profiles;
drop policy if exists profiles_self_update on public.profiles;

-- NOTE: profiles_self_or_member_select is preserved as-is.

-- =============================================================================
-- 3. HARDEN public.businesses
-- =============================================================================
-- Business registration uses create_business_with_owner() (SECURITY DEFINER).
-- Approval/suspension uses approve_business()/suspend_business() (SECURITY DEFINER).
-- The settings page (app/settings/page.tsx) directly updates ONLY `name`.
-- Clients must NEVER update status, payment_status, plan, subscription dates, or truncate.

-- 3.1 Revoke table-level DML and TRUNCATE
revoke insert, update, delete, truncate on table public.businesses from authenticated, anon, public;

-- 3.2 Dynamically revoke any existing column-level privileges
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'businesses'
  loop
    execute format('revoke insert (%I), update (%I) on table public.businesses from authenticated, anon, public', col, col);
  end loop;
end;
$do$;

-- 3.3 Grant SELECT and restricted column-level UPDATE on `name`
grant select on table public.businesses to authenticated;
grant update (name) on table public.businesses to authenticated;
grant all on table public.businesses to service_role;

-- NOTE: businesses_member_select and businesses_owner_update are preserved as-is.
-- The restricted column-level UPDATE grant on businesses.name plus the existing
-- businesses_owner_update RLS policy together control legitimate business-name updates.

-- =============================================================================
-- 4. HARDEN public.business_members
-- =============================================================================
-- Registration uses create_business_with_owner() (SECURITY DEFINER).
-- Team management uses app/api/team-users/route.ts (service_role).
-- Clients must NEVER directly INSERT, UPDATE, DELETE, or TRUNCATE business_members.

-- 4.1 Revoke table-level DML and TRUNCATE
revoke insert, update, delete, truncate on table public.business_members from authenticated, anon, public;

-- 4.2 Dynamically revoke any existing column-level privileges
do $do$
declare
  col text;
begin
  for col in
    select column_name
    from information_schema.columns
    where table_schema = 'public' and table_name = 'business_members'
  loop
    execute format('revoke insert (%I), update (%I) on table public.business_members from authenticated, anon, public', col, col);
  end loop;
end;
$do$;

-- 4.3 Grant SELECT to authenticated and full access to service_role
grant select on table public.business_members to authenticated;
grant all on table public.business_members to service_role;

-- 4.4 Remove obsolete direct-write policy
drop policy if exists business_members_owner_manage on public.business_members;

-- NOTE: business_members_tenant_select is preserved as-is.

commit;
