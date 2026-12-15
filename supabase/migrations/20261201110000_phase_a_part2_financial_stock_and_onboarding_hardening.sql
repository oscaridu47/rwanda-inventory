-- =============================================================================
-- RwandaInventory: Phase A, Part 2 — Financial Integrity, Stock Movement Contract,
--                  Idempotency, Concurrency & Onboarding Security Hardening
-- File: supabase/migrations/20261201110000_phase_a_part2_financial_stock_and_onboarding_hardening.sql
--
-- Apply after 20261201100000_phase_a_part2_helpers_and_rls_hardening.sql.
-- =============================================================================

begin;

-- =============================================================================
-- 1. ADDITIVE IDEMPOTENCY COLUMNS, UNIQUE INDEXES & CHECK CONSTRAINTS
-- =============================================================================

alter table public.sales
  add column if not exists idempotency_key text;

create unique index if not exists sales_business_idempotency_key_uidx
  on public.sales (business_id, idempotency_key)
  where idempotency_key is not null and pg_catalog.btrim(idempotency_key) <> '';

alter table public.stock_movements
  add column if not exists idempotency_key text;

create unique index if not exists stock_movements_business_idempotency_key_uidx
  on public.stock_movements (business_id, idempotency_key)
  where idempotency_key is not null and pg_catalog.btrim(idempotency_key) <> '';

alter table public.expenses
  add column if not exists expense_date date default (pg_catalog.timezone('utc', pg_catalog.now()))::date;
alter table public.expenses
  add column if not exists currency text not null default 'RWF';
alter table public.expenses
  add column if not exists idempotency_key text;

create unique index if not exists expenses_business_idempotency_key_uidx
  on public.expenses (business_id, idempotency_key)
  where idempotency_key is not null and pg_catalog.btrim(idempotency_key) <> '';

-- Safe NOT VALID constraints so legacy rows never abort migration while all new rows
-- are strictly validated by PostgreSQL.
do $constraints$
begin
  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'products_non_negative_quantity_chk'
      and conrelid = 'public.products'::regclass
  ) then
    alter table public.products
      add constraint products_non_negative_quantity_chk
      check (quantity >= 0) not valid;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'products_non_negative_prices_chk'
      and conrelid = 'public.products'::regclass
  ) then
    alter table public.products
      add constraint products_non_negative_prices_chk
      check (buying_price >= 0 and selling_price >= 0 and units_per_package > 0) not valid;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'sales_non_negative_total_chk'
      and conrelid = 'public.sales'::regclass
  ) then
    alter table public.sales
      add constraint sales_non_negative_total_chk
      check (total_amount >= 0) not valid;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'sale_items_valid_amounts_chk'
      and conrelid = 'public.sale_items'::regclass
  ) then
    alter table public.sale_items
      add constraint sale_items_valid_amounts_chk
      check (quantity > 0 and unit_price >= 0 and buying_price >= 0 and total_price >= 0) not valid;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_constraint
    where conname = 'expenses_positive_amount_chk'
      and conrelid = 'public.expenses'::regclass
  ) then
    alter table public.expenses
      add constraint expenses_positive_amount_chk
      check (amount > 0) not valid;
  end if;
end;
$constraints$;

-- =============================================================================
-- 2. SECURE record_sale(...) (Workstream E1)
-- =============================================================================
-- Drops the old 4-arg overload inside this transaction so PostgREST resolves
-- both 4-arg callers and 5-arg (idempotency-key) callers cleanly with zero ambiguity.

drop function if exists public.record_sale(uuid, text, text, jsonb);

create or replace function public.record_sale(
  p_business_id uuid,
  p_payment_method text,
  p_customer_name text default null,
  p_items jsonb default '[]'::jsonb,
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

revoke all on function public.record_sale(uuid, text, text, jsonb, text) from public, anon;
grant execute on function public.record_sale(uuid, text, text, jsonb, text) to authenticated, service_role;

-- =============================================================================
-- 3. SECURE record_expense(...) & delete_expense(...) (Workstream E2)
-- =============================================================================

drop function if exists public.record_expense(uuid, text, numeric, text);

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
  v_expense_date date := coalesce(p_expense_date, (pg_catalog.timezone('utc', pg_catalog.now()))::date);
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
     or v_expense_date > ((pg_catalog.timezone('utc', pg_catalog.now()))::date + 1) then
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
    idempotency_key
  ) values (
    p_business_id,
    v_uid,
    v_category,
    pg_catalog.round(p_amount, 2),
    coalesce(v_currency, 'RWF'),
    v_description,
    v_expense_date,
    v_idempotency_key
  )
  returning * into v_expense;

  return pg_catalog.to_jsonb(v_expense);
end;
$function$;

revoke all on function public.record_expense(uuid, text, numeric, text, date, text) from public, anon;
grant execute on function public.record_expense(uuid, text, numeric, text, date, text) to authenticated, service_role;

create or replace function public.delete_expense(
  p_business_id uuid,
  p_expense_id uuid
)
returns public.expenses
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.delete_expense(uuid, uuid) from public, anon;
grant execute on function public.delete_expense(uuid, uuid) to authenticated, service_role;

-- =============================================================================
-- 4. CANONICAL record_stock_movement(...) CONTRACT (Workstream F)
-- =============================================================================
-- Resolves the 20261031130000 response-shape mismatch by returning a single
-- canonical JSONB object containing BOTH { success, new_quantity } AND
-- { product (with buying_price redacted for unauthorized roles), movement }.

drop function if exists public.record_stock_movement(uuid, uuid, numeric, text, text);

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

  -- Idempotency check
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

  v_new_quantity := pg_catalog.round(coalesce(v_product.quantity, 0) + p_quantity_change, 6);

  if v_new_quantity < 0 then
    raise exception 'Stock quantity cannot be negative.' using errcode = 'P0001';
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

-- =============================================================================
-- 5. HARDEN create_business_with_owner(...) (Workstream G)
-- =============================================================================
-- Preserves legitimate multi-business ownership while preventing:
--   - profile overwrites, role self-promotion, or reactivation of inactive profiles
--   - email spoofing (always derived from auth.users)
--   - username hijacking
--   - unlimited pending-business spam / duplicate double-submissions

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
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.create_business_with_owner(text, text, text, text, text, text) from public, anon;
grant execute on function public.create_business_with_owner(text, text, text, text, text, text) to authenticated, service_role;

-- =============================================================================
-- 6. HARDEN PLATFORM ADMIN RPCs (strict search_path = '' & execute grants)
-- =============================================================================

create or replace function public.get_platform_businesses()
returns setof public.businesses
language plpgsql
stable
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.get_platform_businesses() from public, anon;
grant execute on function public.get_platform_businesses() to authenticated, service_role;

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
  v_days integer := pg_catalog.least(pg_catalog.greatest(coalesce(p_subscription_days, 30), 1), 3650);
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

create or replace function public.reject_business(
  p_business_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.reject_business(uuid) from public, anon;
grant execute on function public.reject_business(uuid) to authenticated, service_role;

create or replace function public.suspend_business(
  p_business_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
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

revoke all on function public.suspend_business(uuid) from public, anon;
grant execute on function public.suspend_business(uuid) to authenticated, service_role;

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
  v_days integer := pg_catalog.least(pg_catalog.greatest(coalesce(p_subscription_days, 30), 1), 3650);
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

commit;
