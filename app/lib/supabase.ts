import { createBrowserClient } from "@supabase/ssr";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;

const supabasePublishableKey =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;

if (!supabaseUrl) {
  throw new Error(
    "Missing NEXT_PUBLIC_SUPABASE_URL in .env.local",
  );
}

if (!supabasePublishableKey) {
  throw new Error(
    "Missing NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY in .env.local",
  );
}

/**
 * Browser Supabase client backed by @supabase/ssr so authentication sessions
 * synchronize with cookies for server-side verification in proxy.ts and API routes.
 */
export const supabase = createBrowserClient(
  supabaseUrl,
  supabasePublishableKey,
);
