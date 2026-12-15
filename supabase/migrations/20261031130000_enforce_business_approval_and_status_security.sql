-- =============================================================================
-- Migration: 20261031130000_enforce_business_approval_and_status_security.sql
-- Description: Enforces business approval status at the database authorization
--              layer. Blocks pending, rejected, and suspended businesses from
--              performing operational writes across all business tables.
--              Enforces strict cross-tenant isolation on sale items, stock movements,
--              and packaging configurations.
--              Hardens business_members against unauthorized member mutations,
--              privilege escalation, owner hijacking, and field manipulation.
-- =============================================================================

begin;

-- =============================================================================
-- 1. Helper function: private.business_is_active(p_business_id uuid)
-- =============================================================================
create or replace function private.business_is_active(p_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select exists (
    select 1
    from public.businesses b
    where b.id = p_business_id
      and b.status = 'active'
  );
$function$;

revoke all on function private.business_is_active(uuid) from public, anon;
grant execute on function private.business_is_active(uuid) to authenticated, service_role, postgres;

comment on function private.business_is_active(uuid) is
  'Verifies that a business has status = active. Used by RLS write policies and stored RPCs to prevent unapproved, suspended, or rejected businesses from modifying operational data.';

-- =============================================================================
-- 2. Stored Function Hardening: record_stock_movement
-- =============================================================================
-- Baseline 20261001000000 defined this signature returning jsonb; PostgreSQL
-- forbids changing a function's return type via CREATE OR REPLACE. No views,
-- triggers, or RLS policies depend on this RPC, so drop explicitly without CASCADE
-- and recreate with strict execute grants.
drop function if exists public.record_stock_movement(uuid, uuid, numeric, text, text);

create or replace function public.record_stock_movement(
  p_business_id     uuid,
  p_product_id      uuid,
  p_quantity_change numeric,
  p_reason          text,
  p_movement_type   text
)
returns json
language plpgsql
security definer
set search_path to 'public', 'private'
as $function$
declare
  v_user_id uuid;
  v_product public.products%rowtype;
  v_new_quantity numeric;
  v_movement_id uuid;
begin
  v_user_id := auth.uid();

  if v_user_id is null then
    raise exception 'Not authenticated';
  end if;

  if p_business_id is null then
    raise exception 'Business ID is required';
  end if;

  -- ENFORCE ACTIVE BUSINESS STATUS
  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active';
  end if;

  if p_product_id is null then
    raise exception 'Product ID is required';
  end if;

  if p_movement_type not in ('receive', 'adjustment') then
    raise exception 'Invalid stock movement type';
  end if;

  if p_reason is null or trim(p_reason) = '' then
    raise exception 'Reason is required';
  end if;

  if p_quantity_change is null then
    raise exception 'Quantity change is required';
  end if;

  if p_movement_type = 'receive' and p_quantity_change <= 0 then
    raise exception 'Received quantity must be greater than zero';
  end if;

  if p_movement_type = 'adjustment' and p_quantity_change = 0 then
    raise exception 'Adjustment quantity cannot be zero';
  end if;

  if not private.is_business_member(p_business_id) then
    raise exception 'You are not a member of this business';
  end if;

  if p_movement_type = 'receive' then
    if not (
      private.is_business_owner(p_business_id)
      or private.has_business_permission(p_business_id, 'stock.receive')
    ) then
      raise exception 'You do not have permission to receive stock';
    end if;
  else
    if not (
      private.is_business_owner(p_business_id)
      or private.has_business_permission(p_business_id, 'stock.adjust')
    ) then
      raise exception 'You do not have permission to adjust stock';
    end if;
  end if;

  select *
  into v_product
  from public.products
  where id = p_product_id
    and business_id = p_business_id
  for update;

  if not found then
    raise exception 'Product not found in this business';
  end if;

  v_new_quantity := v_product.quantity + p_quantity_change;

  if v_new_quantity < 0 then
    raise exception 'Stock quantity cannot be negative';
  end if;

  update public.products
  set quantity = v_new_quantity,
      updated_at = now()
  where id = p_product_id
    and business_id = p_business_id;

  insert into public.stock_movements (
    business_id,
    product_id,
    user_id,
    movement_type,
    quantity,
    reason,
    created_at
  )
  values (
    p_business_id,
    p_product_id,
    v_user_id,
    p_movement_type,
    p_quantity_change,
    trim(p_reason),
    now()
  )
  returning id into v_movement_id;

  return json_build_object(
    'success', true,
    'new_quantity', v_new_quantity,
    'movement', json_build_object(
      'id', v_movement_id,
      'product_id', p_product_id,
      'movement_type', p_movement_type,
      'quantity', p_quantity_change,
      'reason', trim(p_reason),
      'created_at', now()
    )
  );
end;
$function$;

revoke all on function public.record_stock_movement(uuid, uuid, numeric, text, text) from public, anon;
grant execute on function public.record_stock_movement(uuid, uuid, numeric, text, text) to authenticated, service_role, postgres;

-- =============================================================================
-- 3. Stored Function Hardening: delete_expense
-- =============================================================================
-- Baseline 20261001000000 defined this signature returning jsonb; PostgreSQL
-- forbids changing a function's return type via CREATE OR REPLACE. No views,
-- triggers, or RLS policies depend on this RPC, so drop explicitly without CASCADE
-- and recreate with strict execute grants.
drop function if exists public.delete_expense(uuid, uuid);

create or replace function public.delete_expense(
  p_business_id uuid,
  p_expense_id  uuid
)
returns public.expenses
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_user_id uuid;
  v_business public.businesses;
  v_expense public.expenses;
begin
  v_user_id := auth.uid();

  if v_user_id is null then
    raise exception 'You must be authenticated.';
  end if;

  if private.is_platform_admin() then
    raise exception 'The platform administrator cannot delete business expenses.';
  end if;

  select *
  into v_business
  from public.businesses
  where id = p_business_id;

  if not found then
    raise exception 'Business not found.';
  end if;

  -- ENFORCE ACTIVE BUSINESS STATUS
  if v_business.status <> 'active' then
    raise exception 'This business is not active.';
  end if;

  if not private.is_business_member(p_business_id) then
    raise exception 'You do not belong to this business.';
  end if;

  if not (
    private.is_business_owner(p_business_id)
    or private.has_business_permission(p_business_id, 'expenses.delete')
  ) then
    raise exception 'You do not have permission to delete expenses.';
  end if;

  select *
  into v_expense
  from public.expenses
  where id = p_expense_id
    and business_id = p_business_id
  for update;

  if not found then
    raise exception 'Expense not found.';
  end if;

  delete from public.expenses
  where id = p_expense_id
    and business_id = p_business_id;

  return v_expense;
end;
$function$;

revoke all on function public.delete_expense(uuid, uuid) from public, anon;
grant execute on function public.delete_expense(uuid, uuid) to authenticated, service_role, postgres;

-- =============================================================================
-- 4. RLS Write Policies: Products (INSERT, UPDATE, DELETE)
-- =============================================================================
drop policy if exists "products_insert_authorized" on public.products;
create policy "products_insert_authorized" on public.products
  for insert
  to authenticated
  with check (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'products.create'::text)
      or private.has_business_permission(business_id, 'products.manage'::text)
    )
  );

