-- =============================================================================
-- RwandaInventory: Marketplace Media & Private Buyer/Seller Messaging (Idempotent)
-- File: supabase/migrations/20261016000000_marketplace_media_and_messaging.sql
--
-- Apply after 20261015000000_marketplace_listings.sql.
-- The bucket is private. Public media reads are limited by object-level RLS
-- to files whose listing is published and belongs to an eligible business.
-- =============================================================================

begin;

do $migration$
begin
  if not exists (
    select 1 from pg_catalog.pg_roles
    where rolname = current_user
      and (rolsuper or rolbypassrls)
  ) then
    raise exception 'Run this migration with a role that bypasses row-level security';
  end if;

  if pg_catalog.to_regclass('public.marketplace_listings') is null then
    raise exception 'Apply the Marketplace listings migration first';
  end if;

  if pg_catalog.to_regprocedure(
    'private.marketplace_owner_can_manage(uuid,text)'
  ) is null then
    raise exception 'Marketplace listing authorization helper is missing';
  end if;

  if pg_catalog.to_regnamespace('storage') is null
     or pg_catalog.to_regclass('storage.buckets') is null
     or pg_catalog.to_regclass('storage.objects') is null then
    raise exception 'Supabase Storage must be enabled before applying this migration';
  end if;

  if not exists (
    select 1
    from pg_catalog.pg_attribute attribute
    where attribute.attrelid = 'storage.objects'::regclass
      and attribute.attname = 'metadata'
      and not attribute.attisdropped
      and pg_catalog.format_type(attribute.atttypid, attribute.atttypmod) = 'jsonb'
  ) then
    raise exception 'Supabase Storage object metadata must be a jsonb column';
  end if;
end;
$migration$;

do $constraint$
begin
  if not exists (
    select 1
    from pg_catalog.pg_constraint
    where conname = 'marketplace_listings_id_business_unique'
      and conrelid = 'public.marketplace_listings'::regclass
  ) then
    alter table public.marketplace_listings
      add constraint marketplace_listings_id_business_unique
      unique (id, business_id);
  end if;
end;
$constraint$;

create table if not exists public.marketplace_listing_media (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  listing_id uuid not null
    references public.marketplace_listings(id) on delete cascade,
  business_id uuid not null
    references public.businesses(id) on delete cascade,
  object_path text not null unique,
  media_kind text not null check (media_kind in ('photo', 'video')),
  content_type text not null
    check (content_type in ('image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm')),
  byte_size bigint not null check (byte_size > 0),
  sort_order integer not null default 0 check (sort_order >= 0),
  created_at timestamptz not null default pg_catalog.now(),
  constraint marketplace_listing_media_owner_listing_fk
    foreign key (listing_id, business_id)
    references public.marketplace_listings(id, business_id)
    on delete cascade
);

alter table public.marketplace_listing_media add column if not exists listing_id uuid references public.marketplace_listings(id) on delete cascade;
alter table public.marketplace_listing_media add column if not exists business_id uuid references public.businesses(id) on delete cascade;
alter table public.marketplace_listing_media add column if not exists object_path text;
alter table public.marketplace_listing_media add column if not exists media_kind text;
alter table public.marketplace_listing_media add column if not exists content_type text;
alter table public.marketplace_listing_media add column if not exists byte_size bigint;
alter table public.marketplace_listing_media add column if not exists sort_order integer default 0;
alter table public.marketplace_listing_media add column if not exists created_at timestamptz default pg_catalog.now();

create index if not exists marketplace_listing_media_listing_sort_idx
  on public.marketplace_listing_media (listing_id, sort_order, created_at);
create index if not exists marketplace_listing_media_business_idx
  on public.marketplace_listing_media (business_id);

create or replace function private.enforce_marketplace_media_limits()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
declare
  existing_photos integer;
  existing_videos integer;
begin
  perform 1
  from public.marketplace_listings
  where id = new.listing_id
    and business_id = new.business_id
  for update;

  if not found then
    raise exception 'Listing is unavailable for media';
  end if;

  select
    count(*) filter (where media_kind = 'photo'),
    count(*) filter (where media_kind = 'video')
  into existing_photos, existing_videos
  from public.marketplace_listing_media
  where listing_id = new.listing_id;

  if new.media_kind = 'photo'
     and (new.byte_size > 8388608 or existing_photos >= 5) then
    raise exception 'Listing photo count or size limit exceeded';
  end if;

  if new.media_kind = 'video'
     and (new.byte_size > 41943040 or existing_videos >= 1) then
    raise exception 'Listing video count or size limit exceeded';
  end if;

  return new;
end;
$function$;

