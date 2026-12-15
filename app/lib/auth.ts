"use client";

import type {
  AppRole,
  Permission,
} from "./permissions";

import { supabase } from "./supabase";
import { evaluateBusinessEligibility } from "./security/validation";

export type User = {
  id: string;
  name: string;
  username: string;
  email: string;
  businessId?: string | null;
  role: AppRole;
  permissions?: Permission[];
  active: boolean;
  createdAt: string;
};

export type CachedBusiness = {
  id: string;
  businessName: string;
  ownerUserId: string;
  status: string;
  paymentStatus: string;
  plan: string;
  subscriptionStartDate?: string | null;
  subscriptionEndDate?: string | null;
  createdAt: string;
  updatedAt?: string;
};

export type AuthResolutionStatus =
  | "authenticated"
  | "platform_admin"
  | "unauthenticated"
  | "needs_onboarding"
  | "inactive_membership"
  | "pending_approval"
  | "rejected"
  | "suspended"
  | "subscription_expired"
  | "error";

export type AuthResolutionResult = {
  status: AuthResolutionStatus;
  user: User | null;
  business: CachedBusiness | null;
  authUserId?: string | null;
  message?: string;
};

/*
 * IMPORTANT
 *
 * Passwords are NO LONGER stored in localStorage.
 *
 * Supabase Auth is responsible for:
 * - passwords
 * - sessions
 * - authentication
 * - password recovery
 *
 * localStorage is used only as a temporary UI cache.
 */

const USER_CACHE_KEY =
  "rwanda-inventory-user-cache";

const SESSION_STORAGE_KEY =
  "rwanda-inventory-session";

const USERS_CHANGED_EVENT =
  "rwanda-inventory-users-changed";

const BUSINESS_STORAGE_KEY =
  "rwanda-inventory-businesses";

const ACTIVE_BUSINESS_STORAGE_KEY =
  "rwanda-inventory-active-business-id";

const PACKAGING_STORAGE_KEY =
  "rwanda-inventory-packaging-configs-v1";

const LEGACY_USERS_STORAGE_KEY =
  "rwanda-inventory-users";

const RWANDA_INVENTORY_KEY_PREFIX =
  "rwanda-inventory-";

/*
 * -------------------------------------------------------
 * Internal helpers
 * -------------------------------------------------------
 */

function isBrowser(): boolean {
  return typeof window !== "undefined";
}

function readCachedUsers(): User[] {
  if (!isBrowser()) {
    return [];
  }

  try {
    const stored =
      localStorage.getItem(
        USER_CACHE_KEY
      );

    if (!stored) {
      return [];
    }

    const parsed =
      JSON.parse(stored);

    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed;
  } catch {
    return [];
  }
}

function writeCachedUsers(
  users: User[]
): void {
  if (!isBrowser()) {
    return;
  }

  localStorage.setItem(
    USER_CACHE_KEY,
    JSON.stringify(users)
  );

  notifyUsersChanged();
}

function clearAuthenticationCache(): void {
  if (!isBrowser()) {
    return;
  }

  try {
    localStorage.removeItem(
      SESSION_STORAGE_KEY
    );

    localStorage.removeItem(
      USER_CACHE_KEY
    );

    localStorage.removeItem(
      BUSINESS_STORAGE_KEY
    );

    localStorage.removeItem(
      ACTIVE_BUSINESS_STORAGE_KEY
    );

    localStorage.removeItem(
      PACKAGING_STORAGE_KEY
    );

    localStorage.removeItem(
      LEGACY_USERS_STORAGE_KEY
    );

    const keysToRemove: string[] = [];

    for (
      let index = 0;
      index < localStorage.length;
      index += 1
    ) {
      const key =
        localStorage.key(index);

      if (
        key &&
        key.startsWith(
          RWANDA_INVENTORY_KEY_PREFIX
        )
      ) {
        keysToRemove.push(key);
      }
    }

    for (const key of keysToRemove) {
      localStorage.removeItem(key);
    }
  } catch {
    /*
     * Storage cleanup errors must never break auth flows.
     */
  }

  notifyUsersChanged();
}

function removeLegacyPasswordStorage(): void {
  if (!isBrowser()) {
    return;
  }

  localStorage.removeItem(
    LEGACY_USERS_STORAGE_KEY
  );
}

