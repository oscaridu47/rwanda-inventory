"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";

import { isValidUuid, MARKETPLACE_LIMITS } from "@/app/lib/security/validation";
import { supabase } from "@/app/lib/supabase";

type Message = {
  id: string;
  conversation_id: string;
  sender_user_id: string;
  body: string;
  created_at: string;
  read_at: string | null;
};

type Conversation = {
  id: string;
  listing_id: string;
  buyer_user_id: string;
  seller_user_id: string;
};

export default function MarketplaceConversationPage() {
  const params = useParams<{ conversationId: string }>();
  const [userId, setUserId] = useState<string | null>(null);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [listingTitle, setListingTitle] = useState("Marketplace conversation");
  const [participantLabel, setParticipantLabel] = useState("Private conversation");
  const [body, setBody] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");

  const loadConversation = useCallback(async () => {
    if (!isValidUuid(params.conversationId)) {
      throw new Error("Conversation not found or access denied.");
    }

    const { data: conversationData, error: conversationError } = await supabase
      .from("marketplace_conversations")
      .select("id,listing_id,buyer_user_id,seller_user_id")
      .eq("id", params.conversationId)
      .maybeSingle();
    if (conversationError) throw conversationError;
    if (!conversationData) throw new Error("Conversation not found or access denied.");

    const { data: listingData, error: listingError } = await supabase
      .from("marketplace_listings")
      .select("product_name,seller_business_name")
      .eq("id", conversationData.listing_id)
      .maybeSingle();
    if (listingError) throw listingError;

    const { data: messageData, error: messagesError } = await supabase
      .from("marketplace_messages")
      .select("id,conversation_id,sender_user_id,body,created_at,read_at")
      .eq("conversation_id", params.conversationId)
      .order("created_at", { ascending: false })
      .limit(100);
    if (messagesError) throw messagesError;

    const chronologicalMessages = ((messageData ?? []) as Message[]).reverse();

    setConversation(conversationData);
    setListingTitle(listingData?.product_name ?? "Marketplace listing");
    setMessages(chronologicalMessages);

    // Privacy-conscious participant display name via controlled RPC (no direct profile leak)
    const { data: safeLabel } = await supabase.rpc(
      "get_marketplace_conversation_participant_label",
      { p_conversation_id: params.conversationId },
    );
    if (typeof safeLabel === "string" && safeLabel.trim()) {
      setParticipantLabel(safeLabel.trim());
    } else if (listingData?.seller_business_name && userId === conversationData.buyer_user_id) {
      setParticipantLabel(listingData.seller_business_name);
    }

    if (userId) {
      const unreadIds = (messageData ?? [])
        .filter((message) => message.sender_user_id !== userId && !message.read_at)
        .map((message) => message.id);
      if (unreadIds.length) {
        const { error: readError } = await supabase
          .from("marketplace_messages")
          .update({ read_at: new Date().toISOString() })
          .in("id", unreadIds);
        if (readError) throw readError;
      }
    }
  }, [params.conversationId, userId]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const {
        data: { user: verifiedUser },
      } = await supabase.auth.getUser();
      if (!cancelled) {
        setUserId(verifiedUser?.id ?? "");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!userId) {
      if (userId === "") {
        void Promise.resolve().then(() => setLoading(false));
      }
      return;
    }

    let cancelled = false;
    void Promise.resolve()
      .then(() => loadConversation())
      .catch((cause: unknown) => {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : "Unable to load conversation.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    const channel = supabase
      .channel(`marketplace-conversation-${params.conversationId}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "marketplace_messages",
          filter: `conversation_id=eq.${params.conversationId}`,
        },
        () =>
          void loadConversation().catch((cause: unknown) => {
            if (!cancelled) {
              setError(cause instanceof Error ? cause.message : "Unable to refresh messages.");
            }
          }),
      )
      .subscribe();
    return () => {
      cancelled = true;
      void supabase.removeChannel(channel);
    };
  }, [loadConversation, params.conversationId, userId]);

  async function sendMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleanBody = body.trim();
    if (
      !cleanBody ||
      cleanBody.length > MARKETPLACE_LIMITS.messageMax ||
      !conversation ||
      !userId
    ) {
      return;
    }
    setSending(true);
    setError("");
    try {
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData.session?.access_token;
      if (!token) {
        throw new Error("Your session has expired. Please sign in again.");
      }

      const response = await fetch("/api/marketplace/messages", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          conversationId: conversation.id,
          body: cleanBody,
        }),
      });
      const result = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (!response.ok) {
        throw new Error(result.error || "Message could not be sent.");
      }
      setBody("");
      await loadConversation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Message could not be sent.");
    } finally {
      setSending(false);
    }
  }

  return (
    <main className="flex min-h-screen flex-col bg-slate-50">
      <header className="border-b bg-white">
        <div className="mx-auto flex w-full max-w-4xl items-center justify-between px-4 py-4 sm:px-6">
          <Link href="/marketplace/messages" className="font-bold text-emerald-900">
            ← Inbox
          </Link>
          <div className="text-right">
            <h1 className="font-bold text-slate-900">{listingTitle}</h1>
            <p className="text-xs text-slate-500">{participantLabel}</p>
          </div>
        </div>
      </header>
      <div className="mx-auto flex w-full max-w-4xl flex-1 flex-col px-4 py-5 sm:px-6">
        {error && (
          <p role="alert" className="mb-4 rounded-xl bg-red-50 p-3 text-sm text-red-800">
            {error}
          </p>
        )}
        <section
          aria-label="Conversation messages"
          className="flex-1 space-y-3 overflow-y-auto rounded-2xl border border-slate-200 bg-white p-4 sm:p-6"
        >
          {loading ? (
            <p className="text-center text-sm text-slate-500">Loading conversation...</p>
          ) : messages.length === 0 ? (
            <p className="py-10 text-center text-sm text-slate-500">
              Start the conversation with a message.
            </p>
          ) : (
            messages.map((message) => {
              const mine = message.sender_user_id === userId;
              return (
                <div
                  key={message.id}
                  className={`flex ${mine ? "justify-end" : "justify-start"}`}
                >
                  <div
                    className={`max-w-[85%] rounded-2xl px-4 py-3 sm:max-w-[70%] ${
                      mine
                        ? "rounded-br-sm bg-emerald-800 text-white"
                        : "rounded-bl-sm bg-slate-100 text-slate-900"
                    }`}
                  >
                    <p className="whitespace-pre-wrap break-words text-sm leading-6">
                      {message.body}
                    </p>
                    <p
                      className={`mt-1 text-right text-[10px] ${
                        mine ? "text-emerald-100" : "text-slate-400"
                      }`}
                    >
                      {new Date(message.created_at).toLocaleString()}
                    </p>
                  </div>
                </div>
              );
            })
          )}
        </section>
        {userId ? (
          <form
            onSubmit={sendMessage}
            className="mt-4 flex gap-2 rounded-2xl border border-slate-200 bg-white p-2"
          >
            <label className="sr-only" htmlFor="marketplace-message">
              Message seller or buyer
            </label>
            <input
              id="marketplace-message"
              maxLength={MARKETPLACE_LIMITS.messageMax}
              value={body}
              onChange={(event) => setBody(event.target.value)}
              placeholder="Write a message..."
              className="min-w-0 flex-1 rounded-xl px-3 py-2 outline-none"
            />
            <button
              type="submit"
              disabled={sending || !body.trim()}
              className="rounded-xl bg-emerald-800 px-5 py-2 font-bold text-white disabled:opacity-50"
            >
              {sending ? "Sending..." : "Send"}
            </button>
          </form>
        ) : userId === "" ? (
          <p className="mt-4 rounded-2xl bg-blue-50 p-4 text-sm text-blue-900">
            Sign in as a conversation participant to reply.{" "}
            <Link href="/auth" className="font-bold underline">
              Sign in
            </Link>
          </p>
        ) : null}
      </div>
    </main>
  );
}