revoke all on function private.enforce_marketplace_media_limits()
  from public, anon, authenticated;

create or replace trigger enforce_marketplace_media_limits_before_insert
  before insert on public.marketplace_listing_media
  for each row
  execute function private.enforce_marketplace_media_limits();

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
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
declare
  listing_name text;
  object_metadata jsonb;
  expected_extension text;
  registered_media public.marketplace_listing_media;
begin
  select seller_business_name
    into listing_name
  from public.marketplace_listings
  where id = p_listing_id
    and business_id = p_business_id;

  if listing_name is null
     or not (select private.marketplace_owner_can_manage(
       p_business_id,
       listing_name
     )) then
    raise exception 'Only an active owner of an active, paid business can register listing media'
      using errcode = '42501';
  end if;

  expected_extension := case p_content_type
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
    when 'image/webp' then 'webp'
    when 'video/mp4' then 'mp4'
    when 'video/webm' then 'webm'
    else null
  end;

  if expected_extension is null
     or p_object_path <> pg_catalog.format(
       '%s/%s/%s.%s',
       p_business_id,
       p_listing_id,
       p_id,
       expected_extension
     ) then
    raise exception 'Marketplace media path or content type is invalid';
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
    raise exception 'Uploaded Marketplace media object metadata is inconsistent';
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

create table if not exists public.marketplace_conversations (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  listing_id uuid not null
    references public.marketplace_listings(id) on delete cascade,
  buyer_user_id uuid not null references auth.users(id) on delete cascade,
  seller_business_id uuid not null
    references public.businesses(id) on delete cascade,
  seller_user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default pg_catalog.now(),
  last_message_at timestamptz not null default pg_catalog.now(),
  constraint marketplace_conversation_listing_business_fk
    foreign key (listing_id, seller_business_id)
    references public.marketplace_listings(id, business_id)
    on delete cascade,
  constraint marketplace_conversation_buyer_seller_differ
    check (buyer_user_id <> seller_user_id),
  constraint marketplace_conversation_one_buyer_per_listing
    unique (listing_id, buyer_user_id)
);

alter table public.marketplace_conversations add column if not exists listing_id uuid references public.marketplace_listings(id) on delete cascade;
alter table public.marketplace_conversations add column if not exists buyer_user_id uuid references auth.users(id) on delete cascade;
alter table public.marketplace_conversations add column if not exists seller_business_id uuid references public.businesses(id) on delete cascade;
alter table public.marketplace_conversations add column if not exists seller_user_id uuid references auth.users(id) on delete cascade;
alter table public.marketplace_conversations add column if not exists created_at timestamptz default pg_catalog.now();
alter table public.marketplace_conversations add column if not exists last_message_at timestamptz default pg_catalog.now();

create index if not exists marketplace_conversations_buyer_recent_idx
  on public.marketplace_conversations (buyer_user_id, last_message_at desc);
create index if not exists marketplace_conversations_seller_recent_idx
  on public.marketplace_conversations (seller_user_id, last_message_at desc);

create table if not exists public.marketplace_messages (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  conversation_id uuid not null
    references public.marketplace_conversations(id) on delete cascade,
  sender_user_id uuid not null references auth.users(id) on delete cascade,
  body text not null check (
    char_length(pg_catalog.btrim(body)) between 1 and 4000
  ),
  created_at timestamptz not null default pg_catalog.now(),
  read_at timestamptz
);

alter table public.marketplace_messages add column if not exists conversation_id uuid references public.marketplace_conversations(id) on delete cascade;
alter table public.marketplace_messages add column if not exists sender_user_id uuid references auth.users(id) on delete cascade;
alter table public.marketplace_messages add column if not exists body text;
alter table public.marketplace_messages add column if not exists created_at timestamptz default pg_catalog.now();
alter table public.marketplace_messages add column if not exists read_at timestamptz;

create index if not exists marketplace_messages_conversation_created_idx
  on public.marketplace_messages (conversation_id, created_at);
create index if not exists marketplace_messages_unread_idx
  on public.marketplace_messages (conversation_id, sender_user_id)
  where read_at is null;

create or replace function private.marketplace_listing_is_eligible(p_listing_id uuid)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_listings as listing
    join public.businesses as business
      on business.id = listing.business_id
    where listing.id = p_listing_id
      and listing.is_published is true
      and business.status = 'active'
      and business.payment_status = 'paid'
  );
$function$;

