"use client";

import {
  useEffect,
  useState,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import {
  getCachedBusinessById,
  getCurrentBusiness,
  getCurrentUser,
  logout,
  resolveCurrentAuthState,
  type CachedBusiness,
  type User,
} from "@/app/lib/auth";

import { hasPermission } from "@/app/lib/permissions";

export default function DashboardPage() {
  const router = useRouter();

  const [user, setUser] = useState<User | null>(null);

  const [business, setBusiness] =
    useState<CachedBusiness | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] =
    useState("");
  const [approvalState, setApprovalState] =
    useState<"active" | "pending" | "rejected" | "suspended" | "subscription_expired">("active");
  const [retryCount, setRetryCount] =
    useState(0);

  useEffect(() => {
    let cancelled = false;

    async function loadDashboard() {
      try {
        const authState =
          await resolveCurrentAuthState();

        if (cancelled) {
          return;
        }

        if (
          authState.status === "unauthenticated"
        ) {
          router.replace("/auth");
          return;
        }

        if (
          authState.status === "platform_admin"
        ) {
          router.replace("/admin/dashboard");
          return;
        }

        if (
          authState.status ===
          "inactive_membership"
        ) {
          await logout();
          if (!cancelled) {
            router.replace("/auth");
          }
          return;
        }

        if (
          authState.status === "needs_onboarding"
        ) {
          router.replace("/register");
          return;
        }

        if (authState.status === "pending_approval") {
          setUser(authState.user);
          setBusiness(authState.business);
          setApprovalState("pending");
          return;
        }

        if (authState.status === "rejected") {
          setUser(authState.user);
          setBusiness(authState.business);
          setApprovalState("rejected");
          return;
        }

        if (authState.status === "suspended") {
          setUser(authState.user);
          setBusiness(authState.business);
          setApprovalState("suspended");
          return;
        }

        if (authState.status === "subscription_expired") {
          setUser(authState.user);
          setBusiness(authState.business);
          setApprovalState("subscription_expired");
          return;
        }

        if (authState.status === "error") {
          const fallbackUser =
            authState.user ?? getCurrentUser();

          if (fallbackUser) {
            setUser(fallbackUser);
            const cachedBiz =
              authState.business ??
              getCachedBusinessById(
                fallbackUser.businessId,
              );
            setBusiness(cachedBiz);
            const status = cachedBiz?.status?.toLowerCase();
            if (status === "pending") {
              setApprovalState("pending");
            } else if (status === "rejected") {
              setApprovalState("rejected");
            } else if (status === "suspended") {
              setApprovalState("suspended");
            } else {
              setApprovalState("active");
            }
            return;
          }

          setLoadError(
            authState.message ??
              "Unable to load your account details right now. Please check your internet connection and try again.",
          );
          return;
        }

        if (authState.user) {
          setUser(authState.user);
          const currentBusiness =
            authState.business ??
            (await getCurrentBusiness());
          if (!cancelled) {
            setBusiness(currentBusiness);
            const status = currentBusiness?.status?.toLowerCase();
            if (status === "pending") {
              setApprovalState("pending");
            } else if (status === "rejected") {
              setApprovalState("rejected");
            } else if (status === "suspended") {
              setApprovalState("suspended");
            } else {
              setApprovalState("active");
            }
          }
        }
      } catch {
        if (cancelled) {
          return;
        }

        const fallbackUser = getCurrentUser();
        if (fallbackUser) {
          const cachedBiz =
            getCachedBusinessById(
              fallbackUser.businessId,
            );
          setUser(fallbackUser);
          setBusiness(cachedBiz);
          const status = cachedBiz?.status?.toLowerCase();
          if (status === "pending") {
            setApprovalState("pending");
          } else if (status === "rejected") {
            setApprovalState("rejected");
          } else if (status === "suspended") {
            setApprovalState("suspended");
          } else {
            setApprovalState("active");
          }
        } else {
          setLoadError(
            "Unable to load your dashboard right now. Please try again.",
          );
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }

    void loadDashboard();

    return () => {
      cancelled = true;
    };
  }, [retryCount, router]);

  function handleRetry() {
    setLoadError("");
    setLoading(true);
    setRetryCount((prev) => prev + 1);
  }

  async function handleLogout() {
    await logout();
    router.replace("/auth");
  }

  if (loading && !user) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-gray-100">
        <p className="text-gray-600">
          Loading RwandaInventory...
        </p>
      </main>
    );
  }

  if (!user && loadError) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-gray-100 p-6">
        <div className="w-full max-w-md rounded-2xl bg-white p-8 text-center shadow-sm">
          <h1 className="text-xl font-bold text-gray-900">
            Connection Issue
          </h1>

          <p className="mt-3 text-sm text-gray-600">
            {loadError}
          </p>

          <div className="mt-6 flex justify-center gap-3">
            <button
              type="button"
              onClick={handleRetry}
              className="rounded-lg bg-black px-5 py-2.5 text-sm font-semibold text-white hover:bg-gray-800"
            >
              Retry
            </button>

            <button
              type="button"
              onClick={() => void handleLogout()}
              className="rounded-lg border border-gray-300 px-5 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50"
            >
              Sign Out
            </button>
          </div>
        </div>
      </main>
    );
  }

  if (!user) {
    return null;
  }

  const isOwner = user.role === "owner";

  /*
   * IMPORTANT:
   *
   * The third argument is user.permissions.
   *
   * This means the user's actual custom
   * permissions are respected instead of
   * relying only on default role permissions.
   */

  const canViewProducts = hasPermission(
    user.role,
    "products.view",
    user.permissions,
  );

  const canCreateProducts = hasPermission(
    user.role,
    "products.create",
    user.permissions,
  );

  const canViewStock = hasPermission(
    user.role,
    "stock.view",
    user.permissions,
  );

  const canViewSales = hasPermission(
    user.role,
    "sales.view",
    user.permissions,
  );

  const canCreateSales = hasPermission(
    user.role,
    "sales.create",
    user.permissions,
  );

  const canViewReports = hasPermission(
    user.role,
    "reports.view",
    user.permissions,
  );

  const canManageAccounts = hasPermission(
    user.role,
    "accounts.manage",
    user.permissions,
  );

  const canManageSettings = hasPermission(
    user.role,
    "settings.manage",
    user.permissions,
  );

  const canViewExpenses = hasPermission(
    user.role,
    "expenses.view",
    user.permissions,
  );

  return (
    <main className="min-h-screen bg-gray-100">
      <header className="border-b bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-5">
          <div>
            <h1 className="text-2xl font-bold text-gray-900">
              RwandaInventory
            </h1>

            <p className="mt-1 text-sm text-gray-500">
              {business
                ? business.businessName
                : "Business Dashboard"}
            </p>
          </div>

          <div className="flex items-center gap-4">
            <div className="hidden text-right sm:block">
              <p className="text-sm font-semibold text-gray-900">
                {user.name}
              </p>

              <p className="text-xs capitalize text-gray-500">
                {user.role}
              </p>
            </div>

            <button
              type="button"
              onClick={handleLogout}
              className="rounded-lg bg-black px-4 py-2 text-sm font-medium text-white hover:bg-gray-800"
            >
              Logout
            </button>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-7xl px-6 py-8">
        <section className="mb-8">
          <div className="rounded-2xl bg-black p-6 text-white">
            <p className="text-sm text-gray-300">
              Welcome back
            </p>

            <h2 className="mt-1 text-3xl font-bold">
              {user.name}
            </h2>

            <p className="mt-2 text-gray-300">
              Manage your business, products, stock and sales
              from one place.
            </p>

            {business && (
              <div className="mt-5 flex flex-wrap gap-3">
                <span className="rounded-full bg-white/10 px-4 py-2 text-sm">
                  Business: {business.businessName}
                </span>

                <span className="rounded-full bg-white/10 px-4 py-2 text-sm capitalize">
                  Status: {business.status}
                </span>

                <span className="rounded-full bg-white/10 px-4 py-2 text-sm">
                  Plan: {business.plan}
                </span>
              </div>
            )}
          </div>
        </section>

        {approvalState === "pending" ? (
          <section className="rounded-2xl border border-amber-200 bg-white p-8 shadow-sm">
            <div className="flex flex-col items-center text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-amber-50 text-amber-600 text-3xl">
                ⏳
              </div>

              <h2 className="mt-4 text-2xl font-bold text-gray-900">
                Awaiting Administrator Approval
              </h2>

              <p className="mt-2 max-w-xl text-gray-600 leading-relaxed text-sm sm:text-base">
                Your business registration has been received and is currently under review by the platform administrator.
                Operational features (including recording sales, creating products, receiving or adjusting stock, and logging expenses)
                are locked until your application is approved.
              </p>

              <div className="mt-6 w-full max-w-md rounded-xl bg-gray-50 p-5 text-left border border-gray-200">
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">
                  Registration Details
                </h3>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <dt className="text-gray-500">Business Name:</dt>
                  <dd className="font-medium text-gray-900">{business?.businessName ?? "N/A"}</dd>

                  <dt className="text-gray-500">Registered Owner:</dt>
                  <dd className="font-medium text-gray-900">{user.name}</dd>

                  <dt className="text-gray-500">Account Role:</dt>
                  <dd className="font-medium text-gray-900 capitalize">{user.role}</dd>

                  <dt className="text-gray-500">Review Status:</dt>
                  <dd className="font-medium text-amber-600">Pending Approval</dd>

                  <dt className="text-gray-500">Plan Selected:</dt>
                  <dd className="font-medium text-gray-900">{business?.plan ?? "Basic"}</dd>
                </dl>
              </div>

              <div className="mt-6 flex flex-wrap justify-center gap-3">
                <button
                  type="button"
                  onClick={handleRetry}
                  className="rounded-lg bg-black px-5 py-2.5 text-sm font-semibold text-white hover:bg-gray-800"
                >
                  Check Approval Status
                </button>

                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="rounded-lg border border-gray-300 px-5 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50"
                >
                  Sign Out
                </button>
              </div>
            </div>
          </section>
        ) : approvalState === "rejected" ? (
          <section className="rounded-2xl border border-red-200 bg-white p-8 shadow-sm">
            <div className="flex flex-col items-center text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-red-50 text-red-600 text-3xl">
                ✕
              </div>

              <h2 className="mt-4 text-2xl font-bold text-gray-900">
                Registration Application Rejected
              </h2>

              <p className="mt-2 max-w-xl text-gray-600 leading-relaxed text-sm sm:text-base">
                Your business registration was not approved by the platform administrator.
                Operational services are disabled for this account. If you believe this is an error or require assistance, please contact platform support.
              </p>

              <div className="mt-6 w-full max-w-md rounded-xl bg-gray-50 p-5 text-left border border-gray-200">
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">
                  Account Details
                </h3>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <dt className="text-gray-500">Business Name:</dt>
                  <dd className="font-medium text-gray-900">{business?.businessName ?? "N/A"}</dd>

                  <dt className="text-gray-500">Status:</dt>
                  <dd className="font-medium text-red-600">Rejected</dd>
                </dl>
              </div>

              <div className="mt-6 flex justify-center gap-3">
                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="rounded-lg bg-black px-5 py-2.5 text-sm font-semibold text-white hover:bg-gray-800"
                >
                  Sign Out
                </button>
              </div>
            </div>
          </section>
        ) : approvalState === "suspended" ? (
          <section className="rounded-2xl border border-rose-200 bg-white p-8 shadow-sm">
            <div className="flex flex-col items-center text-center">
              <div className="flex h-16 w-16 items-center justify-center rounded-full bg-rose-50 text-rose-600 text-3xl">
                ⛔
              </div>

              <h2 className="mt-4 text-2xl font-bold text-gray-900">
                Business Account Suspended
              </h2>

              <p className="mt-2 max-w-xl text-gray-600 leading-relaxed text-sm sm:text-base">
                Access to this business account has been suspended by the platform administrator.
                All operational actions (including sales, products, stock modifications, and expense records) are temporarily frozen.
              </p>

              <div className="mt-6 w-full max-w-md rounded-xl bg-gray-50 p-5 text-left border border-gray-200">
                <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">
                  Account Details
                </h3>
                <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
                  <dt className="text-gray-500">Business Name:</dt>
                  <dd className="font-medium text-gray-900">{business?.businessName ?? "N/A"}</dd>

                  <dt className="text-gray-500">Status:</dt>
                  <dd className="font-medium text-rose-600">Suspended</dd>
                </dl>
              </div>

              <div className="mt-6 flex flex-wrap justify-center gap-3">
                <button
                  type="button"
                  onClick={handleRetry}
                  className="rounded-lg bg-black px-5 py-2.5 text-sm font-semibold text-white hover:bg-gray-800"
                >
                  Check Account Status
                </button>

                <button
                  type="button"
                  onClick={() => void handleLogout()}
                  className="rounded-lg border border-gray-300 px-5 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50"
                >
                  Sign Out
                </button>
              </div>
            </div>
          </section>
        ) : approvalState === "subscription_expired" ? (
          <section className="rounded-2xl border border-amber-200 bg-white p-8 shadow-sm">
            <div className="flex flex-col items-center text-center">
              <h2 className="mt-2 text-2xl font-bold text-gray-900">
                Subscription Renewal Required
              </h2>

              <p className="mt-2 max-w-xl text-sm leading-relaxed text-gray-600 sm:text-base">
                Your business subscription is currently unpaid or expired.
                Operational features are locked until payment is confirmed.
              </p>

              <div className="mt-6 flex flex-wrap justify-center gap-3">
                {canManageSettings && (
                  <Link
                    href="/subscription"
                    className="rounded-lg bg-black px-5 py-2.5 text-sm font-semibold text-white hover:bg-gray-800"
                  >
                    View Subscription Details
                  </Link>
                )}

                <button
                  type="button"
                  onClick={handleRetry}
                  className="rounded-lg border border-gray-300 px-5 py-2.5 text-sm font-semibold text-gray-700 hover:bg-gray-50"
                >
                  Check Status
                </button>
              </div>
            </div>
          </section>
        ) : (
        <section>
          <div className="mb-5">
            <h2 className="text-2xl font-bold text-gray-900">
              Business Management
            </h2>

            <p className="mt-1 text-gray-600">
              Choose what you want to manage.
            </p>
          </div>

          <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
            <Link
              href="/marketplace"
              className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
            >
              <div className="text-4xl">🛍️</div>

              <h3 className="mt-4 text-xl font-bold text-gray-900">
                Marketplace
              </h3>

              <p className="mt-2 text-sm text-gray-600">
                Discover products listed by RwandaInventory businesses.
              </p>
            </Link>

            {canViewProducts && (
              <Link
                href="/products"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">📦</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Products
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  Register, edit and manage products in your
                  business.
                </p>
              </Link>
            )}

            {canCreateProducts && (
              <Link
                href="/products/add"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">➕</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Add Product
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  Register a new product, barcode, price and
                  stock.
                </p>
              </Link>
            )}

            {canViewStock && (
              <Link
                href="/stock"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">📥</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Stock
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  Receive stock, make adjustments and check
                  stock history.
                </p>
              </Link>
            )}

            {canViewSales && (
              <Link
                href="/sales"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">🛒</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Sales
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  View and manage business sales.
                </p>
              </Link>
            )}

            {canCreateSales && (
              <Link
                href="/sales/new"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">💰</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Record Sale
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  Record a new customer sale and automatically
                  update stock.
                </p>
              </Link>
            )}

            {canViewReports && (
              <Link
                href="/reports"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">📊</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Reports
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  View sales, stock and business performance
                  reports.
                </p>
              </Link>
            )}

            {canViewExpenses && (
              <Link
                href="/expenses"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">💵</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Expenses
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  View and manage business expenses.
                </p>
              </Link>
            )}

            {canManageAccounts && (
              <Link
                href="/accounts"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">👥</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Employee Accounts
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  Create and manage Manager, Staff and Worker
                  accounts.
                </p>
              </Link>
            )}

            {canManageSettings && (
              <Link
                href="/settings"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">⚙️</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Settings
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  Manage business settings, units and
                  packaging.
                </p>
              </Link>
            )}

            {isOwner && business && (
              <Link
                href="/subscription"
                className="rounded-2xl bg-white p-6 shadow-sm transition hover:-translate-y-1 hover:shadow-md"
              >
                <div className="text-4xl">🔐</div>

                <h3 className="mt-4 text-xl font-bold text-gray-900">
                  Subscription
                </h3>

                <p className="mt-2 text-sm text-gray-600">
                  View your plan, payment status and
                  subscription expiry.
                </p>
              </Link>
            )}
          </div>
        </section>
        )}

        {!business && (
          <section className="mt-8 rounded-xl border border-yellow-200 bg-yellow-50 p-5">
            <h3 className="font-bold text-yellow-900">
              Business not connected
            </h3>

            <p className="mt-1 text-sm text-yellow-800">
              Your account is not currently connected to a
              business.
            </p>
          </section>
        )}
      </div>
    </main>
  );
}