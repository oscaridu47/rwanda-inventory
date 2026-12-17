-- =============================================================================
-- RwandaInventory: Phase 3.0B — Comprehensive Database Security Hardening
-- File: supabase/migrations/20261216120000_part3_0b_security_hardening.sql
--
-- STATUS: CREATED LOCALLY — NOT EXECUTED AGAINST PRODUCTION OR STAGING.
-- Apply ONLY after independent review and staging security acceptance testing.
-- Preserves all 13 prior migrations (1-10 historical + 11-13 Part 2.7) untouched.
--
-- Security improvements applied atomically (forward-only, idempotent):
--   1. Marketplace Storage-orphan prevention:
--      Revokes direct authenticated DELETE privileges and drops client DELETE
--      policies on public.marketplace_listings and public.marketplace_listing_media.
--      All listing and media deletions must go through the server API routes
--      (/api/marketplace/listings/[listingId] and /api/marketplace/media), which
--      verify ownership + active subscription, remove DB metadata via service_role,
--      and clean up Storage objects atomically.
--   2. Marketplace self-business conversation & inactive-seller messaging hardening:
--      - Updates private.marketplace_can_start_conversation() to reject ANY active
--        member (owner, manager, staff, or worker) of the seller business from
--        opening a buyer conversation with their own shop.
--      - Adds private.marketplace_can_send_message() and updates the INSERT RLS
--        policy on public.marketplace_messages so new messages cannot be inserted
--        when the seller business is suspended, unpaid, or subscription-expired
--        (historical messages remain readable via SELECT policy).
--   3. Database-level Marketplace message anti-spam rate limiting:
--      - Adds covering index public.marketplace_messages_sender_created_idx.
--      - Installs BEFORE INSERT trigger private.enforce_marketplace_message_rate_limit()
--        enforcing max 20 messages per 60 seconds per sender_user_id (serialized
--        with transaction-local pg_advisory_xact_lock), closing the direct
--        PostgREST spam bypass even if a client skips /api/marketplace/messages.
--   4. Least-privilege RLS tightening on financial & stock ledgers:
--      - Tightens public.stock_movements SELECT policy to require owner,
--        stock.history, or reports.view (removes over-broad stock.view).
--      - Tightens public.sales SELECT, public.sale_items SELECT, and
--        public.get_business_sale_items() to remove over-broad expenses.view
--        (retains owner, sales.view, sales.history, reports.view).
--   5. Trigger & RPC authorization parity:
--      - Upgrades private.protect_product_quantity_and_identity() from
--        SECURITY DEFINER to SECURITY INVOKER using the proven role-GUC check
--        from 20261213160000 so neither outer SECURITY DEFINER wrappers nor
--        SET LOCAL ROLE authenticated sessions can bypass quantity protection.
--      - Adds explicit private.is_platform_admin() tenant-write rejection to
--        public.record_sale() and public.record_stock_movement() for parity
--        with record_expense(), delete_expense(), and create_business_with_owner().
--
-- Rollback considerations:
--   - All changes are non-destructive (no table/column drops, no data deletion).
--   - If rollback is ever required after deployment, restore the prior policy
--     definitions and function bodies from 20261213120000 / 20261213140000 in a
--     new forward migration (do not delete applied migration history rows), and
--     drop trigger enforce_marketplace_message_rate_limit_before_insert and
--     function private.enforce_marketplace_message_rate_limit() /
--     private.marketplace_can_send_message(uuid).
-- =============================================================================

begin;

-- =============================================================================
-- 1. REVOKE DIRECT CLIENT DELETE ON MARKETPLACE LISTINGS & LISTING MEDIA
-- =============================================================================

drop policy if exists "marketplace_listings_owner_delete" on public.marketplace_listings;
revoke delete on table public.marketplace_listings from public, anon, authenticated;

drop policy if exists "Owners can delete their listing media" on public.marketplace_listing_media;
revoke delete on table public.marketplace_listing_media from public, anon, authenticated;