create or replace function private.marketplace_conversation_participant(
  p_conversation_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_conversations as conversation
    where conversation.id = p_conversation_id
      and (
        conversation.buyer_user_id = (select auth.uid())
        or exists (
          select 1
          from public.business_members as seller
          join public.businesses as business
            on business.id = seller.business_id
          where seller.business_id = conversation.seller_business_id
            and seller.user_id = (select auth.uid())
            and seller.role = 'owner'
            and coalesce(seller.active, true) is true
            and coalesce(seller.status, 'active') = 'active'
            and business.status = 'active'
            and business.payment_status = 'paid'
        )
      )
  );
$function$;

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
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
  select
    p_buyer_user_id = (select auth.uid())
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
      join public.businesses as business
        on business.id = listing.business_id
      join public.business_members as seller
        on seller.business_id = business.id
      where listing.id = p_listing_id
        and listing.business_id = p_seller_business_id
        and listing.is_published is true
        and business.status = 'active'
        and business.payment_status = 'paid'
        and seller.user_id = p_seller_user_id
        and seller.role = 'owner'
        and coalesce(seller.active, true) is true
        and coalesce(seller.status, 'active') = 'active'
    );
$function$;

create or replace function private.marketplace_media_is_public(p_object_path text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_listing_media as media
    join public.marketplace_listings as listing
      on listing.id = media.listing_id
    join public.businesses as business
      on business.id = listing.business_id
    where media.object_path = p_object_path
      and listing.is_published is true
      and business.status = 'active'
      and business.payment_status = 'paid'
  );
$function$;

create or replace function private.marketplace_media_owner_can_manage(p_object_path text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_listing_media as media
    join public.marketplace_listings as listing
      on listing.id = media.listing_id
    where media.object_path = p_object_path
      and (select private.marketplace_owner_can_manage(
        listing.business_id,
        listing.seller_business_name
      ))
  );
$function$;

