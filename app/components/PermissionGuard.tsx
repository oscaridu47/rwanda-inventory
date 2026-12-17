"use client";

import {
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import {
  logout,
  resolveCurrentAuthState,
} from "../lib/auth";
import { type Permission } from "../lib/permissions";
import { evaluatePermissionGuardDecision } from "../lib/security/access-control";

type PermissionGuardProps = {
  permission: Permission | Permission[];
  allowWhenSubscriptionExpired?: boolean;
  children: ReactNode;
};

type LockScreenType =
  | "pending_approval"
  | "rejected"
  | "suspended"
  | "subscription_expired"
  | null;

export default function PermissionGuard({
  permission,
  allowWhenSubscriptionExpired = false,
  children,
}: PermissionGuardProps) {
  const router = useRouter();

  const [allowed, setAllowed] =
    useState<boolean | null>(null);
  const [lockScreen, setLockScreen] =
    useState<LockScreenType>(null);
  const [errorMessage, setErrorMessage] =
    useState<string>("");
  const [retryCount, setRetryCount] =
    useState(0);

  useEffect(() => {
    let cancelled = false;

    async function verifyAccess() {
      try {
        const authState =
          await resolveCurrentAuthState();

        if (cancelled) {
          return;
        }

        const decision = evaluatePermissionGuardDecision(
          authState,
          permission,
          allowWhenSubscriptionExpired,
        );

        if (decision.action === "redirect") {
          router.replace(decision.to);
          return;
        }

        if (decision.action === "logout_and_redirect") {
          await logout();
          if (!cancelled) {
            router.replace(decision.to);
          }
          return;
        }

        if (decision.action === "lock") {
          setLockScreen(decision.lockScreen);
          setAllowed(false);
          return;
        }

        if (decision.action === "error") {
          setAllowed(false);
          setErrorMessage(decision.message);
          return;
        }

        setAllowed(decision.action === "allow");
      } catch {
        if (cancelled) {
          return;
        }

        // Fail closed: never grant privileged UI access solely from unsigned localStorage.
        setErrorMessage(
          "Unable to verify your account permissions right now. Please check your connection and try again.",
        );
      }
    }

    void verifyAccess();

    return () => {
      cancelled = true;
    };
  }, [allowWhenSubscriptionExpired, permission, retryCount, router]);

  function handleRetry() {
    setErrorMessage("");
    setLockScreen(null);
    setAllowed(null);
    setRetryCount((prev) => prev + 1);
  }

  async function handleLogout() {
    await logout();
    router.replace("/auth");
  }

  if (errorMessage) {
    return (
      <div className="mx-auto my-14 max-w-[600px] px-5 py-8 text-center font-sans">
        <h1 className="mb-2.5 text-2xl font-bold text-gray-900">
          Connection Error
        </h1>

        <p className="mb-5 text-sm text-gray-600">
          {errorMessage}
        </p>

        <div className="flex justify-center gap-3">
          <button
            type="button"
            onClick={handleRetry}
            className="cursor-pointer rounded-lg border-0 bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-gray-800"
          >
            Retry
          </button>

          <button
            type="button"
            onClick={() => router.push("/")}
            className="cursor-pointer rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-900 transition hover:bg-gray-50"
          >
            Back to Dashboard
          </button>
        </div>
      </div>
    );
  }

  /*
   * Dedicated Lock Screens for Pending, Rejected, and Suspended Businesses
   */
  if (lockScreen === "pending_approval") {
    return (
      <div className="mx-auto my-14 max-w-[600px] rounded-2xl border border-amber-100 bg-white px-6 py-8 text-center font-sans shadow-sm">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-amber-50 text-2xl text-amber-600">
          ⏳
        </div>

        <h1 className="mb-2 text-[22px] font-bold text-gray-900">
          Awaiting Administrator Approval
        </h1>

        <p className="mb-6 text-sm leading-relaxed text-gray-600">
          This operational feature is locked. Your business application has been submitted and is awaiting approval by a platform administrator. Once approved, all operational features will automatically become available.
        </p>

        <div className="flex justify-center gap-3">
          <button
            type="button"
            onClick={() => router.push("/")}
            className="cursor-pointer rounded-lg border-0 bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-gray-800"
          >
            Back to Dashboard
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            className="cursor-pointer rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 transition hover:bg-gray-50"
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  if (lockScreen === "rejected") {
    return (
      <div className="mx-auto my-14 max-w-[600px] rounded-2xl border border-red-100 bg-white px-6 py-8 text-center font-sans shadow-sm">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-red-50 text-2xl text-red-600">
          ✕
        </div>

        <h1 className="mb-2 text-[22px] font-bold text-gray-900">
          Registration Application Rejected
        </h1>

        <p className="mb-6 text-sm leading-relaxed text-gray-600">
          Your business registration was not approved by the platform administrator. Operational access is blocked. If you believe this was an error, please reach out to platform support.
        </p>

        <div className="flex justify-center gap-3">
          <button
            type="button"
            onClick={() => router.push("/")}
            className="cursor-pointer rounded-lg border-0 bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-gray-800"
          >
            Back to Dashboard
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            className="cursor-pointer rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 transition hover:bg-gray-50"
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  if (lockScreen === "suspended") {
    return (
      <div className="mx-auto my-14 max-w-[600px] rounded-2xl border border-rose-200 bg-white px-6 py-8 text-center font-sans shadow-sm">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-rose-50 text-2xl text-rose-600">
          ⛔
        </div>

        <h1 className="mb-2 text-[22px] font-bold text-gray-900">
          Account Suspended
        </h1>

        <p className="mb-6 text-sm leading-relaxed text-gray-600">
          This business account has been suspended by the platform administrator. All operational features are temporarily disabled. Please contact platform administration to resolve your account status.
        </p>

        <div className="flex justify-center gap-3">
          <button
            type="button"
            onClick={() => router.push("/")}
            className="cursor-pointer rounded-lg border-0 bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-gray-800"
          >
            Back to Dashboard
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            className="cursor-pointer rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 transition hover:bg-gray-50"
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  if (lockScreen === "subscription_expired") {
    return (
      <div className="mx-auto my-14 max-w-[600px] rounded-2xl border border-amber-200 bg-white px-6 py-8 text-center font-sans shadow-sm">
        <h1 className="mb-2 text-[22px] font-bold text-gray-900">
          Subscription Renewal Required
        </h1>

        <p className="mb-6 text-sm leading-relaxed text-gray-600">
          Your business subscription is inactive or has expired. Operational
          actions are locked until your subscription is renewed.
        </p>

        <div className="flex flex-wrap justify-center gap-3">
          <button
            type="button"
            onClick={() => router.push("/subscription")}
            className="cursor-pointer rounded-lg border-0 bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-gray-800"
          >
            View Subscription
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            className="cursor-pointer rounded-lg border border-gray-300 bg-white px-4 py-2.5 text-sm font-semibold text-gray-700 transition hover:bg-gray-50"
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  /*
   * While checking the live Supabase session
   */
  if (allowed === null) {
    return (
      <div className="p-10 text-center font-sans text-gray-700">
        Checking access...
      </div>
    );
  }

  /*
   * User does not have permission
   */
  if (!allowed) {
    return (
      <div className="mx-auto my-14 max-w-[600px] px-5 py-8 text-center font-sans">
        <h1 className="mb-2.5 text-2xl font-bold text-gray-900">
          Access Denied
        </h1>

        <p className="mb-5 text-sm text-gray-600">
          Your account does not have
          permission to access this
          feature.
        </p>

        <button
          type="button"
          onClick={() => router.push("/")}
          className="cursor-pointer rounded-lg border-0 bg-gray-900 px-4 py-2.5 text-sm font-semibold text-white transition hover:bg-gray-800"
        >
          Back to Dashboard
        </button>
      </div>
    );
  }

  /*
   * Permission approved
   */
  return <>{children}</>;
}
