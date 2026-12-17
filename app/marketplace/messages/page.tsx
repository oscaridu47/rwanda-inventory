"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

import { supabase } from "@/app/lib/supabase";

type Conversation = {
  id: string;
  listing_id: string;
  buyer_user_id: string;
  seller_user_id: string;
  last_message_at: string;
};

type ListingLabel = {
  id: string;
  product_name: string;
  seller_business_name: string;
};

export default function MarketplaceMessagesPage() {
  const [authUserId, setAuthUserId] = useState<string | null>(null);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [listingNames, setListingNames] = useState<Record<string, ListingLabel>>({});
  const [unread, setUnread] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    let removeRealtimeChannel: (() => void) | null = null;

    void Promise.resolve().then(async () => {
      // Resolve identity directly from Supabase Auth so buyers without a business
      // onboarding record can access their private Marketplace conversations.
      const {
        data: { user: verifiedUser },
        error: authError,
      } = await supabase.auth.getUser();

      if (cancelled) return;

      if (authError || !verifiedUser) {
        setAuthUserId(null);
        setLoading(false);
        return;
      }

      const currentUserId = verifiedUser.id;
      setAuthUserId(currentUserId);

      async function load() {
        setError("");
        try {
          // Rely on PostgreSQL RLS to return all conversations where the user is
          // the buyer OR an active owner of the seller business (supports multi-owner shops).
          const { data, error: queryError } = await supabase
            .from("marketplace_conversations")
            .select("id,listing_id,buyer_user_id,seller_user_id,last_message_at")
            .order("last_message_at", { ascending: false })
            .limit(100);
          if (queryError) throw queryError;

          const rows = (data ?? []) as Conversation[];
          const listingIds = Array.from(new Set(rows.map((row) => row.listing_id)));
          const nextLabels: Record<string, ListingLabel> = {};
          if (listingIds.length) {
            const { data: listings, error: listingsError } = await supabase
              .from("marketplace_listings")
              .select("id,product_name,seller_business_name")
              .in("id", listingIds);
            if (listingsError) throw listingsError;
            for (const listing of listings ?? []) {
              nextLabels[listing.id] = listing;
            }
          }

          const nextUnread: Record<string, number> = {};
          if (rows.length) {
            const { data: messages, error: messageError } = await supabase
              .from("marketplace_messages")
              .select("conversation_id")
              .in("conversation_id", rows.map((row) => row.id))
              .is("read_at", null)
              .neq("sender_user_id", currentUserId);
            if (messageError) throw messageError;
            for (const message of messages ?? []) {
              nextUnread[message.conversation_id] =
                (nextUnread[message.conversation_id] ?? 0) + 1;
            }
          }

          if (!cancelled) {
            setConversations(rows);
            setListingNames(nextLabels);
            setUnread(nextUnread);
          }
        } catch (cause) {
          if (!cancelled) {
            setError(cause instanceof Error ? cause.message : "Unable to load messages.");
          }
        } finally {
          if (!cancelled) setLoading(false);
        }
      }

      void load();
      const channel = supabase
        .channel(`marketplace-inbox-${currentUserId}`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "marketplace_conversations" },
          () => void load(),
        )
        .on(
          "postgres_changes",
          { event: "INSERT", schema: "public", table: "marketplace_messages" },
          () => void load(),
        )
        .subscribe();
      removeRealtimeChannel = () => {
        void supabase.removeChannel(channel);
      };
    });

    return () => {
      cancelled = true;
      removeRealtimeChannel?.();
    };
  }, []);

  return (
    <main className="min-h-screen bg-slate-50">
      <header className="border-b bg-white">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-4 py-4 sm:px-6">
          <Link href="/marketplace" className="font-bold text-emerald-900">
            ← Marketplace
          </Link>
          <h1 className="font-bold text-slate-900">Private messages</h1>
        </div>
      </header>
      <div className="mx-auto max-w-4xl px-4 py-8 sm:px-6">
        {!loading && !authUserId && (
          <div className="rounded-2xl bg-blue-50 p-5 text-blue-900">
            Sign in to view your private conversations.{" "}
            <Link href="/auth" className="font-bold underline">
              Sign in
            </Link>
          </div>
        )}
        {error && (
          <p role="alert" className="mb-4 rounded-xl bg-red-50 p-4 text-sm text-red-800">
            {error}
          </p>
        )}
        {loading ? (
          <div className="space-y-3">
            {[0, 1, 2].map((row) => (
              <div key={row} className="h-20 animate-pulse rounded-2xl bg-white" />
            ))}
          </div>
        ) : authUserId && conversations.length === 0 ? (
          <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-12 text-center">
            <h2 className="text-xl font-bold text-slate-900">No conversations yet</h2>
            <p className="mt-2 text-sm text-slate-500">
              Open a product listing and contact the seller to start a private conversation.
            </p>
            <Link
              href="/marketplace"
              className="mt-5 inline-block rounded-full bg-emerald-800 px-5 py-2.5 font-bold text-white"
            >
              Browse Marketplace
            </Link>
          </div>
        ) : (
          <div className="space-y-3">
            {conversations.map((conversation) => {
              const isSeller = conversation.buyer_user_id !== authUserId;
              const listing = listingNames[conversation.listing_id];
              return (
                <Link
                  key={conversation.id}
                  href={`/marketplace/messages/${conversation.id}`}
                  className="flex items-center justify-between gap-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm hover:border-emerald-300"
                >
                  <div className="min-w-0">
                    <p className="truncate font-bold text-slate-900">
                      {listing?.product_name ?? "Marketplace listing"}
                    </p>
                    <p className="mt-1 truncate text-sm text-slate-500">
                      {isSeller
                        ? "Buyer conversation"
                        : listing?.seller_business_name ?? "Seller conversation"}
                    </p>
                    <p className="mt-2 text-xs text-slate-400">
                      {new Date(conversation.last_message_at).toLocaleString()}
                    </p>
                  </div>
                  {Boolean(unread[conversation.id]) && (
                    <span className="rounded-full bg-emerald-700 px-2.5 py-1 text-xs font-bold text-white">
                      {unread[conversation.id]} new
                    </span>
                  )}
                </Link>
              );
            })}
          </div>
        )}
      </div>
    </main>
  );
}
