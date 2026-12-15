import { supabase } from "@/app/lib/supabase";

export type MarketplaceListing = {
  id: string;
  business_id: string;
  seller_business_name: string;
  product_name: string;
  description: string;
  price_rwf: number;
  category: string;
  is_published: boolean;
  created_at: string;
};

export type MarketplaceMedia = {
  id: string;
  listing_id: string;
  business_id: string;
  object_path: string;
  media_kind: "photo" | "video";
  content_type: string;
  byte_size: number;
  sort_order: number;
  created_at: string;
};

export const MARKETPLACE_LISTING_COLUMNS =
  "id,business_id,seller_business_name,product_name,description,price_rwf,category,is_published,created_at";

export const MARKETPLACE_MEDIA_COLUMNS =
  "id,listing_id,business_id,object_path,media_kind,content_type,byte_size,sort_order,created_at";

const MARKETPLACE_MEDIA_URL_TTL_SECONDS = 5 * 60;
const DEFAULT_LISTINGS_LIMIT = 50;
const MAX_LISTINGS_LIMIT = 100;

export function parseMarketplaceListing(
  value: unknown,
): MarketplaceListing | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const row = value as Record<string, unknown>;
  const price = Number(row.price_rwf);

  if (
    typeof row.id !== "string" ||
    typeof row.business_id !== "string" ||
    typeof row.seller_business_name !== "string" ||
    typeof row.product_name !== "string" ||
    typeof row.description !== "string" ||
    !Number.isSafeInteger(price) ||
    price < 1 ||
    typeof row.category !== "string" ||
    typeof row.is_published !== "boolean" ||
    typeof row.created_at !== "string"
  ) {
    return null;
  }

  return {
    id: row.id,
    business_id: row.business_id,
    seller_business_name: row.seller_business_name,
    product_name: row.product_name,
    description: row.description,
    price_rwf: price,
    category: row.category,
    is_published: row.is_published,
    created_at: row.created_at,
  };
}

export function parseMarketplaceMedia(
  value: unknown,
): MarketplaceMedia | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const row = value as Record<string, unknown>;
  const byteSize = Number(row.byte_size);
  const sortOrder = Number(row.sort_order);

  if (
    typeof row.id !== "string" ||
    typeof row.listing_id !== "string" ||
    typeof row.business_id !== "string" ||
    typeof row.object_path !== "string" ||
    (row.media_kind !== "photo" && row.media_kind !== "video") ||
    typeof row.content_type !== "string" ||
    !Number.isSafeInteger(byteSize) ||
    !Number.isSafeInteger(sortOrder) ||
    typeof row.created_at !== "string"
  ) {
    return null;
  }

  return {
    id: row.id,
    listing_id: row.listing_id,
    business_id: row.business_id,
    object_path: row.object_path,
    media_kind: row.media_kind,
    content_type: row.content_type,
    byte_size: byteSize,
    sort_order: sortOrder,
    created_at: row.created_at,
  };
}

export function formatMarketplacePrice(value: number): string {
  return `${new Intl.NumberFormat("en-RW").format(value)} RWF`;
}

export async function createMarketplaceMediaUrl(
  objectPath: string,
): Promise<string> {
  const { data, error } = await supabase.storage
    .from("marketplace-media")
    .createSignedUrl(objectPath, MARKETPLACE_MEDIA_URL_TTL_SECONDS);

  if (error) {
    throw new Error(error.message);
  }

  return data.signedUrl;
}

/**
 * Batch-generates signed URLs in a single Storage request to avoid N+1 signing calls.
 */
export async function createMarketplaceMediaUrls(
  objectPaths: string[],
): Promise<Record<string, string>> {
  const uniquePaths = Array.from(
    new Set(objectPaths.map((item) => item.trim()).filter(Boolean)),
  );
  if (uniquePaths.length === 0) {
    return {};
  }

  const { data, error } = await supabase.storage
    .from("marketplace-media")
    .createSignedUrls(uniquePaths, MARKETPLACE_MEDIA_URL_TTL_SECONDS);

  if (error) {
    throw new Error(error.message);
  }

  const signedMap: Record<string, string> = {};
  for (const entry of data ?? []) {
    if (entry.path && entry.signedUrl) {
      signedMap[entry.path] = entry.signedUrl;
    }
  }

  return signedMap;
}

export async function getMarketplaceListings(
  query: {
    businessId?: string;
    listingId?: string;
    limit?: number;
    offset?: number;
  } = {},
): Promise<MarketplaceListing[]> {
  const safeLimit = Math.min(
    MAX_LISTINGS_LIMIT,
    Math.max(1, Math.floor(query.limit ?? DEFAULT_LISTINGS_LIMIT)),
  );
  const safeOffset = Math.max(0, Math.floor(query.offset ?? 0));

  let request = supabase
    .from("marketplace_listings")
    .select(MARKETPLACE_LISTING_COLUMNS)
    .order("created_at", { ascending: false })
    .range(safeOffset, safeOffset + safeLimit - 1);

  if (query.businessId) {
    request = request.eq("business_id", query.businessId);
  }

  if (query.listingId) {
    request = request.eq("id", query.listingId);
  }

  const { data, error } = await request;
  if (error) {
    throw new Error(error.message);
  }

  const listings: MarketplaceListing[] = [];
  for (const row of data ?? []) {
    const listing = parseMarketplaceListing(row);
    if (!listing) {
      throw new Error("Marketplace returned invalid listing data.");
    }
    listings.push(listing);
  }

  return listings;
}

export async function getListingMedia(
  listingIds: string[],
): Promise<MarketplaceMedia[]> {
  if (listingIds.length === 0) {
    return [];
  }

  const { data, error } = await supabase
    .from("marketplace_listing_media")
    .select(MARKETPLACE_MEDIA_COLUMNS)
    .in("listing_id", listingIds)
    .order("sort_order", { ascending: true });

  if (error) {
    throw new Error(error.message);
  }

  const media: MarketplaceMedia[] = [];
  for (const row of data ?? []) {
    const item = parseMarketplaceMedia(row);
    if (!item) {
      throw new Error("Marketplace returned invalid media data.");
    }
    media.push(item);
  }

  return media;
}
