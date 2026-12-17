import { NextRequest, NextResponse } from "next/server";
import {
  getAllPermissions,
  getPermissions,
  type Permission,
} from "../../lib/permissions";
import {
  createAdminSupabaseClient,
  getVerifiedServerUser,
} from "../../lib/supabase/server";
import {
  buildRateLimitHeaders,
  buildRateLimitKey,
  checkRateLimit,
} from "../../lib/security/rate-limit";
import {
  assertSameOriginRequest,
  logSafeServerError,
  mergePrivateApiHeaders,
  rejectUnexpectedFields,
} from "../../lib/security/request-guard";
import {
  evaluateBusinessEligibility,
  isValidEmail,
  isValidUsername,
  isValidUuid,
  parseJsonBodyWithLimit,
  validateNewPassword,
} from "../../lib/security/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type EmployeeRole = "manager" | "staff" | "worker";

type BusinessMember = {
  id: string;
  business_id: string;
  user_id: string;
  role: string;
  permissions: unknown;
  active: boolean;
  status?: string | null;
  created_at: string;
};

type Profile = {
  id: string;
  full_name: string | null;
  username: string | null;
  email: string | null;
};

type EmployeeResponse = {
  id: string;
  name: string;
  username: string;
  email: string;
  role: EmployeeRole | "owner";
  permissions: Permission[];
  active: boolean;
  createdAt: string;
  businessId: string;
};

type CallerMembershipResult =
  | {
      ok: true;
      membership: BusinessMember;
    }
  | {
      ok: false;
      error: string;
      status: number;
    };

function jsonError(
  message: string,
  status: number,
  extraHeaders?: Record<string, string>,
) {
  return NextResponse.json(
    { error: message },
    { status, headers: mergePrivateApiHeaders(extraHeaders) },
  );
}

function validateExplicitPermissions(
  value: unknown,
): { ok: true; permissions: Permission[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) {
    return { ok: false, error: "Permissions must be an array of permission keys." };
  }

  const allowed = new Set(getAllPermissions() as Permission[]);
  const cleaned: Permission[] = [];

  for (const item of value) {
    if (typeof item !== "string" || !allowed.has(item as Permission)) {
      return { ok: false, error: "Request contains an invalid permission value." };
    }
    if (!cleaned.includes(item as Permission)) {
      cleaned.push(item as Permission);
    }
  }

  return { ok: true, permissions: cleaned };
}

function normalizePermissions(value: unknown): Permission[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const allowed = new Set(getAllPermissions() as Permission[]);
  const cleaned: Permission[] = [];

  for (const item of value) {
    if (
      typeof item === "string" &&
      allowed.has(item as Permission) &&
      !cleaned.includes(item as Permission)
    ) {
      cleaned.push(item as Permission);
    }
  }

  return cleaned;
}

function isEmployeeRole(value: unknown): value is EmployeeRole {
  return value === "manager" || value === "staff" || value === "worker";
}

/**
 * Resolves the caller's active business membership deterministically.
 * Preserves multi-business support: if the caller belongs to multiple active
 * businesses, an explicit businessId MUST be supplied rather than arbitrarily
 * selecting the first row.
 */
