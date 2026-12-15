-- =============================================================================
-- RwandaInventory: Phase A, Part 2 — Marketplace, Messaging & Storage Hardening
-- File: supabase/migrations/20261201120000_phase_a_part2_marketplace_and_storage_hardening.sql
--
-- Apply after 20261201100000 and 20261201110000.
-- Key fixes:
--   1. Replaces mutable seller_business_name security checks with stable business_id.
--   2. Enforces unified private.business_is_active() (including subscription_end_date)
--      across all Marketplace listings, media, and seller conversation policies.
--   3. Preserves buyer access without requiring business membership.
--   4. Validates strict media_kind <-> content_type alignment in register_marketplace_media.
--   5. Adds privacy-conscious conversation summary RPC without exposing private profiles.
-- =============================================================================

begin;

-- =============================================================================
-- 1. STABLE BUSINESS-ID OWNERSHIP & SUBSCRIPTION-AWARE MARKETPLACE HELPERS
-- =============================================================================

-- Preserve 2-argument signature for full compatibility with existing policies,
-- but authorize strictly via stable business_id + active owner + active/paid/unexpired subscription.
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
    and private.is_business_owner(p_business_id)
    and private.business_is_active(p_business_id);
$function$;

revoke all on function private.marketplace_owner_can_manage(uuid, text)
  from public, anon, authenticated;
grant execute on function private.marketplace_owner_can_manage(uuid, text)
  to authenticated, service_role;

create or replace function private.marketplace_listing_is_eligible(
  p_listing_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_listings as listing
    where listing.id = p_listing_id
      and listing.is_published is true
      and private.business_is_active(listing.business_id)
  );
$function$;

revoke all on function private.marketplace_listing_is_eligible(uuid)
  from public, anon, authenticated;
grant execute on function private.marketplace_listing_is_eligible(uuid)
  to anon, authenticated, service_role;

-- Buyers are authorized purely by buyer_user_id = auth.uid() (no business required).
-- Sellers are authorized by active owner membership + active/paid/unexpired business.
create or replace function private.marketplace_conversation_participant(
  p_conversation_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_conversations as conversation
    where conversation.id = p_conversation_id
      and (
        conversation.buyer_user_id = (select auth.uid())
        or (
          private.is_business_owner(conversation.seller_business_id)
          and private.business_is_active(conversation.seller_business_id)
        )
      )
  );
$function$;

revoke all on function private.marketplace_conversation_participant(uuid)
  from public, anon, authenticated;
grant execute on function private.marketplace_conversation_participant(uuid)
  to authenticated, service_role;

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
set search_path = ''
set row_security = off
as $function$
  select
    (select auth.uid()) is not null
    and p_buyer_user_id = (select auth.uid())
    and p_buyer_user_id <> p_seller_user_id
    and not exists (
      select 1
      from public.business_members as buyer_owner
      where buyer_owner.business_id = p_seller_business_id
        and buyer_owner.user_id = p_buyer_user_id
        and buyer_owner.role = 'owner'
        and coalesce(buyer_owner.active, true) is true
        and coalesce(buyer_owner.status, 'active') = 'active'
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
  from public, anon, authenticated;
grant execute on function private.marketplace_can_start_conversation(uuid, uuid, uuid, uuid)
  to authenticated, service_role;

create or replace function private.marketplace_media_is_public(
  p_object_path text
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_listing_media as media
    join public.marketplace_listings as listing
      on listing.id = media.listing_id
    where media.object_path = p_object_path
      and listing.is_published is true
      and private.business_is_active(listing.business_id)
  );
$function$;

revoke all on function private.marketplace_media_is_public(text)
  from public, anon, authenticated;
grant execute on function private.marketplace_media_is_public(text)
  to anon, authenticated, service_role;

create or replace function private.marketplace_media_owner_can_manage(
  p_object_path text
)
returns boolean
language sql
stable
security definer
set search_path = ''
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_listing_media as media
    where media.object_path = p_object_path
      and private.marketplace_owner_can_manage(media.business_id, null)
  );
$function$;

revoke all on function private.marketplace_media_owner_can_manage(text)
  from public, anon, authenticated;
grant execute on function private.marketplace_media_owner_can_manage(text)
  to authenticated, service_role;

-- =============================================================================
-- 2. AUTOMATIC SELLER NAME SYNC & IMMUTABLE business_id ON LISTINGS
-- =============================================================================

create or replace function private.sync_marketplace_listing_seller_name()
returns trigger
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
declare
  v_business_name text;