function cacheBusiness(
  business: CachedBusiness
): void {
  if (!isBrowser()) {
    return;
  }

  try {
    const stored =
      localStorage.getItem(
        BUSINESS_STORAGE_KEY
      );

    let businesses: CachedBusiness[] = [];

    if (stored) {
      const parsed =
        JSON.parse(stored);

      if (Array.isArray(parsed)) {
        businesses = parsed;
      }
    }

    const existingIndex =
      businesses.findIndex(
        (item) =>
          item.id === business.id
      );

    if (existingIndex >= 0) {
      businesses[existingIndex] =
        business;
    } else {
      businesses.push(business);
    }

    localStorage.setItem(
      BUSINESS_STORAGE_KEY,
      JSON.stringify(businesses)
    );
  } catch {
    /*
     * Cache errors must never
     * break authentication.
     */
  }
}

function removeUserFromCache(
  userId: string
): void {
  if (!isBrowser()) {
    return;
  }

  const users =
    readCachedUsers();

  const updated =
    users.filter(
      (user) => user.id !== userId
    );

  writeCachedUsers(updated);
}

/*
 * -------------------------------------------------------
 * Public cache functions
 * -------------------------------------------------------
 */

export function cacheUsers(
  users: User[]
): void {
  if (!isBrowser()) {
    return;
  }

  const safeUsers =
    users.map(
      (user) => ({
        id: user.id,
        name: user.name,
        username: user.username,
        email: user.email,
        businessId:
          user.businessId ?? null,
        role: user.role,
        permissions:
          user.permissions ?? [],
        active: user.active,
        createdAt: user.createdAt,
      })
    );

  writeCachedUsers(
    safeUsers
  );
}

export function cacheCurrentUser(
  user: User
): void {
  if (!isBrowser()) {
    return;
  }

  const users =
    readCachedUsers();

  const existingIndex =
    users.findIndex(
      (item) =>
        item.id === user.id
    );

  if (existingIndex >= 0) {
    users[existingIndex] =
      user;
  } else {
    users.push(user);
  }

  writeCachedUsers(users);

  localStorage.setItem(
    SESSION_STORAGE_KEY,
    user.id
  );
}

export function cacheSupabaseBusiness(
  business: {
    id: string;
    name: string;
    status?: string | null;
    payment_status?: string | null;
    plan?: string | null;
    subscription_start_date?: string | null;
    subscription_end_date?: string | null;
    created_at?: string | null;
    updated_at?: string | null;
  },
  ownerUserId: string
): CachedBusiness {
  const cached: CachedBusiness = {
    id: business.id,
    businessName: business.name,
    ownerUserId,
    status:
      business.status ??
      "pending",
    paymentStatus:
      business.payment_status ??
      "pending",
    plan:
      business.plan ??
      "Basic",
    subscriptionStartDate:
      business.subscription_start_date ??
      null,
    subscriptionEndDate:
      business.subscription_end_date ??
      null,
    createdAt:
      business.created_at ??
      new Date().toISOString(),
    updatedAt:
      business.updated_at ??
      undefined,
  };

  cacheBusiness(cached);

  return cached;
}

/*
 * -------------------------------------------------------
 * User retrieval
 * -------------------------------------------------------
 */

export function getUsers(): User[] {
  return readCachedUsers();
}

export function getUserById(
  userId: string
): User | null {
  if (!userId) {
    return null;
  }

  return (
    getUsers().find(
      (user) =>
        user.id === userId
    ) ?? null
  );
}

export function getUsersByBusinessId(
  businessId: string
): User[] {
  if (!businessId) {
    return [];
  }

  return getUsers().filter(
    (user) =>
      user.businessId ===
      businessId
  );
}

export function getCurrentUser(): User | null {
  if (!isBrowser()) {
    return null;
  }

  try {
    const sessionUserId =
      localStorage.getItem(
        SESSION_STORAGE_KEY
      );

    if (!sessionUserId) {
      return null;
    }

    const user =
      getUserById(
        sessionUserId
      );

    if (!user) {
      return null;
    }

    if (!user.active) {
      return null;
    }

    return user;
  } catch {
    return null;
  }
}

export function getCurrentRole(): AppRole | null {
  const user =
    getCurrentUser();

  if (!user) {
    return null;
  }

  return user.role;
}

export function getCurrentBusinessId(): string | null {
  const user =
    getCurrentUser();

  if (!user) {
    return null;
  }

  return user.businessId ?? null;
}

export function setActiveBusinessId(businessId: string): void {
  if (!isBrowser() || !businessId.trim()) {
    return;
  }

  try {
    localStorage.setItem(ACTIVE_BUSINESS_STORAGE_KEY, businessId.trim());
  } catch {
    // Ignore storage quota errors
  }
}