create or replace function private.marketplace_message_can_be_marked_read(
  p_message_id uuid,
  p_conversation_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
  select exists (
    select 1
    from public.marketplace_messages as message
    join public.marketplace_conversations as conversation
      on conversation.id = message.conversation_id
    where message.id = p_message_id
      and message.conversation_id = p_conversation_id
      and message.sender_user_id <> (select auth.uid())
      and (select private.marketplace_conversation_participant(
        conversation.id
      ))
  );
$function$;

create or replace function private.marketplace_touch_conversation()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
set row_security = off
as $function$
begin
  update public.marketplace_conversations
  set last_message_at = new.created_at
  where id = new.conversation_id;
  return new;
end;
$function$;

revoke all on function private.marketplace_listing_is_eligible(uuid)
  from public, anon, authenticated;
revoke all on function private.marketplace_conversation_participant(uuid)
  from public, anon, authenticated;
revoke all on function private.marketplace_can_start_conversation(uuid, uuid, uuid, uuid)
  from public, anon, authenticated;
revoke all on function private.marketplace_media_is_public(text)
  from public, anon, authenticated;
revoke all on function private.marketplace_media_owner_can_manage(text)
  from public, anon, authenticated;
revoke all on function private.marketplace_message_can_be_marked_read(uuid, uuid)
  from public, anon, authenticated;
revoke all on function private.marketplace_touch_conversation()
  from public, anon, authenticated;
revoke all on function public.register_marketplace_media(
  uuid, uuid, uuid, text, text, text, bigint, integer
) from public, anon, authenticated;
grant execute on function private.marketplace_listing_is_eligible(uuid)
  to anon, authenticated;
grant execute on function private.marketplace_conversation_participant(uuid)
  to authenticated;
grant execute on function private.marketplace_can_start_conversation(uuid, uuid, uuid, uuid)
  to authenticated;
grant execute on function private.marketplace_media_is_public(text)
  to anon, authenticated;
grant execute on function private.marketplace_media_owner_can_manage(text)
  to authenticated;
grant execute on function private.marketplace_message_can_be_marked_read(uuid, uuid)
  to authenticated;
grant execute on function public.register_marketplace_media(
  uuid, uuid, uuid, text, text, text, bigint, integer
) to authenticated;

alter table public.marketplace_listing_media enable row level security;
alter table public.marketplace_conversations enable row level security;
alter table public.marketplace_messages enable row level security;

revoke all on public.marketplace_listing_media,
  public.marketplace_conversations,
  public.marketplace_messages
  from public, anon, authenticated;

grant select (
  id, listing_id, business_id, object_path, media_kind,
  content_type, byte_size, sort_order, created_at
) on public.marketplace_listing_media to anon, authenticated;
grant delete on public.marketplace_listing_media to authenticated;
grant select on public.marketplace_conversations to authenticated;
grant insert (
  listing_id, buyer_user_id, seller_business_id, seller_user_id
) on public.marketplace_conversations to authenticated;
grant select on public.marketplace_messages to authenticated;
grant insert (
  conversation_id, sender_user_id, body
) on public.marketplace_messages to authenticated;
revoke update on table public.marketplace_messages from authenticated;
grant update (read_at) on table public.marketplace_messages to authenticated;

drop policy if exists "Eligible listing media is public" on public.marketplace_listing_media;
create policy "Eligible listing media is public"
  on public.marketplace_listing_media
  for select to anon, authenticated
  using (
    (select private.marketplace_listing_is_eligible(listing_id))
  );

drop policy if exists "Owners can read their listing media" on public.marketplace_listing_media;
create policy "Owners can read their listing media"
  on public.marketplace_listing_media
  for select to authenticated
  using (
    (select private.marketplace_owner_can_manage(
      business_id,
      (select listing.seller_business_name
       from public.marketplace_listings as listing
       where listing.id = marketplace_listing_media.listing_id)
    ))
  );

drop policy if exists "Owners can delete their listing media" on public.marketplace_listing_media;
create policy "Owners can delete their listing media"
  on public.marketplace_listing_media
  for delete to authenticated
  using (
    (select private.marketplace_owner_can_manage(
      business_id,
      (select listing.seller_business_name
       from public.marketplace_listings as listing
       where listing.id = marketplace_listing_media.listing_id)
    ))
  );

drop policy if exists "Conversation participants can read conversations" on public.marketplace_conversations;
create policy "Conversation participants can read conversations"
  on public.marketplace_conversations
  for select to authenticated
  using (
    (select private.marketplace_conversation_participant(id))
  );

drop policy if exists "Buyers can start eligible listing conversations" on public.marketplace_conversations;
create policy "Buyers can start eligible listing conversations"
  on public.marketplace_conversations
  for insert to authenticated
  with check (
    (select private.marketplace_can_start_conversation(
      listing_id,
      buyer_user_id,
      seller_business_id,
      seller_user_id
    ))
  );

drop policy if exists "Conversation participants can read messages" on public.marketplace_messages;
create policy "Conversation participants can read messages"
  on public.marketplace_messages
  for select to authenticated
  using (
    (select private.marketplace_conversation_participant(conversation_id))
  );

drop policy if exists "Participants can send their own messages" on public.marketplace_messages;
create policy "Participants can send their own messages"
  on public.marketplace_messages
  for insert to authenticated
  with check (
    sender_user_id = (select auth.uid())
    and (select private.marketplace_conversation_participant(conversation_id))
  );

drop policy if exists marketplace_messages_participant_update on public.marketplace_messages;
create policy marketplace_messages_participant_update
  on public.marketplace_messages
  for update to authenticated
  using (
    read_at is null
    and sender_user_id <> (select auth.uid())
    and (select private.marketplace_message_can_be_marked_read(
      id,
      conversation_id
    ))
  )
  with check (
    read_at is not null
    and sender_user_id <> (select auth.uid())
    and (select private.marketplace_message_can_be_marked_read(
      id,
      conversation_id
    ))
  );

create or replace trigger update_marketplace_conversation_activity
  after insert on public.marketplace_messages
  for each row
  execute function private.marketplace_touch_conversation();

insert into storage.buckets (
  id, name, public, file_size_limit, allowed_mime_types
)
values (
  'marketplace-media',
  'marketplace-media',
  false,
  41943040,
  array['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm']
)
on conflict (id) do update set
  public = excluded.public,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Published listing media objects are readable" on storage.objects;
create policy "Published listing media objects are readable"
  on storage.objects
  for select to anon, authenticated
  using (
    bucket_id = 'marketplace-media'
    and (select private.marketplace_media_is_public(name))
  );

drop policy if exists "Owners can read their private listing media objects" on storage.objects;
create policy "Owners can read their private listing media objects"
  on storage.objects
  for select to authenticated
  using (
    bucket_id = 'marketplace-media'
    and (select private.marketplace_media_owner_can_manage(name))
  );

do $realtime$
begin
  if pg_catalog.to_regclass('pg_catalog.pg_publication') is not null
     and exists (
       select 1 from pg_catalog.pg_publication
       where pubname = 'supabase_realtime'
     ) then
    if not exists (
      select 1 from pg_catalog.pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'marketplace_conversations'
    ) then
      alter publication supabase_realtime
        add table public.marketplace_conversations;
    end if;
    if not exists (
      select 1 from pg_catalog.pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'marketplace_messages'
    ) then
      alter publication supabase_realtime
        add table public.marketplace_messages;
    end if;
  end if;
end;
$realtime$;

commit;
