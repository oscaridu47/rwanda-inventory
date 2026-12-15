import { createServerClient } from "@supabase/ssr";
import { createClient, type User as SupabaseAuthUser } from "@supabase/supabase-js";
import { cookies } from "next/headers";

type ServerSupabaseEnv = {
  supabaseUrl: string;
  publishableKey: string;
};

type AdminSupabaseEnv = ServerSupabaseEnv & {
  secretKey: string;
};

export function getPublicSupabaseEnv(): ServerSupabaseEnv {
  const supabaseUrl =
    process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !publishableKey) {
    throw new Error("Supabase server configuration is incomplete.");
  }

  return { supabaseUrl, publishableKey };
}

export function getAdminSupabaseEnv(): AdminSupabaseEnv {
  const { supabaseUrl, publishableKey } = getPublicSupabaseEnv();
  const secretKey = process.env.SUPABASE_SECRET_KEY;

  if (!secretKey) {
    throw new Error("Supabase privileged server configuration is incomplete.");
  }

  return { supabaseUrl, publishableKey, secretKey };
}

/**
 * Request-scoped Supabase client bound to Next.js cookies via @supabase/ssr.
 */
export async function createServerSupabaseClient() {
  const { supabaseUrl, publishableKey } = getPublicSupabaseEnv();
  const cookieStore = await cookies();

  return createServerClient(supabaseUrl, publishableKey, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          for (const { name, value, options } of cookiesToSet) {
            cookieStore.set(name, value, options);
          }
        } catch {
          // Server Components cannot write cookies directly; proxy.ts handles refresh writes.
        }
      },
    },
  });
}

/**
 * Privileged server-only Supabase admin client (bypasses RLS).
 * NEVER import this module in any client component.
 */
export function createAdminSupabaseClient() {
  const { supabaseUrl, secretKey } = getAdminSupabaseEnv();
  return createClient(supabaseUrl, secretKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
  });
}

/**
 * User-scoped Supabase client using an explicit Bearer access token
 * so PostgreSQL RLS evaluates with auth.uid() = caller.
 */
export function createBearerSupabaseClient(accessToken: string) {
  const { supabaseUrl, publishableKey } = getPublicSupabaseEnv();
  return createClient(supabaseUrl, publishableKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}

export function extractBearerToken(request: Request): string | null {
  const authorization = request.headers.get("authorization");
  if (!authorization) {
    return null;
  }
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

export type VerifiedServerAuth =
  | {
      ok: true;
      user: SupabaseAuthUser;
      accessToken: string | null;
      source: "bearer" | "cookie";
    }
  | {
      ok: false;
      error: string;
      status: 401;
    };

/**
 * Verifies the authenticated user on the server using supabase.auth.getUser()
 * (NEVER trusting getSession() alone). Supports both Authorization: Bearer tokens
 * and @supabase/ssr HttpOnly/session cookies.
 */
export async function getVerifiedServerUser(
  request: Request,
): Promise<VerifiedServerAuth> {
  const { supabaseUrl, publishableKey } = getPublicSupabaseEnv();
  const bearerToken = extractBearerToken(request);

  if (bearerToken) {
    const authClient = createClient(supabaseUrl, publishableKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
        detectSessionInUrl: false,
      },
    });

    const { data, error } = await authClient.auth.getUser(bearerToken);
    if (error || !data.user) {
      return {
        ok: false,
        error: "Your session is invalid or has expired.",
        status: 401,
      };
    }

    return {
      ok: true,
      user: data.user,
      accessToken: bearerToken,
      source: "bearer",
    };
  }

  try {
    const serverClient = await createServerSupabaseClient();
    const { data, error } = await serverClient.auth.getUser();
    if (error || !data.user) {
      return {
        ok: false,
        error: "Authentication required.",
        status: 401,
      };
    }

    return {
      ok: true,
      user: data.user,
      accessToken: null,
      source: "cookie",
    };
  } catch {
    return {
      ok: false,
      error: "Authentication required.",
      status: 401,
    };
  }
}

/**
 * Creates a user-scoped Supabase client (enforcing RLS) for an already-verified request.
 */
export async function createVerifiedUserSupabaseClient(auth: Extract<VerifiedServerAuth, { ok: true }>) {
  if (auth.source === "bearer" && auth.accessToken) {
    return createBearerSupabaseClient(auth.accessToken);
  }
  return createServerSupabaseClient();
}