export function getCurrentUserPermissions(): Permission[] {
  const user =
    getCurrentUser();

  if (!user) {
    return [];
  }

  return user.permissions ?? [];
}

export function getUserPermissions(
  userId: string
): Permission[] {
  const user =
    getUserById(userId);

  if (!user) {
    return [];
  }

  return user.permissions ?? [];
}

export function isLoggedIn(): boolean {
  return (
    getCurrentUser() !== null
  );
}

/*
 * -------------------------------------------------------
 * Cached business lookup & auth state listener
 * -------------------------------------------------------
 */

export function getCachedBusinessById(
  businessId?: string | null
): CachedBusiness | null {
  if (!isBrowser() || !businessId) {
    return null;
  }

  try {
    const stored =
      localStorage.getItem(
        BUSINESS_STORAGE_KEY
      );

    if (!stored) {
      return null;
    }

    const parsed =
      JSON.parse(stored);

    if (!Array.isArray(parsed)) {
      return null;
    }

    return (
      (parsed as CachedBusiness[]).find(
        (item) =>
          item.id === businessId
      ) ?? null
    );
  } catch {
    return null;
  }
}

let authListenerInitialized = false;

function ensureAuthStateListener(): void {
  if (!isBrowser() || authListenerInitialized) {
    return;
  }

  authListenerInitialized = true;

  supabase.auth.onAuthStateChange(
    (event, session) => {
      if (event === "SIGNED_OUT") {
        clearAuthenticationCache();
        return;
      }

      if (
        (event === "SIGNED_IN" ||
          event === "TOKEN_REFRESHED") &&
        session?.user?.id
      ) {
        try {
          const currentSessionUserId =
            localStorage.getItem(
              SESSION_STORAGE_KEY
            );

          if (
            currentSessionUserId &&
            currentSessionUserId !==
              session.user.id
          ) {
            localStorage.removeItem(
              SESSION_STORAGE_KEY
            );
          }

          const cachedForSession =
            getUserById(
              session.user.id
            );

          if (
            cachedForSession &&
            cachedForSession.active
          ) {
            localStorage.setItem(
              SESSION_STORAGE_KEY,
              session.user.id
            );
          }
        } catch {
          /*
           * Ignore localStorage errors in listener.
           */
        }
      }
    }
  );
}

function isDefiniteInvalidSessionError(
  error: {
    message?: string;
    status?: number;
    name?: string;
  } | null
): boolean {
  if (!error) {
    return false;
  }

  if (
    error.status === 401 ||
    error.status === 403
  ) {
    return true;
  }

  const msg = (
    error.message ?? ""
  ).toLowerCase();

  return (
    msg.includes(
      "invalid refresh token"
    ) ||
    msg.includes(
      "refresh_token_not_found"
    ) ||
    msg.includes(
      "session_not_found"
    ) ||
    msg.includes(
      "auth session missing"
    ) ||
    msg.includes(
      "invalid claim"
    ) ||
    msg.includes(
      "user from sub claim in jwt does not exist"
    )
  );
}

/*
 * -------------------------------------------------------
 * Supabase authentication state resolution & hydration
 * -------------------------------------------------------
 */