-- =============================================================================
-- 2. MARKETPLACE SELF-BUSINESS BLOCK & ACTIVE-SELLER MESSAGE INSERT GUARD
-- =============================================================================

create or replace function private.marketplace_can_start_conversation(
  p_listing_id uuid,
  p_buyer_user_id uuid,
  p_seller_business_id uuid,
  p_seller_user_id uuid
)
returns boolean
language sql
stable
security definer
set search_path to ''
set row_security to 'off'
as $function$
  select
    (select auth.uid()) is not null
    and p_buyer_user_id = (select auth.uid())
    and p_buyer_user_id <> p_seller_user_id
    -- Block ANY active member (owner, manager, staff, or worker) of the seller
    -- business from opening a buyer conversation with their own shop.
    and not exists (
      select 1
      from public.business_members as same_shop_member
      where same_shop_member.business_id = p_seller_business_id
        and same_shop_member.user_id = p_buyer_user_id
        and coalesce(same_shop_member.active, true) is true
        and coalesce(same_shop_member.status, 'active') = 'active'
    )
    and exists (
      select 1
      from public.marketplace_listings as listing
      join public.business_members as seller
        on seller.business_id = listing.business_id
      where listing.id = p_listing_id
        and listing.business_id = p_seller_business_id
        and listing.is_published is true
        and private.business_is_active(listing.business_id)
        and seller.user_id = p_seller_user_id
        and seller.role = 'owner'
        and coalesce(seller.active, true) is true
        and coalesce(seller.status, 'active') = 'active'
    );
$function$;

revoke all on function private.marketplace_can_start_conversation(uuid, uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function private.marketplace_can_start_conversation(uuid, uuid, uuid, uuid)
  to authenticated, service_role;

create or replace function private.marketplace_can_send_message(
  p_conversation_id uuid
)
returns boolean
language sql
stable
security definer
set search_path to ''
set row_security to 'off'
as $function$
  select
    (select auth.uid()) is not null
    and p_conversation_id is not null
    and private.marketplace_conversation_participant(p_conversation_id)
    and exists (
      select 1
      from public.marketplace_conversations as conversation
      where conversation.id = p_conversation_id
        and private.business_is_active(conversation.seller_business_id)
    );
$function$;

revoke all on function private.marketplace_can_send_message(uuid)
  from public, anon, authenticated, service_role;
grant execute on function private.marketplace_can_send_message(uuid)
  to authenticated, service_role;

drop policy if exists "Participants can send their own messages" on public.marketplace_messages;
create policy "Participants can send their own messages"
  on public.marketplace_messages
  as permissive
  for insert
  to authenticated
  with check (
    (sender_user_id = (select auth.uid() as uid))
    and (select private.marketplace_can_send_message(marketplace_messages.conversation_id))
  );

-- =============================================================================
-- 3. DATABASE-LEVEL ANTI-SPAM RATE LIMITING ON MARKETPLACE MESSAGES
-- =============================================================================

create index if not exists marketplace_messages_sender_created_idx
  on public.marketplace_messages (sender_user_id, created_at desc);

create or replace function private.enforce_marketplace_message_rate_limit()
returns trigger
language plpgsql
security definer
set search_path to ''
set row_security to 'off'
as $function$
declare
  v_recent_count integer;
  v_window_start timestamptz := pg_catalog.now() - interval '60 seconds';
begin
  if new.sender_user_id is null then
    raise exception 'Sender identity is required.' using errcode = '42501';
  end if;

  -- Serialize concurrent inserts per sender so burst requests cannot race past the limit.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('marketplace_msg_rl:' || new.sender_user_id::text, 0)
  );

  select count(*)
  into v_recent_count
  from public.marketplace_messages as m
  where m.sender_user_id = new.sender_user_id
    and m.created_at >= v_window_start;

  if v_recent_count >= 20 then
    raise exception 'You are sending messages too quickly. Please wait a moment and try again.'
      using errcode = 'P0001';
  end if;

  return new;