begin
  if tg_op = 'UPDATE' and new.business_id is distinct from old.business_id then
    raise exception 'Listing business_id cannot be reassigned.' using errcode = '42501';
  end if;

  select pg_catalog.btrim(b.name)
  into v_business_name
  from public.businesses as b
  where b.id = new.business_id;

  if v_business_name is null or v_business_name = '' then
    raise exception 'Associated business not found.' using errcode = '23503';
  end if;

  new.seller_business_name := v_business_name;
  return new;
end;
$function$;

revoke all on function private.sync_marketplace_listing_seller_name()
  from public, anon, authenticated;

drop trigger if exists sync_marketplace_listing_seller_name_trigger on public.marketplace_listings;
create trigger sync_marketplace_listing_seller_name_trigger
  before insert or update on public.marketplace_listings
  for each row
  execute function private.sync_marketplace_listing_seller_name();

-- Ensure updated_at trigger uses timezone-safe pg_catalog.now() for timestamptz
create or replace function private.set_marketplace_listing_updated_at()
returns trigger
language plpgsql
security definer
set search_path = ''
as $function$
begin
  new.updated_at := pg_catalog.now();
  return new;
end;
$function$;

revoke all on function private.set_marketplace_listing_updated_at()
  from public, anon, authenticated;

-- Propagate legitimate business renames to existing Marketplace listings
create or replace function private.propagate_business_name_to_listings()
returns trigger
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
begin
  if new.name is distinct from old.name then
    update public.marketplace_listings
    set seller_business_name = pg_catalog.btrim(new.name)
    where business_id = new.id;
  end if;
  return new;
end;
$function$;

revoke all on function private.propagate_business_name_to_listings()
  from public, anon, authenticated;

drop trigger if exists propagate_business_name_to_listings_trigger on public.businesses;
create trigger propagate_business_name_to_listings_trigger
  after update of name on public.businesses
  for each row
  execute function private.propagate_business_name_to_listings();

-- =============================================================================
-- 3. UPDATE LISTING & MEDIA RLS POLICIES TO USE STABLE business_id + ACTIVE CHECK
-- =============================================================================

drop policy if exists marketplace_listings_public_select on public.marketplace_listings;
create policy marketplace_listings_public_select
  on public.marketplace_listings
  for select to anon, authenticated
  using (
    is_published is true
    and private.business_is_active(business_id)
  );

drop policy if exists marketplace_listings_owner_select on public.marketplace_listings;
create policy marketplace_listings_owner_select
  on public.marketplace_listings
  for select to authenticated
  using (
    (select private.marketplace_owner_can_manage(business_id, null))
  );

drop policy if exists marketplace_listings_owner_insert on public.marketplace_listings;
create policy marketplace_listings_owner_insert
  on public.marketplace_listings
  for insert to authenticated
  with check (
    (select private.marketplace_owner_can_manage(business_id, null))
  );

drop policy if exists marketplace_listings_owner_update on public.marketplace_listings;
create policy marketplace_listings_owner_update
  on public.marketplace_listings
  for update to authenticated
  using (
    (select private.marketplace_owner_can_manage(business_id, null))
  )
  with check (
    (select private.marketplace_owner_can_manage(business_id, null))
  );

drop policy if exists marketplace_listings_owner_delete on public.marketplace_listings;
create policy marketplace_listings_owner_delete
  on public.marketplace_listings
  for delete to authenticated
  using (
    (select private.marketplace_owner_can_manage(business_id, null))
  );

drop policy if exists "Owners can read their listing media" on public.marketplace_listing_media;
create policy "Owners can read their listing media"
  on public.marketplace_listing_media
  for select to authenticated
  using (
    (select private.marketplace_owner_can_manage(business_id, null))
  );

drop policy if exists "Owners can delete their listing media" on public.marketplace_listing_media;
create policy "Owners can delete their listing media"
  on public.marketplace_listing_media
  for delete to authenticated
  using (
    (select private.marketplace_owner_can_manage(business_id, null))
  );

-- =============================================================================
-- 4. HARDEN register_marketplace_media(...)
-- =============================================================================

create or replace function public.register_marketplace_media(
  p_id uuid,
  p_listing_id uuid,
  p_business_id uuid,
  p_object_path text,
  p_media_kind text,
  p_content_type text,
  p_byte_size bigint,
  p_sort_order integer
)
returns public.marketplace_listing_media
language plpgsql
security definer
set search_path = ''
set row_security = off
as $function$
declare
  v_listing_exists boolean;
  object_metadata jsonb;
  expected_extension text;
  expected_kind text;
  registered_media public.marketplace_listing_media%rowtype;