async function resolveCallerMembership(
  userId: string,
  requestedBusinessId: string | null,
): Promise<CallerMembershipResult> {
  const supabaseAdmin = createAdminSupabaseClient();

  if (requestedBusinessId !== null && !isValidUuid(requestedBusinessId)) {
    return {
      ok: false,
      error: "A valid businessId is required.",
      status: 400,
    };
  }

  let query = supabaseAdmin
    .from("business_members")
    .select("id,business_id,user_id,role,permissions,active,status,created_at")
    .eq("user_id", userId)
    .eq("active", true)
    .order("created_at", { ascending: true });

  if (requestedBusinessId) {
    query = query.eq("business_id", requestedBusinessId);
  }

  const { data, error } = await query;

  if (error) {
    logSafeServerError("team-users caller membership lookup failed", error);
    return {
      ok: false,
      error: "Unable to verify your business membership.",
      status: 500,
    };
  }

  const activeRows = ((data ?? []) as BusinessMember[]).filter(
    (row) => row.active !== false && (row.status ?? "active") === "active",
  );

  if (activeRows.length === 0) {
    return {
      ok: false,
      error: requestedBusinessId
        ? "You do not have an active membership in the requested business."
        : "Your account is not connected to an active business.",
      status: 403,
    };
  }

  if (!requestedBusinessId && activeRows.length > 1) {
    return {
      ok: false,
      error:
        "Multiple active business memberships found. Please specify a businessId.",
      status: 400,
    };
  }

  return {
    ok: true,
    membership: activeRows[0],
  };
}

async function ensureBusinessIsActive(
  businessId: string,
): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  const supabaseAdmin = createAdminSupabaseClient();

  const { data: business, error } = await supabaseAdmin
    .from("businesses")
    .select("id,name,status,payment_status,subscription_end_date")
    .eq("id", businessId)
    .maybeSingle();

  if (error) {
    logSafeServerError("team-users business eligibility lookup failed", error);
    return {
      ok: false,
      error: "Unable to verify your business status.",
      status: 500,
    };
  }

  const eligibility = evaluateBusinessEligibility(business);
  if (!eligibility.eligible) {
    return {
      ok: false,
      error: eligibility.message,
      status: eligibility.reason === "not_found" ? 404 : 403,
    };
  }

  return { ok: true };
}

async function loadProfiles(userIds: string[]): Promise<Map<string, Profile>> {
  const map = new Map<string, Profile>();

  if (userIds.length === 0) {
    return map;
  }

  const supabaseAdmin = createAdminSupabaseClient();
  const { data, error } = await supabaseAdmin
    .from("profiles")
    .select("id,full_name,username,email")
    .in("id", userIds);

  if (error) {
    logSafeServerError("team-users profiles lookup failed", error);
    return map;
  }

  for (const row of (data ?? []) as Profile[]) {
    map.set(row.id, row);
  }

  return map;
}

function toEmployeeResponse(
  member: BusinessMember,
  profile: Profile | null,
): EmployeeResponse {
  const safeRole: EmployeeRole | "owner" =
    member.role === "owner" ||
    member.role === "manager" ||
    member.role === "staff" ||
    member.role === "worker"
      ? member.role
      : "staff";

  return {
    id: member.user_id,
    name:
      profile?.full_name ||
      profile?.username ||
      profile?.email ||
      "Employee",
    username: profile?.username || "",
    email: profile?.email || "",
    role: safeRole,
    permissions: normalizePermissions(member.permissions),
    active: member.active !== false && (member.status ?? "active") === "active",
    createdAt: member.created_at,
    businessId: member.business_id,
  };
}

/**
 * GET
 * Returns all team accounts for the caller's explicitly scoped active business.
 * Allowed for the business owner or an active member with explicit `accounts.view`.
 */