export async function resolveCurrentAuthState(): Promise<AuthResolutionResult> {
  removeLegacyPasswordStorage();
  ensureAuthStateListener();

  const {
    data: sessionData,
    error: sessionError,
  } =
    await supabase.auth.getSession();

  const sessionUser =
    sessionData?.session?.user ??
    null;

  const {
    data: userData,
    error: authError,
  } =
    await supabase.auth.getUser();

  let authUser =
    userData?.user ?? null;

  /*
   * If getUser() failed due to a temporary network/fetch error
   * while a local session exists, preserve the session user
   * instead of falsely treating the user as logged out.
   */
  if (
    !authUser &&
    sessionUser &&
    authError &&
    !isDefiniteInvalidSessionError(
      authError
    )
  ) {
    authUser = sessionUser;
  }

  if (!authUser) {
    if (
      sessionError &&
      !isDefiniteInvalidSessionError(
        sessionError
      )
    ) {
      const fallbackUser =
        getCurrentUser();

      return {
        status: "error",
        user: fallbackUser,
        business:
          getCachedBusinessById(
            fallbackUser?.businessId
          ),
        message:
          sessionError.message ||
          "Unable to read authentication session.",
      };
    }

    clearAuthenticationCache();

    return {
      status: "unauthenticated",
      user: null,
      business: null,
    };
  }

  const cachedUserForAuthId =
    getUserById(authUser.id);

  /*
   * 1. Check trusted platform-administrator authorization.
   * Platform administrators are authorized via private.platform_admin
   * through is_current_platform_admin() and do not require a business
   * membership or a public.profiles row.
   */
  const isPlatformAdminUser =
    await isPlatformAdmin();

  if (isPlatformAdminUser) {
    const adminUser: User = {
      id: authUser.id,
      name:
        authUser.user_metadata?.full_name ??
        authUser.email?.split("@")[0] ??
        "Platform Administrator",
      username:
        authUser.user_metadata?.username ??
        authUser.email?.split("@")[0] ??
        "admin",
      email:
        authUser.email ?? "",
      role: "admin",
      permissions: [],
      active: true,
      createdAt:
        authUser.created_at ??
        new Date().toISOString(),
    };

    cacheCurrentUser(adminUser);

    return {
      status: "platform_admin",
      user: adminUser,
      business: null,
      authUserId: authUser.id,
    };
  }

  /*
   * Query all memberships for this user without filtering active=true in SQL
   * so we can accurately distinguish:
   * 1) Active membership (active === true or active === null)
   * 2) Deactivated membership (row exists with active === false)
   * 3) No membership rows at all
   * 4) Database/network/RLS query error
   */
  const {
    data: memberships,
    error: membershipError,
  } =
    await supabase
      .from(
        "business_members"
      )
      .select(
        `
          id,
          business_id,
          role,
          permissions,
          active,
          created_at
        `
      )
      .eq(
        "user_id",
        authUser.id
      )
      .order(
        "created_at",
        {
          ascending: false,
        }
      );

  if (membershipError) {
    /*
     * Never clear cache or redirect to /register on a database/network error.
     */
    const usableCachedUser =
      cachedUserForAuthId &&
      cachedUserForAuthId.businessId &&
      cachedUserForAuthId.active
        ? cachedUserForAuthId
        : null;

    if (usableCachedUser && isBrowser()) {
      localStorage.setItem(
        SESSION_STORAGE_KEY,
        usableCachedUser.id
      );
    }

    return {
      status: "error",
      user: usableCachedUser,
      business:
        getCachedBusinessById(
          usableCachedUser?.businessId
        ),
      authUserId: authUser.id,
      message:
        membershipError.message ||
        "Unable to verify business membership. Please check your connection and try again.",
    };
  }

  const membershipRows =
    Array.isArray(memberships)
      ? memberships
      : [];

  const activeMembershipRows = membershipRows.filter(
    (row) =>
      row.active !== false &&
      Boolean(row.business_id)
  );

  const preferredBusinessId = isBrowser()
    ? localStorage.getItem(ACTIVE_BUSINESS_STORAGE_KEY)
    : null;

  let activeMembership =
    (preferredBusinessId
      ? activeMembershipRows.find(
          (row) => row.business_id === preferredBusinessId
        )
      : null) ??
    activeMembershipRows[0] ??
    null;

  if (
    membershipRows.length > 0 &&
    !activeMembership
  ) {
    clearAuthenticationCache();

    return {
      status:
        "inactive_membership",
      user: null,
      business: null,
      authUserId: authUser.id,
      message:
        "Your user account has been deactivated. Please contact your business administrator.",
    };
  }

  /*
   * Load profile using select("*") so optional columns never cause
   * a missing-column error across schema versions.
   */
  const {
    data: profileRecord,
    error: profileError,
  } =
    await supabase
      .from("profiles")
      .select("*")
      .eq(
        "id",
        authUser.id
      )
      .maybeSingle();

  const profile =
    profileRecord as {
      id?: string;
      full_name?: string | null;
      username?: string | null;
      email?: string | null;
      role?: string | null;
      permissions?: unknown;
      business_id?: string | null;
      active?: boolean | null;
      created_at?: string | null;
    } | null;

  if (!activeMembership) {
    /*
     * Check if profile holds a fallback business_id link.
     */
    if (
      profile &&
      typeof profile.business_id ===
        "string" &&
      profile.business_id.trim()
        .length > 0
    ) {
      if (profile.active === false) {
        clearAuthenticationCache();

        return {
          status:
            "inactive_membership",
          user: null,
          business: null,
          authUserId: authUser.id,
          message:
            "Your user account has been deactivated. Please contact your business administrator.",
        };
      }

      activeMembership = {
        id:
          profile.id ??
          authUser.id,
        business_id:
          profile.business_id,
        role:
          (profile.role as AppRole) ||
          "owner",
        permissions:
          Array.isArray(
            profile.permissions
          )
            ? profile.permissions
            : [],
        active: true,
        created_at:
          profile.created_at ??
          authUser.created_at ??
          new Date().toISOString(),
      };
    } else if (profileError) {
      const usableCachedUser =
        cachedUserForAuthId &&
        cachedUserForAuthId.businessId &&
        cachedUserForAuthId.active
          ? cachedUserForAuthId
          : null;

      return {
        status: "error",
        user: usableCachedUser,
        business:
          getCachedBusinessById(
            usableCachedUser?.businessId
          ),
        authUserId: authUser.id,
        message:
          profileError.message ||
          "Unable to load user profile. Please try again.",
      };
    } else {
      /*
       * Confirmed: user is authenticated in Supabase Auth,
       * and neither business_members nor profiles has any business link
       * (with zero query errors).
       */
      clearAuthenticationCache();

      return {
        status: "needs_onboarding",
        user: null,
        business: null,
        authUserId: authUser.id,
      };
    }
  }

  /*
   * Load business using select("*") so optional columns never break hydration.
   * Even if loading the businesses row fails or is restricted by RLS,
   * the user's membership in activeMembership.business_id is already confirmed.
   */
  const {
    data: businessRecord,
  } =
    await supabase
      .from("businesses")
      .select("*")
      .eq(
        "id",
        activeMembership.business_id
      )
      .maybeSingle();

  const business =
    businessRecord as {
      id: string;
      name?: string | null;
      status?: string | null;
      payment_status?: string | null;
      plan?: string | null;
      subscription_start_date?: string | null;
      subscription_end_date?: string | null;
      created_at?: string | null;
      updated_at?: string | null;
    } | null;

  const permissions: Permission[] =
    Array.isArray(
      activeMembership.permissions
    )
      ? (
          activeMembership.permissions as Permission[]
        )
      : [];

  const user: User = {
    id: authUser.id,

    name:
      profile?.full_name ??
      authUser.user_metadata
        ?.full_name ??
      authUser.email ??
      "User",

    username:
      profile?.username ??
      authUser.user_metadata
        ?.username ??
      authUser.email
        ?.split("@")[0] ??
      "user",

    email:
      profile?.email ??
      authUser.email ??
      "",

    businessId:
      activeMembership.business_id,

    role:
      (activeMembership.role as AppRole) ||
      "owner",

    permissions,

    active:
      activeMembership.active !==
      false,

    createdAt:
      profile?.created_at ??
      authUser.created_at ??
      new Date().toISOString(),
  };

  let cachedBusiness =
    getCachedBusinessById(
      activeMembership.business_id
    );

  if (business) {
    cachedBusiness =
      cacheSupabaseBusiness(
        {
          id: business.id,
          name:
            business.name ||
            cachedBusiness?.businessName ||
            "My Business",
          status:
            business.status ??
            cachedBusiness?.status ??
            "pending",
          payment_status:
            business.payment_status ??
            cachedBusiness?.paymentStatus ??
            "pending",
          plan:
            business.plan ??
            cachedBusiness?.plan ??
            "Basic",
          subscription_start_date:
            business.subscription_start_date ??
            cachedBusiness?.subscriptionStartDate ??
            null,
          subscription_end_date:
            business.subscription_end_date ??
            cachedBusiness?.subscriptionEndDate ??
            null,
          created_at:
            business.created_at ??
            cachedBusiness?.createdAt ??
            new Date().toISOString(),
          updated_at:
            business.updated_at ??
            cachedBusiness?.updatedAt ??
             null,
        },
        authUser.id
      );
  } else if (!cachedBusiness) {
    cachedBusiness =
      cacheSupabaseBusiness(
        {
          id: activeMembership.business_id,
          name: "My Business",
          status: "pending",
          payment_status: "pending",
          plan: "Basic",
          created_at:
            new Date().toISOString(),
        },
        authUser.id
      );
  }

  cacheCurrentUser(user);

  const normalizedStatus = (
    cachedBusiness?.status ||
    business?.status ||
    "pending"
  ).trim().toLowerCase();

  if (normalizedStatus === "pending") {
    return {
      status: "pending_approval",
      user,
      business: cachedBusiness,
      authUserId: authUser.id,
      message:
        "Your business registration is awaiting platform administrator approval.",
    };
  }

  if (normalizedStatus === "rejected") {
    return {
      status: "rejected",
      user,
      business: cachedBusiness,
      authUserId: authUser.id,
      message:
        "Your business registration has been rejected by the platform administrator.",
    };
  }

  if (normalizedStatus === "suspended") {
    return {
      status: "suspended",
      user,
      business: cachedBusiness,
      authUserId: authUser.id,
      message:
        "Your business account has been suspended by the platform administrator.",
    };
  }

  const eligibility = evaluateBusinessEligibility(cachedBusiness);
  if (!eligibility.eligible && (eligibility.reason === "expired" || eligibility.reason === "unpaid")) {
    return {
      status: "subscription_expired",
      user,
      business: cachedBusiness,
      authUserId: authUser.id,
      message: eligibility.message,
    };
  }

  return {
    status: "authenticated",
    user,
    business: cachedBusiness,
    authUserId: authUser.id,
  };
}