end;
$function$;

revoke all on function private.enforce_marketplace_message_rate_limit()
  from public, anon, authenticated, service_role;

drop trigger if exists enforce_marketplace_message_rate_limit_before_insert
  on public.marketplace_messages;
create trigger enforce_marketplace_message_rate_limit_before_insert
  before insert on public.marketplace_messages
  for each row
  execute function private.enforce_marketplace_message_rate_limit();

-- =============================================================================
-- 4. TIGHTEN LEAST-PRIVILEGE SELECT RLS & RPC ON STOCK MOVEMENTS & SALES
-- =============================================================================

-- Stock movement audit log requires owner, stock.history, or reports.view
-- (removes over-broad stock.view so staff without history permission cannot read audit logs).
drop policy if exists "stock_movements_tenant_select" on public.stock_movements;
create policy "stock_movements_tenant_select"
  on public.stock_movements
  as permissive
  for select
  to authenticated
  using (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'stock.history'::text)
      or private.has_business_permission(business_id, 'reports.view'::text)
    )
  );

-- Sales & sale_items require owner, sales.view, sales.history, or reports.view
-- (removes over-broad expenses.view so expense-only staff cannot query revenue ledgers).
drop policy if exists "sales_tenant_select" on public.sales;
create policy "sales_tenant_select"
  on public.sales
  as permissive
  for select
  to authenticated
  using (
    private.business_is_active(business_id)
    and private.is_business_member(business_id)
    and (
      private.is_business_owner(business_id)
      or private.has_business_permission(business_id, 'sales.view'::text)
      or private.has_business_permission(business_id, 'sales.history'::text)
      or private.has_business_permission(business_id, 'reports.view'::text)
    )
  );

drop policy if exists "sale_items_tenant_select" on public.sale_items;
create policy "sale_items_tenant_select"
  on public.sale_items
  as permissive
  for select
  to authenticated
  using (
    exists (
      select 1
      from public.sales as s
      where s.id = sale_items.sale_id
        and private.business_is_active(s.business_id)
        and private.is_business_member(s.business_id)
        and (
          private.is_business_owner(s.business_id)
          or private.has_business_permission(s.business_id, 'sales.view'::text)
          or private.has_business_permission(s.business_id, 'sales.history'::text)
          or private.has_business_permission(s.business_id, 'reports.view'::text)
        )
    )
  );