export async function GET(request: NextRequest) {
  try {
    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      buildRateLimitKey({ userId: authResult.user.id, request }),
      { namespace: "team-users-read", limit: 60, windowMs: 60_000 },
    );
    if (!rateResult.allowed) {
      return jsonError(
        rateResult.backend === "unavailable"
          ? "Rate-limit protection is temporarily unavailable. Please try again shortly."
          : "Too many requests. Please wait a moment and try again.",
        rateResult.backend === "unavailable" ? 503 : 429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const requestedBusinessId =
      request.nextUrl.searchParams.get("businessId")?.trim() || null;

    const membershipResult = await resolveCallerMembership(
      authResult.user.id,
      requestedBusinessId,
    );
    if (!membershipResult.ok) {
      return jsonError(membershipResult.error, membershipResult.status);
    }

    const { membership } = membershipResult;

    const businessStatus = await ensureBusinessIsActive(membership.business_id);
    if (!businessStatus.ok) {
      return jsonError(businessStatus.error, businessStatus.status);
    }

    const callerPermissions = normalizePermissions(membership.permissions);
    const allowedToView =
      membership.role === "owner" ||
      callerPermissions.includes("accounts.view") ||
      callerPermissions.includes("accounts.manage");

    if (!allowedToView) {
      return jsonError(
        "You do not have permission to view employee accounts.",
        403,
      );
    }

    const supabaseAdmin = createAdminSupabaseClient();
    const { data: businessMembers, error: membersError } = await supabaseAdmin
      .from("business_members")
      .select("id,business_id,user_id,role,permissions,active,status,created_at")
      .eq("business_id", membership.business_id)
      .order("created_at", { ascending: true });

    if (membersError) {
      logSafeServerError("GET /api/team-users query error", membersError);
      return jsonError("Failed to load employee accounts.", 500);
    }

    const members = (businessMembers ?? []) as BusinessMember[];
    const profiles = await loadProfiles(members.map((item) => item.user_id));

    const employees = members.map((item) =>
      toEmployeeResponse(item, profiles.get(item.user_id) ?? null),
    );

    return NextResponse.json(
      { employees },
      { headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)) },
    );
  } catch (error) {
    logSafeServerError("GET /api/team-users unexpected error", error);
    return jsonError("Failed to load employee accounts.", 500);
  }
}

/**
 * POST
 * ONLY the shop owner of an active, paid, unexpired business can create employee accounts.
 */
