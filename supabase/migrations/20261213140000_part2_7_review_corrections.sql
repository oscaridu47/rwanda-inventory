-- =============================================================================
-- RwandaInventory: Part 2.7 — Independent SQL Review Forward-Only Corrections
-- File: supabase/migrations/20261213140000_part2_7_review_corrections.sql
--
-- Preserves all historical migrations (1-10) and 20261213120000 completely
-- unmodified. Safe and idempotent on BOTH clean migration chains and upgraded
-- hosted production replicas.
--
-- Corrections applied atomically:
--   1. Service-role & platform-admin trigger fix (private.protect_business_admin_fields):
--      Switches from SECURITY DEFINER (where current_user is always the function
--      owner 'postgres' and `current_user = 'service_role'` is always FALSE under
--      Supabase's non-superuser `authenticator` -> `SET LOCAL ROLE service_role`)
--      to SECURITY INVOKER so PostgreSQL's real active role `current_user`
--      accurately distinguishes `service_role`, `postgres`/`supabase_admin`, and
--      `authenticated` (plus `private.is_platform_admin()`). Installs the trigger
--      consistently on public.businesses across both fresh and upgraded schemas.
--   2. Stock movement unit/quantity/factor consistency in public.record_sale():
--      Aligns sale stock movements with public.record_stock_movement() and
--      app/lib/stock.ts + app/stock/page.tsx (base-unit stock ledger):
--        quantity = -v_base_qty, unit = v_product.unit,
--        base_quantity = -v_base_qty, unit_factor = 1,
--        reason/note = 'Sale: <v_qty> <v_sold_unit>'.
--      Preserves the exact sold-package snapshot in public.sale_items
--      (unit = v_sold_unit, quantity = v_qty, base_unit = v_product.unit,
--      unit_factor = v_factor, base_quantity = v_base_qty).
--   3. Explicit RLS enforcement & policy audit:
--      Explicitly enables RLS on all 14 application tables (never assumes CREATE
--      POLICY enables RLS), verifies relrowsecurity = true on all 14 application
--      tables plus storage.objects, and verifies zero unapproved/legacy permissive
--      policies remain.
--   4. Data-preservation safeguards:
--      - Aligns any historical public.expenses rows defaulted to 'RWF' whose
--        parent business uses a different currency.
--      - Drops NOT NULL and DEFAULT 1 from public.sale_items.unit_factor and
--        clears artificially defaulted unit_factor = 1 on legacy pre-snapshot
--        rows (where base_unit, base_quantity, base_buying_price, and
--        base_selling_price are all NULL) so historical snapshots are never
--        invented, while enforcing unit_factor > 0 when present via NOT VALID check.
--      - Fails closed if any public.profiles or public.business_members row holds
--        contradictory (active, status) values.
-- =============================================================================

begin;

-- =============================================================================
-- 1. FIX private.protect_business_admin_fields() (SECURITY INVOKER)
-- =============================================================================

create or replace function private.protect_business_admin_fields()
returns trigger
language plpgsql
security invoker
set search_path to ''
as $body$
begin
  -- Active database role check under SECURITY INVOKER:
  -- Works faithfully when Supabase's non-superuser `authenticator` runs
  -- `SET LOCAL ROLE service_role` (session_user = 'authenticator',
  -- current_user = 'service_role') and cannot be spoofed via request.jwt.claims.
  if current_user in ('postgres', 'supabase_admin', 'service_role') then
    return new;
  end if;

  -- Authenticated platform administrator verified via private.platform_admin
  if current_user = 'authenticated' and private.is_platform_admin() then
    return new;
  end if;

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

-- =============================================================================
-- 2. FIX stock_movements UNIT/QUANTITY/FACTOR CONSISTENCY IN public.record_sale()
-- =============================================================================

create or replace function public.record_sale(
  p_business_id uuid,
  p_payment_method text,
  p_customer_name text default null::text,
  p_items jsonb default '[]'::jsonb,
  p_idempotency_key text default null::text
)
returns jsonb
language plpgsql
security definer
set search_path to ''
set row_security to 'off'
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

    -- Base-unit stock ledger invariant (consistent with record_stock_movement()
    -- and app/lib/stock.ts + app/stock/page.tsx):
    --   quantity      = base-unit delta (-v_base_qty)
    --   unit          = product base unit (v_product.unit)
    --   base_quantity = base-unit delta (-v_base_qty)
    --   unit_factor   = 1 (so quantity * unit_factor = base_quantity)
    --   reason/note   = preserves exact sold package context ('Sale: <qty> <sold_unit>')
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
      v_product.unit,
      -v_base_qty,
      1,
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

revoke all on function public.record_sale(uuid, text, text, jsonb, text) from public, anon, authenticated, service_role;
grant execute on function public.record_sale(uuid, text, text, jsonb, text) to authenticated, service_role;

-- =============================================================================
-- 3. EXPLICIT RLS ENFORCEMENT & APPROVED-POLICY VERIFICATION
-- =============================================================================

alter table private.platform_admin enable row level security;
alter table public.businesses enable row level security;
alter table public.profiles enable row level security;
alter table public.business_members enable row level security;
alter table public.products enable row level security;
alter table public.packaging_configs enable row level security;
alter table public.stock_movements enable row level security;
alter table public.sales enable row level security;
alter table public.sale_items enable row level security;
alter table public.expenses enable row level security;
alter table public.marketplace_listings enable row level security;
alter table public.marketplace_listing_media enable row level security;
alter table public.marketplace_conversations enable row level security;
alter table public.marketplace_messages enable row level security;

do $rls_and_policy_audit$
declare
  v_disabled_tables text;
  v_unapproved_policies text;
  v_missing_storage_policies text;
  v_unexpected_storage_policies text;
begin
  -- 3.1 Verify relrowsecurity = true on all 14 application tables AND storage.objects
  select pg_catalog.string_agg(n.nspname || '.' || c.relname, ', ' order by n.nspname, c.relname)
  into v_disabled_tables
  from pg_catalog.pg_class as c
  join pg_catalog.pg_namespace as n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p')
    and (
      n.nspname in ('public', 'private')
      or (n.nspname = 'storage' and c.relname = 'objects')
    )
    and not c.relrowsecurity;

  if v_disabled_tables is not null then
    raise exception 'RLS is NOT enabled on required table(s): %', v_disabled_tables;
  end if;

  -- 3.2 Verify zero unapproved/legacy permissive policies remain on public/private tables
  select pg_catalog.string_agg(p.schemaname || '.' || p.tablename || '::' || p.policyname, ', ' order by p.schemaname, p.tablename, p.policyname)
  into v_unapproved_policies
  from pg_catalog.pg_policies as p
  where p.schemaname in ('public', 'private')
    and (p.schemaname, p.tablename, p.policyname) not in (
      ('public', 'business_members', 'business_members_tenant_select'),
      ('public', 'businesses', 'businesses_member_select'),
      ('public', 'businesses', 'businesses_owner_update'),
      ('public', 'expenses', 'expenses_tenant_select'),
      ('public', 'marketplace_conversations', 'Buyers can start eligible listing conversations'),
      ('public', 'marketplace_conversations', 'Conversation participants can read conversations'),
      ('public', 'marketplace_listing_media', 'Eligible listing media is public'),
      ('public', 'marketplace_listing_media', 'Owners can delete their listing media'),
      ('public', 'marketplace_listing_media', 'Owners can read their listing media'),
      ('public', 'marketplace_listings', 'marketplace_listings_owner_delete'),
      ('public', 'marketplace_listings', 'marketplace_listings_owner_insert'),
      ('public', 'marketplace_listings', 'marketplace_listings_owner_select'),
      ('public', 'marketplace_listings', 'marketplace_listings_owner_update'),
      ('public', 'marketplace_listings', 'marketplace_listings_public_select'),
      ('public', 'marketplace_messages', 'Conversation participants can read messages'),
      ('public', 'marketplace_messages', 'Participants can send their own messages'),
      ('public', 'marketplace_messages', 'marketplace_messages_participant_update'),
      ('public', 'packaging_configs', 'packaging_configs_tenant_delete'),
      ('public', 'packaging_configs', 'packaging_configs_tenant_insert'),
      ('public', 'packaging_configs', 'packaging_configs_tenant_select'),
      ('public', 'packaging_configs', 'packaging_configs_tenant_update'),
      ('public', 'products', 'products_tenant_delete'),
      ('public', 'products', 'products_tenant_insert'),
      ('public', 'products', 'products_tenant_select'),
      ('public', 'products', 'products_tenant_update'),
      ('public', 'profiles', 'profiles_self_or_member_select'),
      ('public', 'sale_items', 'sale_items_tenant_select'),
      ('public', 'sales', 'sales_tenant_select'),
      ('public', 'stock_movements', 'stock_movements_tenant_select')
    );

  if v_unapproved_policies is not null then
    raise exception 'Unapproved legacy RLS policies remain on application tables: %', v_unapproved_policies;
  end if;

  -- 3.3 Verify both approved marketplace-media policies exist on storage.objects
  --     and no unapproved/write marketplace-media policies remain.
  select pg_catalog.string_agg(req.policyname, ', ' order by req.policyname)
  into v_missing_storage_policies
  from (values
    ('Owners can read their private listing media objects'),
    ('Published listing media objects are readable')
  ) as req(policyname)
  where not exists (
    select 1
    from pg_catalog.pg_policies as p
    where p.schemaname = 'storage'
      and p.tablename = 'objects'
      and p.policyname = req.policyname
      and p.cmd = 'SELECT'
  );

  if v_missing_storage_policies is not null then
    raise exception 'Required storage.objects SELECT policy missing: %', v_missing_storage_policies;
  end if;

  select pg_catalog.string_agg(p.policyname || ' [' || p.cmd || ']', ', ' order by p.policyname)
  into v_unexpected_storage_policies
  from pg_catalog.pg_policies as p
  where p.schemaname = 'storage'
    and p.tablename = 'objects'
    and (
      coalesce(p.qual, '') ilike '%marketplace-media%'
      or coalesce(p.with_check, '') ilike '%marketplace-media%'
      or p.policyname ilike '%marketplace%'
    )
    and p.policyname not in (
      'Owners can read their private listing media objects',
      'Published listing media objects are readable'
    );

  if v_unexpected_storage_policies is not null then
    raise exception 'Unapproved marketplace policy remains on storage.objects: %', v_unexpected_storage_policies;
  end if;
end;
$rls_and_policy_audit$;

-- =============================================================================
-- 4. DATA-PRESERVATION SAFEGUARDS (NON-INVENTING & FAIL-CLOSED)
-- =============================================================================

-- 4.1 Historical expenses.currency: align any expense defaulted to 'RWF' whose
--     parent business uses a different configured currency.
update public.expenses as e
set currency = pg_catalog.btrim(b.currency)
from public.businesses as b
where b.id = e.business_id
  and nullif(pg_catalog.btrim(b.currency), '') is not null
  and pg_catalog.btrim(b.currency) <> 'RWF'
  and e.currency = 'RWF';

-- 4.2 Historical sale_items.unit_factor: do NOT invent unit_factor = 1 for
--     pre-snapshot rows. Make unit_factor nullable without a blanket DEFAULT 1,
--     clear artificially defaulted unit_factor = 1 on rows lacking all other
--     snapshot columns, and enforce positive values when present.
alter table public.sale_items
  alter column unit_factor drop not null,
  alter column unit_factor drop default;

update public.sale_items
set unit_factor = null
where base_unit is null
  and base_quantity is null
  and base_buying_price is null
  and base_selling_price is null
  and unit_factor = 1;

do $si_chk$
begin
  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conname = 'sale_items_unit_factor_positive_chk'
      and conrelid = 'public.sale_items'::regclass
  ) then
    alter table public.sale_items
      add constraint sale_items_unit_factor_positive_chk
      check (unit_factor is null or unit_factor > 0::numeric) not valid;
  end if;
end;
$si_chk$;

-- 4.3 Fail-closed integrity check on profiles & business_members (active vs status):
--     Abort rather than leaving contradictory inactive/active state unresolved.
do $member_consistency$
declare
  v_bad_profiles bigint;
  v_bad_members bigint;
begin
  select count(*)
  into v_bad_profiles
  from public.profiles
  where (active is false and status = 'active')
     or (active is true and status <> 'active');

  if v_bad_profiles > 0 then
    raise exception 'Data-preservation check failed: % public.profiles row(s) have contradictory active/status values. Resolve manually before proceeding.', v_bad_profiles;
  end if;

  select count(*)
  into v_bad_members
  from public.business_members
  where (active is false and status = 'active')
     or (active is true and status <> 'active');

  if v_bad_members > 0 then
    raise exception 'Data-preservation check failed: % public.business_members row(s) have contradictory active/status values. Resolve manually before proceeding.', v_bad_members;
  end if;
end;
$member_consistency$;

commit;
