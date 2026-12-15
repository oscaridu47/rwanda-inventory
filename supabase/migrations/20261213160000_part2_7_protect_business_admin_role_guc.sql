-- =============================================================================
-- RwandaInventory: Part 2.7 — Final Security Correction:
--                  `private.protect_business_admin_fields()` Role-GUC Hardening
-- File: supabase/migrations/20261213160000_part2_7_protect_business_admin_role_guc.sql
--
-- Preserves all historical migrations (1-10), 20261213120000, and 20261213140000
-- completely unmodified. Safe and idempotent on both clean migration chains and
-- upgraded hosted production schemas.
--
-- Vulnerability fixed:
--   In 20261213140000, `private.protect_business_admin_fields()` checked
--   `current_user in ('postgres', 'supabase_admin', 'service_role')`.
--   When invoked indirectly from inside any `postgres`-owned SECURITY DEFINER
--   function, PostgreSQL sets `current_user = 'postgres'` (the outer wrapper's
--   owner), allowing a non-platform-admin `authenticated` or `anon` caller of
--   that wrapper to bypass admin-field protection on `public.businesses`.
--
-- Fix:
--   Inspect PostgreSQL's built-in `role` GUC (`pg_catalog.current_setting('role', true)`),
--   matching the pattern already proven in `private.protect_product_quantity_and_identity()`
--   and tightening superuser maintenance detection so `session_user in ('postgres',
--   'supabase_admin')` only bypasses when `v_role in ('none', 'postgres', 'supabase_admin')`:
--     - Preserved unchanged across outer SECURITY DEFINER wrappers.
--     - Cannot be modified inside any SECURITY DEFINER function (PostgreSQL
--       enforces SQLSTATE 0A000: cannot set parameter "role" within security-definer function).
--     - Completely independent of mutable `request.jwt.claims` (JWT spoofing
--       `role = service_role` leaves `current_setting('role', true) = 'authenticated'`).
--     - Preserves legitimate `authenticator -> SET LOCAL ROLE service_role`
--       operations, legitimate platform-admin RPCs and direct updates, and direct
--       `postgres`/`supabase_admin` maintenance sessions.
-- =============================================================================

begin;

create or replace function private.protect_business_admin_fields()
returns trigger
language plpgsql
security invoker
set search_path to ''
as $body$
declare
  v_role text := coalesce(nullif(pg_catalog.current_setting('role', true), ''), 'none');
begin
  -- 1. Legitimate PostgREST / Supabase service_role execution (works both
  --    directly and inside SECURITY DEFINER wrappers, and cannot be spoofed
  --    via request.jwt.claims when the active DB role is authenticated/anon).
  if v_role = 'service_role'
     or (session_user = 'service_role' and v_role = 'none') then
    return new;
  end if;

  -- 2. Direct superuser/admin maintenance connection ONLY when not explicitly
  --    switched into a lower role (e.g. authenticated/anon) via SET [LOCAL] ROLE.
  if session_user in ('postgres', 'supabase_admin')
     and v_role in ('none', 'postgres', 'supabase_admin') then
    return new;
  end if;

  -- 3. Legitimate authenticated platform administrator (works both directly
  --    and through SECURITY DEFINER lifecycle RPCs such as approve_business,
  --    suspend_business, reactivate_business, and reject_business).
  if v_role = 'authenticated' and private.is_platform_admin() then
    return new;
  end if;

  -- 4. Deny unauthorized mutations to business approval or subscription fields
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

revoke all on function private.protect_business_admin_fields() from public, anon, authenticated;

drop trigger if exists protect_business_admin_fields_trigger on public.businesses;
create trigger protect_business_admin_fields_trigger
  before update on public.businesses
  for each row
  execute function private.protect_business_admin_fields();

commit;
