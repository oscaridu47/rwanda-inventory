"use client";

import {
  useEffect,
  useMemo,
  useState,
  type FormEvent,
} from "react";
import Link from "next/link";

import {
  getCurrentBusiness,
  getCurrentUser,
  resolveCurrentAuthState,
  type CachedBusiness,
  type User,
} from "@/app/lib/auth";
import {
  createMarketplaceMediaUrl,
  createMarketplaceMediaUrls,
  formatMarketplacePrice,
  getListingMedia,
  getMarketplaceListings,
  MARKETPLACE_LISTING_COLUMNS,
  parseMarketplaceMedia,
  parseMarketplaceListing,
  type MarketplaceListing,
  type MarketplaceMedia,
} from "@/app/lib/marketplace";
import {
  isBusinessSubscriptionActive,
  sanitizeMarketplaceListingInput,
} from "@/app/lib/security/validation";
import { supabase } from "@/app/lib/supabase";

type ListingForm = {
  productName: string;
  description: string;
  priceRwf: string;
  category: string;
};

type DisplayMedia = MarketplaceMedia & { url: string };

const EMPTY_FORM: ListingForm = {
  productName: "",
  description: "",
  priceRwf: "",
  category: "",
};

const MAX_PHOTOS = 5;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const MAX_VIDEO_BYTES = 40 * 1024 * 1024;

function displayError(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error.code === "42P01" || error.code === "PGRST205")
  ) {
    return "Marketplace database setup is incomplete. Apply the reviewed migrations and refresh the API schema before using this feature.";
  }

  return error instanceof Error
    ? error.message
    : "The marketplace request could not be completed.";
}

async function readFileHeaderBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.slice(0, 256).arrayBuffer());
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return window.btoa(binary);
}

