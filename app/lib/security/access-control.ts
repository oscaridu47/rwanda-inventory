import {
  hasPermission,
  roleHasAnyPermission,
  type AppRole,
  type Permission,
} from "../permissions";

export const RECOVERY_COOKIE_NAME = "ri_recovery_session";
export const RECOVERY_SESSION_TTL_SECONDS = 10 * 60;

export type SafeRedirectOptions = {
  fallback?: string;
  disallowAuthPaths?: boolean;
};

/**
 * Strictly validates an internal relative redirect path to prevent open redirects,
 * protocol-relative URLs, backslash path confusion, and auth redirect loops.
 */
export function sanitizeRelativeRedirectPath(
  rawPath: string | null | undefined,
  options: SafeRedirectOptions = {},
): string {
  const fallback = options.fallback ?? "/";
  if (!rawPath || typeof rawPath !== "string") {
    return fallback;
  }

  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512) {
    return fallback;
  }

  // Must start with a single "/" and never contain backslashes, control chars, or authority prefixes.
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return fallback;
  }

  // Reject scheme-like prefixes or "@" userinfo tricks in path segment.
  try {
    const parsed = new URL(trimmed, "http://rwandainventory.local");
    if (parsed.origin !== "http://rwandainventory.local") {
      return fallback;
    }
    const normalized = `${parsed.pathname}${parsed.search}`;
    if (
      options.disallowAuthPaths &&
      (normalized === "/auth" ||
        normalized.startsWith("/auth?") ||
        normalized.startsWith("/auth/"))
    ) {
      return fallback;
    }
    return normalized;
  } catch {
    return fallback;
  }
}

export type GuardAuthStateInput = {
  status:
    | "authenticated"
    | "platform_admin"
    | "needs_onboarding"
    | "pending_approval"
    | "rejected"
    | "suspended"
    | "subscription_expired"
    | "inactive_membership"
    | "unauthenticated"
    | "error";
  user: {
    role: AppRole;
    permissions?: Permission[];
    active: boolean;
  } | null;
  business: {
    status?: string | null;
  } | null;
  message?: string;
};

export type PermissionGuardDecision =
  | { action: "allow" }
  | { action: "deny" }
  | { action: "redirect"; to: "/auth" | "/admin/dashboard" | "/register" }
  | { action: "logout_and_redirect"; to: "/auth" }
  | {
      action: "lock";
      lockScreen:
        | "pending_approval"
        | "rejected"
        | "suspended"
        | "subscription_expired";
    }
  | { action: "error"; message: string };

/**
 * Pure fail-closed authorization decision function for PermissionGuard.
 * Guarantees that authentication or lookup errors NEVER fall open to cached localStorage state.
 */
export function evaluatePermissionGuardDecision(
  authState: GuardAuthStateInput,
  permission: Permission | Permission[],
  allowWhenSubscriptionExpired: boolean = false,
): PermissionGuardDecision {
  if (authState.status === "unauthenticated") {
    return { action: "redirect", to: "/auth" };
  }

  if (authState.status === "platform_admin") {
    return { action: "redirect", to: "/admin/dashboard" };
  }

  if (authState.status === "inactive_membership") {
    return { action: "logout_and_redirect", to: "/auth" };
  }

  if (authState.status === "needs_onboarding") {
    return { action: "redirect", to: "/register" };
  }

  // CRITICAL: Fail closed on any authentication/database/network error, even if
  // stale client state was previously cached.
  if (authState.status === "error") {
    return {
      action: "error",
      message:
        authState.message ??
        "Unable to verify your account permissions right now. Please check your connection and try again.",
    };
  }

  if (
    authState.status === "pending_approval" ||
    authState.business?.status === "pending"
  ) {
    return { action: "lock", lockScreen: "pending_approval" };
  }

  if (
    authState.status === "rejected" ||
    authState.business?.status === "rejected"
  ) {
    return { action: "lock", lockScreen: "rejected" };
  }

  if (
    authState.status === "suspended" ||
    authState.business?.status === "suspended"
  ) {
    return { action: "lock", lockScreen: "suspended" };
  }

  if (authState.status === "subscription_expired") {
    if (!allowWhenSubscriptionExpired) {
      return { action: "lock", lockScreen: "subscription_expired" };
    }
  } else if (authState.status !== "authenticated") {
    return {
      action: "error",
      message:
        "Unable to verify your account permissions right now. Please try again.",
    };
  }

  const verifiedUser = authState.user;
  if (!verifiedUser) {
    return {
      action: "error",
      message:
        authState.message ??
        "Unable to verify your account permissions right now. Please check your connection and try again.",
    };
  }

  if (!verifiedUser.active) {
    return { action: "logout_and_redirect", to: "/auth" };
  }

  const permitted = Array.isArray(permission)
    ? roleHasAnyPermission(
        verifiedUser.role,
        permission,
        verifiedUser.permissions,
      )
    : hasPermission(
        verifiedUser.role,
        permission,
        verifiedUser.permissions,
      );

  return permitted ? { action: "allow" } : { action: "deny" };
}