begin
  if (select auth.uid()) is null then
    raise exception 'Authentication required.' using errcode = '42501';
  end if;

  select exists (
    select 1
    from public.marketplace_listings
    where id = p_listing_id
      and business_id = p_business_id
  )
  into v_listing_exists;

  if not v_listing_exists
     or not (select private.marketplace_owner_can_manage(p_business_id, null)) then
    raise exception 'Only an active owner of an active, paid business can register listing media'
      using errcode = '42501';
  end if;

  if p_byte_size is null or p_byte_size <= 0 then
    raise exception 'Media byte size must be positive.' using errcode = '22023';
  end if;

  if p_sort_order is null or p_sort_order < 0 then
    raise exception 'Media sort order must be non-negative.' using errcode = '22023';
  end if;

  expected_extension := case p_content_type
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
    when 'image/webp' then 'webp'
    when 'video/mp4' then 'mp4'
    when 'video/webm' then 'webm'
    else null
  end;

  expected_kind := case p_content_type
    when 'image/jpeg' then 'photo'
    when 'image/png' then 'photo'
    when 'image/webp' then 'photo'
    when 'video/mp4' then 'video'
    when 'video/webm' then 'video'
    else null
  end;

  if expected_extension is null
     or expected_kind is null
     or p_media_kind <> expected_kind
     or p_object_path <> pg_catalog.format(
       '%s/%s/%s.%s',
       p_business_id,
       p_listing_id,
       p_id,
       expected_extension
     ) then
    raise exception 'Marketplace media path, kind, or content type is invalid.'
      using errcode = '22023';
  end if;

  select metadata
    into object_metadata
  from storage.objects
  where bucket_id = 'marketplace-media'
    and name = p_object_path;

  if object_metadata is null
     or object_metadata ->> 'mimetype' <> p_content_type
     or coalesce(object_metadata ->> 'size', '') !~ '^[0-9]+$'
     or (object_metadata ->> 'size')::bigint <> p_byte_size then
    raise exception 'Uploaded Marketplace media object metadata is inconsistent.'
      using errcode = '22023';
  end if;

  insert into public.marketplace_listing_media (
    id, listing_id, business_id, object_path, media_kind,
    content_type, byte_size, sort_order
  ) values (
    p_id, p_listing_id, p_business_id, p_object_path, p_media_kind,
    p_content_type, p_byte_size, p_sort_order
  ) returning * into registered_media;

  return registered_media;
end;
$function$;

revoke all on function public.register_marketplace_media(
  uuid, uuid, uuid, text, text, text, bigint, integer
) from public, anon, authenticated;
grant execute on function public.register_marketplace_media(
  uuid, uuid, uuid, text, text, text, bigint, integer
) to authenticated, service_role;

-- =============================================================================
-- 5. PRIVACY-CONSCIOUS CONVERSATION PARTICIPANT DISPLAY RPC
-- =============================================================================
-- Returns safe display labels for the authenticated user's own conversations
-- without granting direct read access to other users' emails or private profiles.

create or replace function public.get_marketplace_conversation_participant_label(
  p_conversation_id uuid
)
returns text
language plpgsql
stable
security definer
set search_path = ''
set row_security = off
as $function$
declare
  v_uid uuid := (select auth.uid());
  v_conv public.marketplace_conversations%rowtype;
  v_label text;
begin
  if v_uid is null or p_conversation_id is null then
    return null;
  end if;

  if not private.marketplace_conversation_participant(p_conversation_id) then
    raise exception 'Conversation not found or access denied.' using errcode = '42501';
  end if;

  select *
  into v_conv
  from public.marketplace_conversations
  where id = p_conversation_id;

  if v_conv.buyer_user_id = v_uid then
    select pg_catalog.btrim(b.name)
    into v_label
    from public.businesses as b
    where b.id = v_conv.seller_business_id;
    return coalesce(nullif(v_label, ''), 'Seller');
  else
    select coalesce(
      nullif(pg_catalog.btrim(p.full_name), ''),
      nullif(pg_catalog.btrim(p.name), ''),
      nullif(pg_catalog.btrim(p.username), '')
    )
    into v_label
    from public.profiles as p
    where p.id = v_conv.buyer_user_id;
    return coalesce(v_label, 'Marketplace Buyer');
  end if;
end;
$function$;

revoke all on function public.get_marketplace_conversation_participant_label(uuid) from public, anon;
grant execute on function public.get_marketplace_conversation_participant_label(uuid) to authenticated, service_role;

-- Ensure Storage policies for marketplace-media remain SELECT-only for clients
-- (uploads and deletes are enforced server-side through /api/marketplace/media).
drop policy if exists "Authenticated users can upload marketplace media" on storage.objects;
drop policy if exists "Owners can upload marketplace media" on storage.objects;
drop policy if exists "Owners can update marketplace media" on storage.objects;
drop policy if exists "Owners can delete marketplace media" on storage.objects;

commit;
