-- =============================================================================
-- Migration: 20261031120000_unify_platform_admin_authorization.sql
-- Description: Unifies platform administrator recognition by delegating
--              public.is_current_platform_admin() directly to
--              private.is_platform_admin(), preserving private.platform_admin
--              as the single source of truth.
-- =============================================================================

begin;

-- 1. Redefine public.is_current_platform_admin() to delegate to private.is_platform_admin()
create or replace function public.is_current_platform_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $function$
  select coalesce(private.is_platform_admin(), false);
$function$;

-- 2. Restrict execution permissions
revoke all on function public.is_current_platform_admin() from public, anon;
grant execute on function public.is_current_platform_admin() to authenticated, service_role;

comment on function public.is_current_platform_admin() is
  'Delegates to private.is_platform_admin() to maintain private.platform_admin as the single source of truth for platform admin authorization.';

commit;