export async function hydrateCurrentUser(): Promise<User | null> {
  const result =
    await resolveCurrentAuthState();

  if (
    result.status ===
      "authenticated" ||
    result.status ===
      "platform_admin" ||
    result.status ===
      "pending_approval" ||
    result.status ===
      "rejected" ||
    result.status ===
      "suspended" ||
    result.status ===
      "subscription_expired" ||
    result.status === "error"
  ) {
    return result.user;
  }

  return null;
}

/*
 * -------------------------------------------------------
 * Current business
 * -------------------------------------------------------
 */

export async function getCurrentBusiness(): Promise<CachedBusiness | null> {
  let user =
    getCurrentUser();

  if (!user?.businessId) {
    user =
      await hydrateCurrentUser();
  }

  if (!user?.businessId) {
    return null;
  }

  const {
    data: businessRecord,
    error,
  } =
    await supabase
      .from("businesses")
      .select("*")
      .eq(
        "id",
        user.businessId
      )
      .maybeSingle();

  const business =
    businessRecord as {
      id: string;
      name?: string | null;
      status?: string | null;
      payment_status?: string | null;
      plan?: string | null;
      subscription_start_date?: string | null;
      subscription_end_date?: string | null;
      created_at?: string | null;
      updated_at?: string | null;
    } | null;

  if (
    error ||
    !business
  ) {
    return getCachedBusinessById(
      user.businessId
    );
  }

  return cacheSupabaseBusiness(
    {
      id: business.id,
      name:
        business.name ||
        "My Business",
      status: business.status,
      payment_status:
        business.payment_status,
      plan: business.plan,
      subscription_start_date:
        business.subscription_start_date,
      subscription_end_date:
        business.subscription_end_date,
      created_at:
        business.created_at,
      updated_at:
        business.updated_at,
    },
    user.id
  );
}