export async function POST(request: NextRequest) {
  let createdAuthUserId: string | null = null;
  let createdProfile = false;

  try {
    const originCheck = assertSameOriginRequest(request);
    if (!originCheck.ok) {
      return jsonError(originCheck.error, originCheck.status);
    }

    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      buildRateLimitKey({ userId: authResult.user.id, request }),
      {
        namespace: "team-users-write",
        limit: 20,
        windowMs: 60_000,
        sensitive: true,
      },
    );
    if (!rateResult.allowed) {
      return jsonError(
        rateResult.backend === "unavailable"
          ? "Rate-limit protection is temporarily unavailable. Please try again shortly."
          : "Too many team-management requests. Please wait a moment and try again.",
        rateResult.backend === "unavailable" ? 503 : 429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const parsedBody = await parseJsonBodyWithLimit(request, 32 * 1024);
    if (!parsedBody.ok) {
      return jsonError(parsedBody.error, parsedBody.status);
    }
    const body = parsedBody.data;

    const fieldCheck = rejectUnexpectedFields(body, [
      "businessId",
      "name",
      "username",
      "email",
      "password",
      "role",
      "permissions",
    ]);
    if (!fieldCheck.ok) {
      return jsonError(fieldCheck.error, fieldCheck.status);
    }

    const requestedBusinessId =
      typeof body.businessId === "string" ? body.businessId.trim() : "";

    if (!isValidUuid(requestedBusinessId)) {
      return jsonError("A valid businessId is required.", 400);
    }

    const membershipResult = await resolveCallerMembership(
      authResult.user.id,
      requestedBusinessId,
    );
    if (!membershipResult.ok) {
      return jsonError(membershipResult.error, membershipResult.status);
    }

    const callerMembership = membershipResult.membership;

    if (callerMembership.role !== "owner") {
      return jsonError(
        "Only the shop owner can create employee accounts.",
        403,
      );
    }

    const businessStatus = await ensureBusinessIsActive(
      callerMembership.business_id,
    );
    if (!businessStatus.ok) {
      return jsonError(businessStatus.error, businessStatus.status);
    }

    const name = typeof body.name === "string" ? body.name.trim() : "";
    const username =
      typeof body.username === "string"
        ? body.username.trim().toLowerCase()
        : "";
    const email =
      typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const role = body.role;

    if (!name) {
      return jsonError("Employee name is required.", 400);
    }

    if (name.length > 120) {
      return jsonError("Employee name is too long.", 400);
    }

    if (!username || !isValidUsername(username)) {
      return jsonError(
        "Username must be 3-32 characters and may contain only lowercase letters, numbers, dots, underscores, or hyphens.",
        400,
      );
    }

    if (!email || !isValidEmail(email)) {
      return jsonError("A valid employee email is required.", 400);
    }

    const passwordValidation = validateNewPassword(password);
    if (!passwordValidation.valid) {
      return jsonError(passwordValidation.error, 400);
    }

    if (!isEmployeeRole(role)) {
      return jsonError(
        "Employee role must be manager, staff, or worker.",
        400,
      );
    }

    let permissions: Permission[];
    if (
      Object.prototype.hasOwnProperty.call(body, "permissions") &&
      body.permissions !== undefined
    ) {
      const permissionCheck = validateExplicitPermissions(body.permissions);
      if (!permissionCheck.ok) {
        return jsonError(permissionCheck.error, 400);
      }
      permissions = permissionCheck.permissions;
    } else {
      permissions = getPermissions(role);
    }

    const supabaseAdmin = createAdminSupabaseClient();

    const { data: existingUsername, error: usernameError } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("username", username)
      .limit(1)
      .maybeSingle();

    if (usernameError) {
      logSafeServerError("POST /api/team-users username check error", usernameError);
      return jsonError("Failed to check username availability.", 500);
    }

    if (existingUsername) {
      return jsonError("That username is already in use.", 409);
    }

    const { data: authData, error: authError } =
      await supabaseAdmin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: {
          full_name: name,
          username,
        },
      });

    if (authError || !authData.user) {
      logSafeServerError("POST /api/team-users auth create error", authError);
      const isDuplicateEmail =
        authError?.message?.toLowerCase().includes("already") ||
        authError?.status === 422;
      return jsonError(
        isDuplicateEmail
          ? "An account with that email address already exists."
          : "Failed to create employee authentication account.",
        isDuplicateEmail ? 409 : 400,
      );
    }

    createdAuthUserId = authData.user.id;

    const { error: profileError } = await supabaseAdmin.from("profiles").insert({
      id: createdAuthUserId,
      name,
      full_name: name,
      username,
      email,
      role,
      business_id: callerMembership.business_id,
      active: true,
      status: "active",
      is_platform_admin: false,
    });

    if (profileError) {
      logSafeServerError("POST /api/team-users profile insert error", profileError);
      await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
      createdAuthUserId = null;
      return jsonError("Failed to create employee profile.", 500);
    }

    createdProfile = true;

    const { data: newMembership, error: membershipError } = await supabaseAdmin
      .from("business_members")
      .insert({
        business_id: callerMembership.business_id,
        user_id: createdAuthUserId,
        role,
        permissions,
        active: true,
        status: "active",
      })
      .select("id,business_id,user_id,role,permissions,active,status,created_at")
      .single();

    if (membershipError || !newMembership) {
      logSafeServerError(
        "POST /api/team-users membership insert error",
        membershipError,
      );
      if (createdProfile) {
        await supabaseAdmin
          .from("profiles")
          .delete()
          .eq("id", createdAuthUserId);
      }
      await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
      createdAuthUserId = null;
      return jsonError("Failed to connect employee to the business.", 500);
    }

    const employee = toEmployeeResponse(newMembership as BusinessMember, {
      id: createdAuthUserId,
      full_name: name,
      username,
      email,
    });

    return NextResponse.json(
      { employee },
      {
        status: 201,
        headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)),
      },
    );
  } catch (error) {
    if (createdAuthUserId) {
      try {
        const supabaseAdmin = createAdminSupabaseClient();
        await supabaseAdmin
          .from("business_members")
          .delete()
          .eq("user_id", createdAuthUserId);
        await supabaseAdmin
          .from("profiles")
          .delete()
          .eq("id", createdAuthUserId);
        await supabaseAdmin.auth.admin.deleteUser(createdAuthUserId);
      } catch (cleanupError) {
        logSafeServerError("Employee creation rollback error", cleanupError);
      }
    }

    logSafeServerError("POST /api/team-users unexpected error", error);
    return jsonError("Failed to create employee account.", 500);
  }
}

