"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";

import {
  createMarketplaceMediaUrls,
  formatMarketplacePrice,
  getListingMedia,
  getMarketplaceListings,
  type MarketplaceListing,
  type MarketplaceMedia,
} from "@/app/lib/marketplace";
import { isValidUuid } from "@/app/lib/security/validation";

type CoverMedia = MarketplaceMedia & { url: string };

export default function MarketplaceBusinessPage() {
  const params = useParams<{ businessId: string }>();
  const [listings, setListings] = useState<MarketplaceListing[]>([]);
  const [covers, setCovers] = useState<Record<string, CoverMedia>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (!isValidUuid(params.businessId)) {
          if (!cancelled) setListings([]);
          return;
        }
        const items = (await getMarketplaceListings({ businessId: params.businessId }))
          .filter((listing) => listing.is_published);
        const media = await getListingMedia(items.map((item) => item.id));
        const coverItems = items.flatMap((listing) => {
          const cover = media.find((item) => item.listing_id === listing.id);
          return cover ? [{ listingId: listing.id, cover }] : [];
        });
        const signedMap = await createMarketplaceMediaUrls(
          coverItems.map((entry) => entry.cover.object_path),
        );
        const coverMap: Record<string, CoverMedia> = {};
        for (const entry of coverItems) {
          const url = signedMap[entry.cover.object_path];
          if (url) {
            coverMap[entry.listingId] = {
              ...entry.cover,
              url,
            };
          }
        }
        if (!cancelled) {
          setListings(items);
          setCovers(coverMap);
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Unable to load storefront.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [params.businessId]);

  const sellerName = useMemo(() => listings[0]?.seller_business_name ?? "Business storefront", [listings]);

  return (
    <main className="min-h-screen bg-slate-50">
      <header className="border-b bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-4 sm:px-6">
          <Link href="/marketplace" className="font-bold text-emerald-900">← Marketplace</Link>
          <span className="text-sm text-slate-500">Seller storefront</span>
        </div>
      </header>
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6">
        <section className="mb-8 rounded-3xl bg-emerald-950 p-7 text-white sm:p-10">
          <p className="text-sm font-semibold uppercase tracking-[0.2em] text-emerald-200">Business storefront</p>
          <h1 className="mt-3 text-3xl font-extrabold">{sellerName}</h1>
          <p className="mt-2 text-emerald-100">Published Marketplace listings</p>
        </section>
        {error && <p role="alert" className="rounded-xl bg-red-50 p-4 text-red-800">{error}</p>}
        {loading ? (
          <div className="grid animate-pulse gap-5 sm:grid-cols-2 lg:grid-cols-3">{[0, 1, 2].map((item) => <div key={item} className="h-72 rounded-3xl bg-white" />)}</div>
        ) : !error && listings.length === 0 ? (
          <div className="rounded-3xl bg-white p-12 text-center text-slate-600">No published listings are available.</div>
        ) : (
          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {listings.map((listing) => (
              <Link key={listing.id} href={`/marketplace/listing/${listing.id}`} className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm hover:shadow-md">
                <div className="aspect-[4/3] bg-slate-100">
                  {covers[listing.id]?.media_kind === "photo" ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={covers[listing.id].url} alt={listing.product_name} loading="lazy" className="h-full w-full object-cover" />
                  ) : covers[listing.id]?.media_kind === "video" ? (
                    <video src={covers[listing.id].url} preload="none" className="h-full w-full object-cover" />
                  ) : <div className="flex h-full items-center justify-center text-5xl">📦</div>}
                </div>
                <div className="p-5">
                  <p className="text-xs font-bold uppercase tracking-wider text-emerald-800">{listing.category}</p>
                  <h2 className="mt-2 text-lg font-bold text-slate-900">{listing.product_name}</h2>
                  <p className="mt-2 line-clamp-2 text-sm text-slate-500">{listing.description}</p>
                  <p className="mt-4 font-extrabold text-emerald-900">{formatMarketplacePrice(listing.price_rwf)}</p>
                </div>
              </Link>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