drop policy if exists "products_tenant_insert" on public.products;
create policy "products_tenant_insert" on public.products
  for insert
  to authenticated
  with check (
    private.business_is_active(business_id)
    and private.user_has_business_permission(business_id, 'products.create'::text)
  );

drop policy if exists "products_update_authorized" on public.products;
create policy "products_update_authorized" on public.products
  for update
  to authenticated
  using (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'products.edit'::text)
      or private.has_business_permission(business_id, 'products.manage'::text)
    )
  )
  with check (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'products.edit'::text)
      or private.has_business_permission(business_id, 'products.manage'::text)
    )
  );

drop policy if exists "products_tenant_update" on public.products;
create policy "products_tenant_update" on public.products
  for update
  to authenticated
  using (
    private.business_is_active(business_id)
    and (
      private.user_has_business_permission(business_id, 'products.edit'::text)
      or private.user_has_business_permission(business_id, 'products.create'::text)
    )
  )
  with check (
    private.business_is_active(business_id)
    and (
      private.user_has_business_permission(business_id, 'products.edit'::text)
      or private.user_has_business_permission(business_id, 'products.create'::text)
    )
  );

drop policy if exists "products_delete_authorized" on public.products;
create policy "products_delete_authorized" on public.products
  for delete
  to authenticated
  using (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'products.delete'::text)
      or private.has_business_permission(business_id, 'products.manage'::text)
    )
  );