/**
 * PATCH
 * ONLY the shop owner of an active, paid, unexpired business can activate/deactivate
 * employees or update their permissions within their own business.
 */
export async function PATCH(request: NextRequest) {
  try {
    const originCheck = assertSameOriginRequest(request);
    if (!originCheck.ok) {
      return jsonError(originCheck.error, originCheck.status);
    }

    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      buildRateLimitKey({ userId: authResult.user.id, request }),
      {
        namespace: "team-users-write",
        limit: 30,
        windowMs: 60_000,
        sensitive: true,
      },
    );
    if (!rateResult.allowed) {
      return jsonError(
        rateResult.backend === "unavailable"
          ? "Rate-limit protection is temporarily unavailable. Please try again shortly."
          : "Too many team-management requests. Please wait a moment and try again.",
        rateResult.backend === "unavailable" ? 503 : 429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const parsedBody = await parseJsonBodyWithLimit(request, 32 * 1024);
    if (!parsedBody.ok) {
      return jsonError(parsedBody.error, parsedBody.status);
    }
    const body = parsedBody.data;

    const fieldCheck = rejectUnexpectedFields(body, [
      "id",
      "businessId",
      "active",
      "permissions",
      "role",
    ]);
    if (!fieldCheck.ok) {
      return jsonError(fieldCheck.error, fieldCheck.status);
    }

    const requestedBusinessId =
      typeof body.businessId === "string" && body.businessId.trim()
        ? body.businessId.trim()
        : request.nextUrl.searchParams.get("businessId")?.trim() || null;

    const membershipResult = await resolveCallerMembership(
      authResult.user.id,
      requestedBusinessId,
    );
    if (!membershipResult.ok) {
      return jsonError(membershipResult.error, membershipResult.status);
    }

    const callerMembership = membershipResult.membership;

    if (callerMembership.role !== "owner") {
      return jsonError(
        "Only the shop owner can manage employee accounts.",
        403,
      );
    }

    const businessStatus = await ensureBusinessIsActive(
      callerMembership.business_id,
    );
    if (!businessStatus.ok) {
      return jsonError(businessStatus.error, businessStatus.status);
    }

    const employeeId = typeof body.id === "string" ? body.id.trim() : "";
    if (!isValidUuid(employeeId)) {
      return jsonError("A valid employee account ID is required.", 400);
    }

    if (employeeId === authResult.user.id) {
      return jsonError(
        "The shop owner account cannot be changed through this endpoint.",
        400,
      );
    }

    // Explicitly block any role escalation attempts via PATCH
    if (
      Object.prototype.hasOwnProperty.call(body, "role") &&
      body.role !== undefined
    ) {
      if (!isEmployeeRole(body.role)) {
        return jsonError(
          "Employee role must be manager, staff, or worker.",
          400,
        );
      }
    }

    const supabaseAdmin = createAdminSupabaseClient();

    const { data: targetMember, error: targetError } = await supabaseAdmin
      .from("business_members")
      .select("id,business_id,user_id,role,permissions,active,status,created_at")
      .eq("user_id", employeeId)
      .eq("business_id", callerMembership.business_id)
      .maybeSingle();

    if (targetError) {
      logSafeServerError("PATCH /api/team-users target lookup error", targetError);
      return jsonError("Failed to find employee account.", 500);
    }

    if (!targetMember) {
      return jsonError("Employee account not found in your business.", 404);
    }

    if (targetMember.role === "owner") {
      return jsonError(
        "The shop owner account cannot be modified as an employee.",
        403,
      );
    }

    const updates: {
      active?: boolean;
      status?: string;
      permissions?: Permission[];
      role?: EmployeeRole;
    } = {};

    if (typeof body.active === "boolean") {
      updates.active = body.active;
      updates.status = body.active ? "active" : "inactive";
    }

    if (Object.prototype.hasOwnProperty.call(body, "permissions")) {
      const permissionCheck = validateExplicitPermissions(body.permissions);
      if (!permissionCheck.ok) {
        return jsonError(permissionCheck.error, 400);
      }
      updates.permissions = permissionCheck.permissions;
    }

    if (isEmployeeRole(body.role)) {
      updates.role = body.role;
    }

    if (
      updates.active === undefined &&
      updates.permissions === undefined &&
      updates.role === undefined
    ) {
      return jsonError("No valid employee changes were supplied.", 400);
    }

    const { data: updatedMember, error: updateError } = await supabaseAdmin
      .from("business_members")
      .update(updates)
      .eq("id", targetMember.id)
      .eq("business_id", callerMembership.business_id)
      .select("id,business_id,user_id,role,permissions,active,status,created_at")
      .single();

    if (updateError || !updatedMember) {
      logSafeServerError("PATCH /api/team-users update error", updateError);
      return jsonError("Failed to update employee account.", 500);
    }

    // Keep profiles.active/status consistent when the employee has no other active business.
    if (typeof updates.active === "boolean") {
      if (updates.active) {
        const { error: reactivateProfileError } = await supabaseAdmin
          .from("profiles")
          .update({ active: true, status: "active" })
          .eq("id", employeeId)
          .eq("business_id", callerMembership.business_id);
        if (reactivateProfileError) {
          logSafeServerError(
            "PATCH /api/team-users profile reactivation sync error",
            reactivateProfileError,
          );
        }
      } else {
        const { data: otherActiveMemberships } = await supabaseAdmin
          .from("business_members")
          .select("id")
          .eq("user_id", employeeId)
          .eq("active", true)
          .eq("status", "active")
          .limit(1);

        if (!otherActiveMemberships || otherActiveMemberships.length === 0) {
          const { error: deactivateProfileError } = await supabaseAdmin
            .from("profiles")
            .update({ active: false, status: "inactive" })
            .eq("id", employeeId)
            .eq("business_id", callerMembership.business_id);
          if (deactivateProfileError) {
            logSafeServerError(
              "PATCH /api/team-users profile deactivation sync error",
              deactivateProfileError,
            );
          }
        }
      }
    }

    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id,full_name,username,email")
      .eq("id", employeeId)
      .maybeSingle();

    return NextResponse.json(
      {
        employee: toEmployeeResponse(
          updatedMember as BusinessMember,
          (profile as Profile | null) ?? null,
        ),
      },
      { headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)) },
    );
  } catch (error) {
    logSafeServerError("PATCH /api/team-users unexpected error", error);
    return jsonError("Failed to update employee account.", 500);
  }
}