/*
 * -------------------------------------------------------
 * Platform administrator
 * -------------------------------------------------------
 */

export async function isPlatformAdmin(): Promise<boolean> {
  const {
    data,
    error,
  } =
    await supabase.rpc(
      "is_current_platform_admin"
    );

  if (error) {
    return false;
  }

  return data === true;
}

/*
 * -------------------------------------------------------
 * Logout
 * -------------------------------------------------------
 */

export async function logout(): Promise<void> {
  if (!isBrowser()) {
    return;
  }

  clearAuthenticationCache();

  try {
    await supabase.auth.signOut();
  } catch {
    /*
     * Ignore network errors during sign-out after clearing local cache.
     */
  }

  clearAuthenticationCache();
}

/*
 * -------------------------------------------------------
 * Notifications
 * -------------------------------------------------------
 */

export function notifyUsersChanged(): void {
  if (!isBrowser()) {
    return;
  }

  window.dispatchEvent(
    new Event(
      USERS_CHANGED_EVENT
    )
  );
}

export function subscribeToUsers(
  callback: () => void
): () => void {
  if (!isBrowser()) {
    return () => {};
  }

  window.addEventListener(
    USERS_CHANGED_EVENT,
    callback
  );

  return () => {
    window.removeEventListener(
      USERS_CHANGED_EVENT,
      callback
    );
  };
}

/*
 * -------------------------------------------------------
 * Remove cached user
 * -------------------------------------------------------
 */

export function removeCachedUser(
  userId: string
): void {
  if (!userId) {
    return;
  }

  removeUserFromCache(
    userId
  );
}