drop policy if exists "products_tenant_delete" on public.products;
create policy "products_tenant_delete" on public.products
  for delete
  to authenticated
  using (
    private.business_is_active(business_id)
    and private.user_has_business_permission(business_id, 'products.delete'::text)
  );

-- =============================================================================
-- 5. RLS Write Policies: Sales & Sale Items (INSERT)
-- =============================================================================
drop policy if exists "sales_tenant_insert" on public.sales;
create policy "sales_tenant_insert" on public.sales
  for insert
  to authenticated
  with check (
    private.business_is_active(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'sales.create'::text)
      or private.user_has_business_permission(business_id, 'sales.create'::text)
    )
  );

drop policy if exists "sale_items_tenant_insert" on public.sale_items;
create policy "sale_items_tenant_insert" on public.sale_items
  for insert
  to authenticated
  with check (
    exists (
      select 1
      from public.sales s
      where s.id = sale_items.sale_id
        and private.business_is_active(s.business_id)
        and (
          private.is_business_owner(s.business_id)
          or private.has_business_permission(s.business_id, 'sales.create'::text)
          or private.user_has_business_permission(s.business_id, 'sales.create'::text)
        )
        and (sale_items.business_id is null or sale_items.business_id = s.business_id)
        and (
          sale_items.product_id is null
          or exists (
            select 1
            from public.products p
            where p.id = sale_items.product_id
              and p.business_id = s.business_id
          )
        )
    )
  );

-- =============================================================================
-- 6. RLS Write Policies: Stock Movements (INSERT)
-- =============================================================================
drop policy if exists "stock_movements_tenant_insert" on public.stock_movements;
create policy "stock_movements_tenant_insert" on public.stock_movements
  for insert
  to authenticated
  with check (
    private.business_is_active(business_id)
    and exists (
      select 1
      from public.products p
      where p.id = stock_movements.product_id
        and p.business_id = stock_movements.business_id
    )
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'stock.receive'::text)
      or private.has_business_permission(business_id, 'stock.adjust'::text)
      or private.has_business_permission(business_id, 'products.create'::text)
      or private.has_business_permission(business_id, 'sales.create'::text)
      or private.user_has_business_permission(business_id, 'stock.receive'::text)
      or private.user_has_business_permission(business_id, 'stock.adjust'::text)
      or private.user_has_business_permission(business_id, 'products.create'::text)
      or private.user_has_business_permission(business_id, 'sales.create'::text)
    )
  );

-- =============================================================================
-- 7. RLS Write Policies: Expenses (INSERT, DELETE)
-- =============================================================================
drop policy if exists "expenses_tenant_insert" on public.expenses;
create policy "expenses_tenant_insert" on public.expenses
  for insert
  to authenticated
  with check (
    private.business_is_active(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'expenses.create'::text)
      or private.user_has_business_permission(business_id, 'expenses.create'::text)
    )
  );

drop policy if exists "expenses_tenant_delete" on public.expenses;
create policy "expenses_tenant_delete" on public.expenses
  for delete
  to authenticated
  using (
    private.business_is_active(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'expenses.delete'::text)
      or private.user_has_business_permission(business_id, 'expenses.delete'::text)
    )
  );

-- =============================================================================
-- 8. RLS Write Policies: Packaging Configs (INSERT, UPDATE, DELETE)
-- =============================================================================
drop policy if exists "packaging_configs_tenant_write" on public.packaging_configs;
create policy "packaging_configs_tenant_write" on public.packaging_configs
  for all
  to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and exists (
        select 1
        from public.products p
        where p.id = packaging_configs.product_id
          and p.business_id = packaging_configs.business_id
      )
      and (
        private.is_business_owner(business_id)
        or private.has_business_permission(business_id, 'settings.manage'::text)
        or private.has_business_permission(business_id, 'products.edit'::text)
        or private.has_business_permission(business_id, 'products.create'::text)
        or private.user_has_business_permission(business_id, 'settings.manage'::text)
        or private.user_has_business_permission(business_id, 'products.edit'::text)
        or private.user_has_business_permission(business_id, 'products.create'::text)
      )
    )
  )
  with check (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and exists (
        select 1
        from public.products p
        where p.id = packaging_configs.product_id
          and p.business_id = packaging_configs.business_id
      )
      and (
        private.is_business_owner(business_id)
        or private.has_business_permission(business_id, 'settings.manage'::text)
        or private.has_business_permission(business_id, 'products.edit'::text)
        or private.has_business_permission(business_id, 'products.create'::text)
        or private.user_has_business_permission(business_id, 'settings.manage'::text)
        or private.user_has_business_permission(business_id, 'products.edit'::text)
        or private.user_has_business_permission(business_id, 'products.create'::text)
      )
    )
  );