/**
 * DELETE
 * ONLY the shop owner of an active, paid, unexpired business can remove an employee
 * from THEIR business.
 *
 * SECURITY FIX (SEC-14):
 * Removes ONLY the business_members link for the caller's business.
 * Does NOT delete the employee's global auth.users account, preserving any memberships
 * in other businesses and any Marketplace buyer conversations.
 */
export async function DELETE(request: NextRequest) {
  try {
    const originCheck = assertSameOriginRequest(request);
    if (!originCheck.ok) {
      return jsonError(originCheck.error, originCheck.status);
    }

    const authResult = await getVerifiedServerUser(request);
    if (!authResult.ok) {
      return jsonError(authResult.error, authResult.status);
    }

    const rateResult = await checkRateLimit(
      buildRateLimitKey({ userId: authResult.user.id, request }),
      {
        namespace: "team-users-write",
        limit: 20,
        windowMs: 60_000,
        sensitive: true,
      },
    );
    if (!rateResult.allowed) {
      return jsonError(
        rateResult.backend === "unavailable"
          ? "Rate-limit protection is temporarily unavailable. Please try again shortly."
          : "Too many team-management requests. Please wait a moment and try again.",
        rateResult.backend === "unavailable" ? 503 : 429,
        buildRateLimitHeaders(rateResult),
      );
    }

    const requestedBusinessId =
      request.nextUrl.searchParams.get("businessId")?.trim() || null;

    const membershipResult = await resolveCallerMembership(
      authResult.user.id,
      requestedBusinessId,
    );
    if (!membershipResult.ok) {
      return jsonError(membershipResult.error, membershipResult.status);
    }

    const callerMembership = membershipResult.membership;

    if (callerMembership.role !== "owner") {
      return jsonError(
        "Only the shop owner can remove employee accounts.",
        403,
      );
    }

    const businessStatus = await ensureBusinessIsActive(
      callerMembership.business_id,
    );
    if (!businessStatus.ok) {
      return jsonError(businessStatus.error, businessStatus.status);
    }

    const employeeId = request.nextUrl.searchParams.get("id")?.trim() || "";
    if (!isValidUuid(employeeId)) {
      return jsonError("A valid employee account ID is required.", 400);
    }

    if (employeeId === authResult.user.id) {
      return jsonError("The shop owner account cannot be removed here.", 400);
    }

    const supabaseAdmin = createAdminSupabaseClient();

    const { data: targetMember, error: targetError } = await supabaseAdmin
      .from("business_members")
      .select("id,business_id,user_id,role")
      .eq("user_id", employeeId)
      .eq("business_id", callerMembership.business_id)
      .maybeSingle();

    if (targetError) {
      logSafeServerError("DELETE /api/team-users target lookup error", targetError);
      return jsonError("Failed to find employee account.", 500);
    }

    if (!targetMember) {
      return jsonError("Employee account not found in your business.", 404);
    }

    if (targetMember.role === "owner") {
      return jsonError(
        "The shop owner account cannot be removed as an employee.",
        403,
      );
    }

    // Remove ONLY this business membership — never delete the global auth.users identity.
    const { error: memberDeleteError } = await supabaseAdmin
      .from("business_members")
      .delete()
      .eq("id", targetMember.id)
      .eq("business_id", callerMembership.business_id);

    if (memberDeleteError) {
      logSafeServerError(
        "DELETE /api/team-users membership delete error",
        memberDeleteError,
      );
      return jsonError(
        "Failed to remove the employee from your business.",
        500,
      );
    }

    // If profiles.business_id pointed to this business, re-point to another active
    // membership (multi-business safe) or clear it to null without deleting the profile.
    const { data: remainingMemberships } = await supabaseAdmin
      .from("business_members")
      .select("business_id")
      .eq("user_id", employeeId)
      .eq("active", true)
      .eq("status", "active")
      .order("created_at", { ascending: true })
      .limit(1);

    const nextBusinessId = remainingMemberships?.[0]?.business_id ?? null;

    const { error: profileUpdateError } = await supabaseAdmin
      .from("profiles")
      .update({ business_id: nextBusinessId })
      .eq("id", employeeId)
      .eq("business_id", callerMembership.business_id);

    if (profileUpdateError) {
      logSafeServerError(
        "DELETE /api/team-users profile business_id cleanup error",
        profileUpdateError,
      );
    }

    return NextResponse.json(
      {
        success: true,
        removedUserId: employeeId,
        businessId: callerMembership.business_id,
      },
      { headers: mergePrivateApiHeaders(buildRateLimitHeaders(rateResult)) },
    );
  } catch (error) {
    logSafeServerError("DELETE /api/team-users unexpected error", error);
    return jsonError("Failed to remove employee from your business.", 500);
  }
}