create or replace function public.get_business_sale_items(
  p_business_id uuid,
  p_sale_ids uuid[] default null::uuid[]
)
returns table(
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
  created_at timestamp with time zone
)
language plpgsql
stable
security definer
set search_path to ''
set row_security to 'off'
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

  if not private.business_is_active(p_business_id) then
    raise exception 'This business is not active or its subscription has expired.'
      using errcode = '42501';
  end if;

  if not (
    private.is_business_owner(p_business_id)
    or private.has_business_permission(p_business_id, 'sales.view')
    or private.has_business_permission(p_business_id, 'sales.history')
    or private.has_business_permission(p_business_id, 'reports.view')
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

revoke all on function public.get_business_sale_items(uuid, uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.get_business_sale_items(uuid, uuid[])
  to authenticated, service_role;

-- =============================================================================
-- 5. HARDEN protect_product_quantity_and_identity() (SECURITY INVOKER + ROLE GUC)
-- =============================================================================

create or replace function private.protect_product_quantity_and_identity()
returns trigger
language plpgsql
security invoker
set search_path to ''
as $function$
declare
  v_allow_stock_mutation text := pg_catalog.current_setting('rwandainventory.allow_stock_mutation', true);
  v_role text := coalesce(nullif(pg_catalog.current_setting('role', true), ''), 'none');
  v_is_service_role boolean := (
    v_role = 'service_role'
    or (session_user = 'service_role' and v_role = 'none')
  );
  v_is_direct_superuser boolean := (
    session_user in ('postgres', 'supabase_admin')
    and v_role in ('none', 'postgres', 'supabase_admin')
  );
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
       and not v_is_service_role
       and not v_is_direct_superuser then
      raise exception 'Direct updates to products.quantity are not allowed. Use record_stock_movement or record_sale.'
        using errcode = '42501';
    end if;
  end if;

  if new.quantity is null or new.quantity < 0 or new.quantity > 1000000000 then
    raise exception 'Product quantity must be a valid non-negative number.' using errcode = '22023';
  end if;

  if new.buying_price is null or new.buying_price < 0 or new.buying_price > 1000000000000 then
    raise exception 'Product buying_price must be a valid non-negative number.' using errcode = '22023';
  end if;

  if new.selling_price is null or new.selling_price < 0 or new.selling_price > 1000000000000 then
    raise exception 'Product selling_price must be a valid non-negative number.' using errcode = '22023';
  end if;

  if new.units_per_package is null or new.units_per_package <= 0 or new.units_per_package > 1000000 then
    raise exception 'Product units_per_package must be a valid positive number.' using errcode = '22023';
  end if;

  new.updated_at := pg_catalog.now();
  return new;
end;
$function$;

revoke all on function private.protect_product_quantity_and_identity()
  from public, anon, authenticated, service_role;

drop trigger if exists protect_product_quantity_and_identity_trigger on public.products;
create trigger protect_product_quantity_and_identity_trigger
  before update on public.products
  for each row
  execute function private.protect_product_quantity_and_identity();

-- =============================================================================
-- 6. PLATFORM-ADMIN TENANT-WRITE ISOLATION PARITY IN record_sale & record_stock_movement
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

  if private.is_platform_admin() then
    raise exception 'Platform administrators cannot record tenant business sales.'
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

    if v_sold_unit not in ('Kg', 'Litre') and v_qty <> pg_catalog.trunc(v_qty) then
      raise exception 'Fractional quantities are not allowed for unit "%".', v_sold_unit
        using errcode = '22023';
    end if;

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

    if v_product.selling_price is null or v_product.selling_price <= 0 then
      raise exception 'Product "%" does not have a valid selling price configured.', v_product.name
        using errcode = '22023';
    end if;

    v_expected_unit_price := pg_catalog.round(v_product.selling_price * v_factor, 2);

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

revoke all on function public.record_sale(uuid, text, text, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_sale(uuid, text, text, jsonb, text)
  to authenticated, service_role;

create or replace function public.record_stock_movement(
  p_business_id uuid,
  p_product_id uuid,
  p_quantity_change numeric,
  p_reason text default ''::text,
  p_movement_type text default 'receive'::text,
  p_idempotency_key text default null::text
)
returns jsonb
language plpgsql
security definer
set search_path to ''
set row_security to 'off'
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

  if private.is_platform_admin() then
    raise exception 'Platform administrators cannot modify tenant business stock.'
      using errcode = '42501';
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

  if v_product.unit not in ('Kg', 'Litre') and p_quantity_change <> pg_catalog.trunc(p_quantity_change) then
    raise exception 'Fractional stock quantities are not allowed for unit "%".', v_product.unit
      using errcode = '22023';
  end if;

  v_new_quantity := pg_catalog.round(coalesce(v_product.quantity, 0) + p_quantity_change, 6);

  if v_new_quantity < 0 then
    raise exception 'Stock quantity cannot be negative.' using errcode = 'P0001';
  end if;

  if v_new_quantity > 1000000000 then
    raise exception 'Stock quantity exceeds allowed limit.' using errcode = '22023';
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

revoke all on function public.record_stock_movement(uuid, uuid, numeric, text, text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.record_stock_movement(uuid, uuid, numeric, text, text, text)
  to authenticated, service_role;

commit;