drop policy if exists "packaging_configs_insert_policy" on public.packaging_configs;
create policy "packaging_configs_insert_policy" on public.packaging_configs
  for insert
  to authenticated
  with check (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_member(business_id)
      and (
        private.is_business_owner(business_id)
        or private.has_business_permission(business_id, 'settings.manage'::text)
        or private.user_has_business_permission(business_id, 'settings.manage'::text)
      )
      and exists (
        select 1
        from public.products p
        where p.id = packaging_configs.product_id
          and p.business_id = packaging_configs.business_id
      )
    )
  );

drop policy if exists "packaging_configs_update_policy" on public.packaging_configs;
create policy "packaging_configs_update_policy" on public.packaging_configs
  for update
  to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_member(business_id)
      and (
        private.is_business_owner(business_id)
        or private.has_business_permission(business_id, 'settings.manage'::text)
        or private.user_has_business_permission(business_id, 'settings.manage'::text)
      )
      and exists (
        select 1
        from public.products p
        where p.id = packaging_configs.product_id
          and p.business_id = packaging_configs.business_id
      )
    )
  )
  with check (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_member(business_id)
      and (
        private.is_business_owner(business_id)
        or private.has_business_permission(business_id, 'settings.manage'::text)
        or private.user_has_business_permission(business_id, 'settings.manage'::text)
      )
      and exists (
        select 1
        from public.products p
        where p.id = packaging_configs.product_id
          and p.business_id = packaging_configs.business_id
      )
    )
  );

drop policy if exists "packaging_configs_delete_policy" on public.packaging_configs;
create policy "packaging_configs_delete_policy" on public.packaging_configs
  for delete
  to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_member(business_id)
      and (
        private.is_business_owner(business_id)
        or private.has_business_permission(business_id, 'settings.manage'::text)
        or private.user_has_business_permission(business_id, 'settings.manage'::text)
      )
    )
  );

-- =============================================================================
-- 9. RLS Write Policies: Business Members (INSERT, UPDATE, DELETE) & Protection Trigger
-- =============================================================================
-- Drop all legacy permissive write policies
drop policy if exists "Managers can add business members" on public.business_members;
drop policy if exists "Managers can remove business members" on public.business_members;
drop policy if exists "Managers can update business members" on public.business_members;
drop policy if exists "business_members_owner_manage" on public.business_members;
drop policy if exists "business_members_insert_policy" on public.business_members;
drop policy if exists "business_members_update_policy" on public.business_members;
drop policy if exists "business_members_delete_policy" on public.business_members;

-- Secure tenant insert policy
drop policy if exists "business_members_tenant_insert" on public.business_members;
create policy "business_members_tenant_insert" on public.business_members
  for insert
  to authenticated
  with check (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_owner(business_id)
      and user_id <> (select auth.uid())
      and role = any(array['manager'::text, 'staff'::text, 'worker'::text])
    )
  );

-- Secure tenant update policy
drop policy if exists "business_members_tenant_update" on public.business_members;
create policy "business_members_tenant_update" on public.business_members
  for update
  to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_owner(business_id)
      and user_id <> (select auth.uid())
      and role <> 'owner'::text
    )
  )
  with check (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_owner(business_id)
      and user_id <> (select auth.uid())
      and role = any(array['manager'::text, 'staff'::text, 'worker'::text])
    )
  );

-- Secure tenant delete policy
drop policy if exists "business_members_tenant_delete" on public.business_members;
create policy "business_members_tenant_delete" on public.business_members
  for delete
  to authenticated
  using (
    private.is_platform_admin()
    or (
      private.business_is_active(business_id)
      and private.is_business_owner(business_id)
      and user_id <> (select auth.uid())
      and role <> 'owner'::text
    )
  );

-- Trigger to prevent column tampering, owner hijacking, and role escalation
create or replace function private.protect_business_member_fields()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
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

revoke all on function private.protect_business_member_fields() from public, anon;
grant execute on function private.protect_business_member_fields() to authenticated, service_role, postgres;

drop trigger if exists protect_business_member_fields_trigger on public.business_members;
create trigger protect_business_member_fields_trigger
  before update on public.business_members
  for each row
  execute function private.protect_business_member_fields();

commit;