export default function MarketplacePage() {
  const [user, setUser] = useState<User | null>(null);
  const [signedInUserId, setSignedInUserId] = useState<string | null>(null);
  const [business, setBusiness] = useState<CachedBusiness | null>(null);
  const [listings, setListings] = useState<MarketplaceListing[]>([]);
  const [media, setMedia] = useState<DisplayMedia[]>([]);
  const [photos, setPhotos] = useState<File[]>([]);
  const [photoPreviewUrls, setPhotoPreviewUrls] = useState<string[]>([]);
  const [video, setVideo] = useState<File | null>(null);
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [formError, setFormError] = useState("");
  const [search, setSearch] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [form, setForm] = useState<ListingForm>(EMPTY_FORM);
  const [editingListing, setEditingListing] =
    useState<MarketplaceListing | null>(null);
  const [saving, setSaving] = useState(false);
  const [uploadProgress, setUploadProgress] = useState("");
  const [deletingId, setDeletingId] = useState<string | null>(null);

  async function refreshListings() {
    setLoading(true);
    setLoadError("");

    try {
      const loaded = await getMarketplaceListings();
      const loadedMedia = await getListingMedia(
        loaded.map((listing) => listing.id),
      );
      const coverItems = loaded.flatMap((listing) => {
        const item = loadedMedia.find((mediaItem) => mediaItem.listing_id === listing.id);
        return item ? [item] : [];
      });
      const signedUrls = await createMarketplaceMediaUrls(
        coverItems.map((item) => item.object_path),
      );
      const displayMedia = coverItems
        .filter((item) => Boolean(signedUrls[item.object_path]))
        .map((item) => ({
          ...item,
          url: signedUrls[item.object_path],
        }));
      setListings(loaded);
      setMedia(displayMedia);
    } catch (error) {
      setLoadError(displayError(error));
      setListings([]);
      setMedia([]);
    } finally {
      setLoading(false);
    }
  }

  async function togglePublication(listing: MarketplaceListing) {
    if (
      !user?.businessId ||
      user.role !== "owner" ||
      user.businessId !== listing.business_id
    ) {
      setLoadError("Only your business owner account can change this listing's publication status.");
      return;
    }

    const nextPublished = !listing.is_published;
    const action = nextPublished ? "publish" : "hide";
    if (!window.confirm(`${nextPublished ? "Publish" : "Hide"} "${listing.product_name}"?`)) {
      return;
    }

    setLoadError("");
    try {
      const { data, error } = await supabase
        .from("marketplace_listings")
        .update({ is_published: nextPublished })
        .eq("id", listing.id)
        .eq("business_id", user.businessId)
        .select(MARKETPLACE_LISTING_COLUMNS)
        .maybeSingle();
      if (error) throw error;
      const updated = parseMarketplaceListing(data);
      if (!updated) throw new Error(`Listing could not be ${action}ed.`);
      setListings((items) =>
        items.map((item) => item.id === updated.id ? updated : item),
      );
    } catch (error) {
      setLoadError(displayError(error));
    }
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const { data: authData } = await supabase.auth.getUser();
      const verifiedAuthUser = authData.user ?? null;

      let resolvedUser: User | null = null;
      let resolvedBusiness: CachedBusiness | null = null;

      if (verifiedAuthUser) {
        const cachedUser = getCurrentUser();
        if (cachedUser && cachedUser.id === verifiedAuthUser.id) {
          resolvedUser = cachedUser;
          if (resolvedUser.role === "owner" && resolvedUser.businessId) {
            try {
              resolvedBusiness = await getCurrentBusiness();
            } catch (error) {
              if (!cancelled) {
                setFormError(
                  `Unable to load your business profile: ${displayError(error)}`,
                );
              }
            }
          }
        } else {
          try {
            const authState = await resolveCurrentAuthState();
            if (authState.user && authState.user.id === verifiedAuthUser.id) {
              resolvedUser = authState.user;
              resolvedBusiness = authState.business;
            }
          } catch (error) {
            if (!cancelled) {
              setFormError(
                `Unable to load your business profile: ${displayError(error)}`,
              );
            }
          }
        }
      }

      if (!cancelled) {
        setSignedInUserId(verifiedAuthUser?.id ?? null);
        setUser(resolvedUser);
        setBusiness(resolvedBusiness);
      }

      await refreshListings();
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(
    () => () => {
      for (const url of photoPreviewUrls) URL.revokeObjectURL(url);
      if (videoPreviewUrl) URL.revokeObjectURL(videoPreviewUrl);
    },
    [photoPreviewUrls, videoPreviewUrl],
  );

  const categories = useMemo(
    () =>
      Array.from(
        new Set(listings.map((listing) => listing.category)),
      ).sort((a, b) => a.localeCompare(b)),
    [listings],
  );

  const visibleListings = useMemo(() => {
    const term = search.trim().toLocaleLowerCase();
    return listings.filter((listing) => {
      const canSeePrivate =
        user?.role === "owner" && user.businessId === listing.business_id;
      if (!listing.is_published && !canSeePrivate) return false;
      const matchesCategory =
        !categoryFilter || listing.category === categoryFilter;
      const matchesTerm =
        !term ||
        listing.product_name.toLocaleLowerCase().includes(term) ||
        listing.description.toLocaleLowerCase().includes(term) ||
        listing.seller_business_name.toLocaleLowerCase().includes(term);
      return matchesCategory && matchesTerm;
    });
  }, [categoryFilter, listings, search, user]);

  function updatePhotos(fileList: FileList | null) {
    const nextPhotos = Array.from(fileList ?? []);
    if (nextPhotos.length > MAX_PHOTOS) {
      setFormError(`Choose no more than ${MAX_PHOTOS} photos.`);
      return;
    }
    if (nextPhotos.some((file) => file.size > MAX_PHOTO_BYTES)) {
      setFormError("Each photo must be 8 MB or smaller.");
      return;
    }
    setFormError("");
    setPhotos(nextPhotos);
    setPhotoPreviewUrls(nextPhotos.map((file) => URL.createObjectURL(file)));
  }

  function updateVideo(file: File | null) {
    if (file && file.size > MAX_VIDEO_BYTES) {
      setFormError("The video must be 40 MB or smaller.");
      return;
    }
    setFormError("");
    setVideoPreviewUrl(file ? URL.createObjectURL(file) : null);
    setVideo(file);
  }

  function removeSelectedPhoto(index: number) {
    const remaining = photos.filter((_, photoIndex) => photoIndex !== index);
    setPhotos(remaining);
    setPhotoPreviewUrls(
      remaining.map((file) => URL.createObjectURL(file)),
    );
  }

  function resetForm() {
    setForm(EMPTY_FORM);
    setPhotos([]);
    setPhotoPreviewUrls([]);
    setVideo(null);
    setVideoPreviewUrl(null);
    setEditingListing(null);
    setFormError("");
    setUploadProgress("");
  }

  async function editListing(listing: MarketplaceListing) {
    setEditingListing(listing);
    setForm({
      productName: listing.product_name,
      description: listing.description,
      priceRwf: String(listing.price_rwf),
      category: listing.category,
    });
    setPhotos([]);
    setPhotoPreviewUrls([]);
    setVideo(null);
    setVideoPreviewUrl(null);
    setFormError("");
    try {
      const listingMedia = await getListingMedia([listing.id]);
      const signedUrls = await createMarketplaceMediaUrls(
        listingMedia.map((item) => item.object_path),
      );
      const displayMedia = listingMedia
        .filter((item) => Boolean(signedUrls[item.object_path]))
        .map((item) => ({
          ...item,
          url: signedUrls[item.object_path],
        }));
      setMedia((items) => [
        ...items.filter((item) => item.listing_id !== listing.id),
        ...displayMedia,
      ]);
    } catch (error) {
      setFormError(displayError(error));
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function uploadSelectedMedia(listingId: string) {
    const remainingPhotos = [...photos];
    const files = [
      ...photos.map((file) => ({ file, kind: "photo" as const })),
      ...(video ? [{ file: video, kind: "video" as const }] : []),
    ];

    for (const [index, item] of files.entries()) {
      setUploadProgress(`Uploading media ${index + 1} of ${files.length}...`);
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token;
      if (!token) {
        throw new Error("Your session expired. Sign in again before uploading media.");
      }

      const headerBase64 = await readFileHeaderBase64(item.file);

      // Step 1: Request server-authorized signed direct-to-Storage upload URL
      const prepareResponse = await fetch("/api/marketplace/media", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "prepare",
          listingId,
          kind: item.kind,
          fileSize: item.file.size,
          headerBase64,
        }),
      });
      const prepared = (await prepareResponse.json().catch(() => ({}))) as {
        error?: string;
        mediaId?: string;
        objectPath?: string;
        token?: string;
        contentType?: string;
      };
      if (
        !prepareResponse.ok ||
        !prepared.mediaId ||
        !prepared.objectPath ||
        !prepared.token ||
        !prepared.contentType
      ) {
        throw new Error(prepared.error || "Unable to authorize media upload.");
      }

      // Step 2: Upload binary directly to Supabase Storage (bypasses serverless body cap)
      const { error: storageUploadError } = await supabase.storage
        .from("marketplace-media")
        .uploadToSignedUrl(prepared.objectPath, prepared.token, item.file, {
          contentType: prepared.contentType,
        });
      if (storageUploadError) {
        throw new Error(storageUploadError.message || "Direct media upload failed.");
      }

      // Step 3: Server re-verifies stored magic bytes & size and registers DB metadata
      const finalizeResponse = await fetch("/api/marketplace/media", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "finalize",
          listingId,
          mediaId: prepared.mediaId,
          objectPath: prepared.objectPath,
          kind: item.kind,
        }),
      });
      const result = (await finalizeResponse.json().catch(() => ({}))) as {
        error?: string;
        media?: unknown;
        signedUrl?: string;
      };
      if (!finalizeResponse.ok) {
        throw new Error(result.error || "Media upload could not be finalized.");
      }
      const uploadedMedia = parseMarketplaceMedia(result.media);
      if (!uploadedMedia) {
        throw new Error("The upload completed but returned invalid media data.");
      }
      const signedUrl = result.signedUrl ||
        await createMarketplaceMediaUrl(uploadedMedia.object_path);
      const displayMedia: DisplayMedia = {
        ...uploadedMedia,
        url: signedUrl,
      };
      setMedia((current) => [
        ...current.filter((item) => item.id !== displayMedia.id),
        displayMedia,
      ]);
      if (item.kind === "photo") {
        const uploadedIndex = remainingPhotos.indexOf(item.file);
        if (uploadedIndex >= 0) remainingPhotos.splice(uploadedIndex, 1);
        setPhotos([...remainingPhotos]);
        setPhotoPreviewUrls(
          remainingPhotos.map((file) => URL.createObjectURL(file)),
        );
      } else {
        setVideo(null);
        setVideoPreviewUrl(null);
      }
    }
    setUploadProgress("");
  }

  async function submitListing(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError("");

    if (
      !user ||
      user.role !== "owner" ||
      !user.businessId ||
      !business ||
      !isBusinessSubscriptionActive(business)
    ) {
      setFormError(
        "Publishing requires an active, paid, unexpired business and its signed-in owner.",
      );
      return;
    }

    const validated = sanitizeMarketplaceListingInput({
      productName: form.productName,
      description: form.description,
      category: form.category,
      priceRwf: Number(form.priceRwf),
    });

    if (!validated.ok) {
      setFormError(validated.error);
      return;
    }

    const { productName, description, category, priceRwf } = validated;

    setSaving(true);
    try {
      const values = {
        product_name: productName,
        description,
        price_rwf: priceRwf,
        category,
      };

      let saved: MarketplaceListing;
      if (editingListing) {
        const { data, error } = await supabase
          .from("marketplace_listings")
          .update(values)
          .eq("id", editingListing.id)
          .eq("business_id", user.businessId)
          .select(MARKETPLACE_LISTING_COLUMNS)
          .maybeSingle();
        if (error) throw error;
        const parsed = parseMarketplaceListing(data);
        if (!parsed) {
          throw new Error("Listing update did not return a valid record.");
        }
        saved = parsed;
      } else {
        const { data, error } = await supabase
          .from("marketplace_listings")
          .insert({
            ...values,
            business_id: user.businessId,
            seller_business_name: business.businessName,
          })
          .select(MARKETPLACE_LISTING_COLUMNS)
          .single();
        if (error) throw error;
        const parsed = parseMarketplaceListing(data);
        if (!parsed) {
          throw new Error("Listing creation did not return a valid record.");
        }
        saved = parsed;
        setEditingListing(parsed);
        setListings((current) => [parsed, ...current.filter((item) => item.id !== parsed.id)]);
      }

      await uploadSelectedMedia(saved.id);
      resetForm();
      await refreshListings();
    } catch (error) {
      await refreshListings();
      setFormError(displayError(error));
    } finally {
      setSaving(false);
      setUploadProgress("");
    }
  }

  async function removeMedia(item: DisplayMedia) {
    if (!window.confirm("Remove this photo or video from the listing?")) {
      return;
    }
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) throw new Error("Sign in again to remove listing media.");

      const response = await fetch(
        `/api/marketplace/media?id=${encodeURIComponent(item.id)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
      );
      const result = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(result.error || "Unable to remove media.");
      setMedia((items) => items.filter((mediaItem) => mediaItem.id !== item.id));
    } catch (error) {
      setFormError(displayError(error));
    }
  }

  async function removeListing(listing: MarketplaceListing) {
    if (!user?.businessId || !window.confirm(`Remove "${listing.product_name}"?`)) {
      return;
    }

    setDeletingId(listing.id);
    setLoadError("");
    try {
      const { data: session } = await supabase.auth.getSession();
      const token = session.session?.access_token;
      if (!token) throw new Error("Sign in again to remove the listing.");
      const response = await fetch(
        `/api/marketplace/listings/${encodeURIComponent(listing.id)}`,
        { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
      );
      const result = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) {
        throw new Error(result.error || "Unable to remove the listing.");
      }
      setListings((items) => items.filter((item) => item.id !== listing.id));
      setMedia((items) => items.filter((item) => item.listing_id !== listing.id));
      if (editingListing?.id === listing.id) resetForm();
    } catch (error) {
      setLoadError(displayError(error));
    } finally {
      setDeletingId(null);
    }
  }

  const canPublish =
    user?.role === "owner" &&
    isBusinessSubscriptionActive(business) &&
    Boolean(user.businessId);
  return (
    <main className="min-h-screen bg-slate-50">
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-4 py-4 sm:px-6">
          <Link href="/" className="text-sm font-bold tracking-wide text-emerald-800">
            RWANDA<span className="text-slate-900">MARKET</span>
          </Link>
          <div className="flex items-center gap-3">
            {(signedInUserId || user) && (
              <Link href="/marketplace/messages" className="rounded-full px-3 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-100">
                Messages
              </Link>
            )}
            <Link href="/" className="rounded-full border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-slate-50">
              Dashboard
            </Link>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:py-10">
        <section className="mb-8 overflow-hidden rounded-3xl bg-gradient-to-br from-emerald-950 via-emerald-900 to-teal-800 px-6 py-9 text-white sm:px-10">
          <p className="text-sm font-semibold uppercase tracking-[0.2em] text-emerald-200">
            Rwanda’s business marketplace
          </p>
          <h1 className="mt-3 max-w-3xl text-3xl font-bold tracking-tight sm:text-5xl">
            Find what your business needs.
          </h1>
          <p className="mt-3 max-w-2xl text-sm leading-6 text-emerald-50/85 sm:text-base">
            Discover products from approved RwandaInventory businesses and
            connect directly with sellers.
          </p>
        </section>

        {canPublish && (
          <section className="mb-8 rounded-3xl border border-slate-200 bg-white p-5 shadow-sm sm:p-7">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold text-slate-900">
                  {editingListing ? "Edit your post" : "Create a product post"}
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                  Publishing as {business?.businessName}. Photos: up to 5
                  (8 MB each); video: 1 (40 MB max).
                </p>
              </div>
              <Link
                href={`/marketplace/business/${user?.businessId}`}
                className="text-sm font-semibold text-emerald-800 hover:underline"
              >
                View storefront
              </Link>
            </div>

            {formError && (
              <p role="alert" className="mt-4 rounded-xl bg-red-50 p-3 text-sm text-red-800">
                {formError}
              </p>
            )}
            <form onSubmit={submitListing} className="mt-5 grid gap-4 sm:grid-cols-2">
              <label className="text-sm font-semibold text-slate-700">
                Product name
                <input required maxLength={120} value={form.productName} onChange={(event) => setForm((state) => ({ ...state, productName: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-200 px-3 py-2.5 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" />
              </label>
              <label className="text-sm font-semibold text-slate-700">
                Category
                <input required maxLength={80} value={form.category} onChange={(event) => setForm((state) => ({ ...state, category: event.target.value }))} placeholder="Food, home, construction..." className="mt-1.5 w-full rounded-xl border border-slate-200 px-3 py-2.5 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" />
              </label>
              <label className="text-sm font-semibold text-slate-700">
                Price (RWF)
                <input required type="number" min="1" step="1" value={form.priceRwf} onChange={(event) => setForm((state) => ({ ...state, priceRwf: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-200 px-3 py-2.5 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" />
              </label>
              <label className="text-sm font-semibold text-slate-700">
                Photos
                <input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={(event) => updatePhotos(event.target.files)} className="mt-1.5 block w-full text-sm text-slate-600 file:mr-3 file:rounded-full file:border-0 file:bg-emerald-50 file:px-4 file:py-2 file:font-semibold file:text-emerald-800 hover:file:bg-emerald-100" />
              </label>
              <label className="text-sm font-semibold text-slate-700 sm:col-span-2">
                Description
                <textarea required maxLength={2000} rows={3} value={form.description} onChange={(event) => setForm((state) => ({ ...state, description: event.target.value }))} className="mt-1.5 w-full rounded-xl border border-slate-200 px-3 py-2.5 outline-none focus:border-emerald-600 focus:ring-2 focus:ring-emerald-100" />
              </label>
              <label className="text-sm font-semibold text-slate-700 sm:col-span-2">
                Optional short video
                <input type="file" accept="video/mp4,video/webm" onChange={(event) => updateVideo(event.target.files?.[0] ?? null)} className="mt-1.5 block w-full text-sm text-slate-600 file:mr-3 file:rounded-full file:border-0 file:bg-slate-100 file:px-4 file:py-2 file:font-semibold file:text-slate-700 hover:file:bg-slate-200" />
              </label>

              {(photos.length > 0 || video) && (
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-6 sm:col-span-2">
                  {photos.map((file, index) => (
                    <div key={`${file.name}:${file.size}`} className="relative overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={photoPreviewUrls[index]} alt={`Preview ${file.name}`} className="h-24 w-full object-cover" />
                      <button type="button" onClick={() => removeSelectedPhoto(index)} aria-label={`Remove ${file.name}`} className="absolute right-1 top-1 rounded-full bg-black/70 px-2 py-1 text-xs text-white">×</button>
                      <p className="truncate px-2 py-1 text-xs text-slate-500">{file.name}</p>
                    </div>
                  ))}
                  {video && videoPreviewUrl && (
                    <div className="relative overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
                      <video src={videoPreviewUrl} controls preload="metadata" className="h-24 w-full object-cover" />
                      <button type="button" onClick={() => updateVideo(null)} aria-label="Remove selected video" className="absolute right-1 top-1 rounded-full bg-black/70 px-2 py-1 text-xs text-white">×</button>
                      <p className="truncate px-2 py-1 text-xs text-slate-500">{video.name}</p>
                    </div>
                  )}
                </div>
              )}
              {uploadProgress && <p role="status" className="text-sm text-emerald-800 sm:col-span-2">{uploadProgress}</p>}
              <div className="flex flex-wrap gap-3 sm:col-span-2">
                <button type="submit" disabled={saving} className="rounded-full bg-emerald-800 px-6 py-2.5 text-sm font-bold text-white hover:bg-emerald-900 disabled:opacity-60">
                  {saving ? "Saving post..." : editingListing ? "Save changes" : "Publish post"}
                </button>
                {editingListing && <button type="button" onClick={resetForm} className="rounded-full border border-slate-300 px-5 py-2.5 text-sm font-bold text-slate-700">Cancel</button>}
              </div>
            </form>

            {editingListing && media.some((item) => item.listing_id === editingListing.id) && (
              <div className="mt-5 flex flex-wrap gap-3 border-t border-slate-100 pt-5">
                {media.filter((item) => item.listing_id === editingListing.id).map((item) => (
                  <div key={item.id} className="relative h-20 w-20 overflow-hidden rounded-xl">
                    {item.media_kind === "photo" ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={item.url} alt="Listing media" className="h-full w-full object-cover" />
                    ) : <video src={item.url} className="h-full w-full object-cover" />}
                    <button type="button" aria-label="Remove media" onClick={() => void removeMedia(item)} className="absolute right-1 top-1 rounded-full bg-black/70 px-2 py-1 text-xs text-white">×</button>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {user && !canPublish && user.role === "owner" && (
          <p className="mb-6 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            Publishing is available to business owners after their business is active and paid.
          </p>
        )}

        <section>
          <div className="mb-5 flex flex-col gap-3 md:flex-row md:items-end">
            <label className="flex-1 text-sm font-semibold text-slate-700">
              Search products and businesses
              <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Try cement, rice, Kigali..." className="mt-1.5 w-full rounded-full border border-slate-200 bg-white px-5 py-3 outline-none focus:border-emerald-600" />
            </label>
            <label className="text-sm font-semibold text-slate-700 md:w-60">
              Category
              <select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)} className="mt-1.5 w-full rounded-full border border-slate-200 bg-white px-4 py-3 outline-none focus:border-emerald-600">
                <option value="">All categories</option>
                {categories.map((category) => <option key={category}>{category}</option>)}
              </select>
            </label>
          </div>

          {loadError && <p role="alert" className="mb-5 rounded-xl bg-red-50 p-4 text-sm text-red-800">{loadError}</p>}
          {loading ? (
            <div className="grid animate-pulse gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {Array.from({ length: 6 }, (_, index) => <div key={index} className="h-80 rounded-3xl bg-white shadow-sm" />)}
            </div>
          ) : loadError ? null : visibleListings.length === 0 ? (
            <div className="rounded-3xl border border-dashed border-slate-300 bg-white px-6 py-16 text-center">
              <div className="text-4xl">🛍️</div>
              <h2 className="mt-4 text-xl font-bold text-slate-900">{listings.length ? "No matching products" : "The marketplace is getting ready"}</h2>
              <p className="mx-auto mt-2 max-w-md text-sm text-slate-500">{listings.length ? "Change your search or category to see more listings." : "Approved business owners can publish the first product posts."}</p>
            </div>
          ) : (
            <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
              {visibleListings.map((listing) => {
                const listingMedia = media.filter((item) => item.listing_id === listing.id);
                const cover = listingMedia[0];
                const ownListing = user?.role === "owner" && user.businessId === listing.business_id;
                return (
                  <article key={listing.id} className="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm transition hover:-translate-y-0.5 hover:shadow-lg">
                    <Link href={`/marketplace/listing/${listing.id}`} className="block">
                      <div className="relative aspect-[4/3] bg-gradient-to-br from-emerald-50 to-slate-100">
                        {cover?.media_kind === "photo" ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={cover.url} alt={listing.product_name} loading="lazy" className="h-full w-full object-cover" />
                        ) : cover?.media_kind === "video" ? (
                          <video src={cover.url} controls preload="none" className="h-full w-full object-cover" />
                        ) : (
                          <div className="flex h-full items-center justify-center text-5xl" aria-label="No product photos yet">📦</div>
                        )}
                        <span className="absolute left-3 top-3 rounded-full bg-white/95 px-3 py-1 text-xs font-bold text-emerald-900">{listing.category}</span>
                        {!listing.is_published && <span className="absolute right-3 top-3 rounded-full bg-slate-900/90 px-3 py-1 text-xs font-bold text-white">Hidden · only you can see this</span>}
                      </div>
                    </Link>
                    <div className="p-5">
                      <Link href={`/marketplace/listing/${listing.id}`} className="block">
                        <h2 className="line-clamp-1 text-lg font-bold text-slate-900">{listing.product_name}</h2>
                        <p className="mt-1 line-clamp-2 min-h-10 text-sm leading-5 text-slate-500">{listing.description}</p>
                      </Link>
                      <div className="mt-4 flex items-end justify-between gap-3">
                        <div>
                          <p className="text-xl font-extrabold text-emerald-900">{formatMarketplacePrice(listing.price_rwf)}</p>
                          <Link href={`/marketplace/business/${listing.business_id}`} className="mt-1 block truncate text-sm font-medium text-slate-600 hover:text-emerald-800">{listing.seller_business_name}</Link>
                        </div>
                        <Link href={`/marketplace/listing/${listing.id}`} className="shrink-0 rounded-full bg-emerald-800 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-900">View</Link>
                      </div>
                      {ownListing && (
                        <div className="mt-4 flex gap-4 border-t border-slate-100 pt-3">
                          <button type="button" onClick={() => void editListing(listing)} className="text-sm font-semibold text-emerald-800">Edit post</button>
                          <button type="button" onClick={() => void togglePublication(listing)} className="text-sm font-semibold text-slate-700">{listing.is_published ? "Hide" : "Publish"}</button>
                          <button type="button" disabled={deletingId === listing.id} onClick={() => void removeListing(listing)} className="text-sm font-semibold text-red-700 disabled:opacity-50">{deletingId === listing.id ? "Removing..." : "Delete"}</button>
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
