"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";

import { getCurrentUser, resolveCurrentAuthState, type User } from "@/app/lib/auth";
import {
  createMarketplaceMediaUrls,
  formatMarketplacePrice,
  getListingMedia,
  getMarketplaceListings,
  type MarketplaceListing,
  type MarketplaceMedia,
} from "@/app/lib/marketplace";
import { isValidUuid } from "@/app/lib/security/validation";
import { supabase } from "@/app/lib/supabase";

type DisplayMedia = MarketplaceMedia & { url: string };

export default function MarketplaceListingPage() {
  const params = useParams<{ listingId: string }>();
  const router = useRouter();
  const [listing, setListing] = useState<MarketplaceListing | null>(null);
  const [media, setMedia] = useState<DisplayMedia[]>([]);
  const [selected, setSelected] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [contacting, setContacting] = useState(false);
  const [viewer, setViewer] = useState<User | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        if (!isValidUuid(params.listingId)) {
          if (!cancelled) setError("This listing is unavailable.");
          return;
        }
        const { data: authData } = await supabase.auth.getUser();
        const verifiedAuthUser = authData.user ?? null;
        let currentUser: User | null = null;
        if (verifiedAuthUser) {
          const cachedUser = getCurrentUser();
          if (cachedUser && cachedUser.id === verifiedAuthUser.id) {
            currentUser = cachedUser;
          } else {
            const authState = await resolveCurrentAuthState();
            if (authState.user && authState.user.id === verifiedAuthUser.id) {
              currentUser = authState.user;
            }
          }
        }
        if (!cancelled) setViewer(currentUser);
        const listings = await getMarketplaceListings({ listingId: params.listingId });
        const found = listings.find((item) =>
          item.is_published ||
          (currentUser?.role === "owner" &&
            currentUser.businessId === item.business_id),
        );
        if (!found) {
          if (!cancelled) setError("This listing is unavailable.");
          return;
        }
        const metadata = await getListingMedia([found.id]);
        const signedMap = await createMarketplaceMediaUrls(
          metadata.map((item) => item.object_path),
        );
        const urls = metadata
          .filter((item) => Boolean(signedMap[item.object_path]))
          .map((item) => ({
            ...item,
            url: signedMap[item.object_path],
          }));
        if (!cancelled) {
          setListing(found);
          setMedia(urls);
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Unable to load listing.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [params.listingId]);

  async function contactSeller() {
    setError("");
    const { data } = await supabase.auth.getSession();
    const token = data.session?.access_token;
    if (!token) {
      const nextTarget = `/marketplace/listing/${encodeURIComponent(listing?.id ?? String(params.listingId))}`;
      router.push(`/auth?next=${encodeURIComponent(nextTarget)}`);
      return;
    }
    setContacting(true);
    try {
      const response = await fetch("/api/marketplace/conversations", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ listingId: listing?.id }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        conversationId?: string;
        error?: string;
      };
      if (!response.ok || !result.conversationId) {
        throw new Error(result.error || "Could not start a conversation.");
      }
      router.push(`/marketplace/messages/${result.conversationId}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not contact seller.");
    } finally {
      setContacting(false);
    }
  }

  const activeMedia = media[selected];
  const ownListing = Boolean(
    listing && viewer?.role === "owner" && viewer.businessId === listing.business_id,
  );
  const sameBusinessMember = Boolean(
    listing && viewer?.businessId && viewer.businessId === listing.business_id,
  );

  return (
    <main className="min-h-screen bg-slate-50">
      <header className="border-b bg-white">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-4 sm:px-6">
          <Link href="/marketplace" className="font-bold text-emerald-900">← Marketplace</Link>
          <Link href="/marketplace/messages" className="text-sm font-semibold text-slate-700">Messages</Link>
        </div>
      </header>
      <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6 sm:py-10">
        {loading ? (
          <div className="grid animate-pulse gap-8 lg:grid-cols-2">
            <div className="aspect-square rounded-3xl bg-slate-200" />
            <div className="h-96 rounded-3xl bg-white" />
          </div>
        ) : error || !listing ? (
          <div role="alert" className="rounded-2xl bg-red-50 p-6 text-red-800">{error || "Listing unavailable."}</div>
        ) : (
          <div className="grid gap-8 lg:grid-cols-[1.15fr_0.85fr]">
            <section aria-label="Product media">
              <div className="overflow-hidden rounded-3xl bg-slate-100">
                {activeMedia?.media_kind === "video" ? (
                  <video key={activeMedia.id} src={activeMedia.url} controls preload="metadata" className="aspect-square w-full object-contain" />
                ) : activeMedia ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={activeMedia.url} alt={listing.product_name} className="aspect-square w-full object-cover" />
                ) : (
                  <div className="flex aspect-square items-center justify-center text-7xl" aria-label="No product photos yet">📦</div>
                )}
              </div>
              {media.length > 1 && (
                <div className="mt-3 flex gap-3 overflow-x-auto pb-2">
                  {media.map((item, index) => (
                    <button key={item.id} type="button" aria-label={`Show media ${index + 1}`} aria-pressed={index === selected} onClick={() => setSelected(index)} className={`relative h-20 w-20 shrink-0 overflow-hidden rounded-xl border-2 ${index === selected ? "border-emerald-700" : "border-transparent"}`}>
                      {item.media_kind === "photo" ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={item.url} alt="" loading="lazy" className="h-full w-full object-cover" />
                      ) : <span className="flex h-full items-center justify-center bg-slate-200 text-2xl">▶</span>}
                    </button>
                  ))}
                </div>
              )}
            </section>
            <section className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm sm:p-8">
              <span className="rounded-full bg-emerald-50 px-3 py-1 text-xs font-bold text-emerald-900">{listing.category}</span>
              <h1 className="mt-4 text-3xl font-extrabold tracking-tight text-slate-950">{listing.product_name}</h1>
              <p className="mt-3 text-3xl font-extrabold text-emerald-900">{formatMarketplacePrice(listing.price_rwf)}</p>
              <p className="mt-6 whitespace-pre-wrap leading-7 text-slate-600">{listing.description}</p>
              <div className="mt-8 border-t border-slate-100 pt-5">
                <p className="text-xs font-bold uppercase tracking-wider text-slate-400">Seller</p>
                <Link href={`/marketplace/business/${listing.business_id}`} className="mt-2 inline-block text-lg font-bold text-slate-900 hover:text-emerald-800">{listing.seller_business_name} →</Link>
              </div>
              {error && <p role="alert" className="mt-5 rounded-xl bg-red-50 p-3 text-sm text-red-800">{error}</p>}
              {listing.is_published && !sameBusinessMember ? (
                <>
                  <button type="button" disabled={contacting} onClick={() => void contactSeller()} className="mt-7 w-full rounded-full bg-emerald-800 px-6 py-3.5 font-bold text-white hover:bg-emerald-900 disabled:opacity-60">
                    {contacting ? "Opening conversation..." : "Contact seller"}
                  </button>
                  <p className="mt-3 text-center text-xs text-slate-500">Private messages are visible only to the conversation participants.</p>
                </>
              ) : (
                <p className="mt-7 rounded-xl bg-slate-100 p-4 text-sm text-slate-600">
                  {ownListing && !listing.is_published
                    ? "This listing is hidden from public visitors."
                    : "Members of a business cannot start a buyer conversation with their own listing."}
                </p>
              )}
            </section>
          </div>
        )}
      </div>
    </main>
  );
}
