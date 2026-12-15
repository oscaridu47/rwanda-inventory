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
import {
  hasPermission,
  roleHasAnyPermission,
  type Permission,
} from "../lib/permissions";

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

        if (
          authState.status === "pending_approval" ||
          authState.business?.status === "pending"
        ) {
          setLockScreen("pending_approval");
          setAllowed(false);
          return;
        }

        if (
          authState.status === "rejected" ||
          authState.business?.status === "rejected"
        ) {
          setLockScreen("rejected");
          setAllowed(false);
          return;
        }

        if (
          authState.status === "suspended" ||
          authState.business?.status === "suspended"
        ) {
          setLockScreen("suspended");
          setAllowed(false);
          return;
        }

        if (
          authState.status === "subscription_expired" &&
          !allowWhenSubscriptionExpired
        ) {
          setLockScreen("subscription_expired");
          setAllowed(false);
          return;
        }

        const verifiedUser = authState.user;

        if (!verifiedUser) {
          setErrorMessage(
            authState.message ??
              "Unable to verify your account permissions right now. Please check your connection and try again.",
          );
          return;
        }

        if (!verifiedUser.active) {
          await logout();
          if (!cancelled) {
            router.replace("/auth");
          }
          return;
        }

        const permitted = Array.isArray(
          permission,
        )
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

        setAllowed(permitted);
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
      <div
        style={{
          maxWidth: "600px",
          margin: "60px auto",
          padding: "30px 20px",
          textAlign: "center",
          fontFamily:
            "Arial, sans-serif",
        }}
      >
        <h1
          style={{
            marginBottom: "10px",
          }}
        >
          Connection Error
        </h1>

        <p
          style={{
            color: "#666",
            marginBottom: "20px",
          }}
        >
          {errorMessage}
        </p>

        <div
          style={{
            display: "flex",
            justifyContent: "center",
            gap: "12px",
          }}
        >
          <button
            type="button"
            onClick={handleRetry}
            style={{
              border: "none",
              borderRadius: "8px",
              padding: "10px 16px",
              background: "#111827",
              color: "white",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            Retry
          </button>

          <button
            type="button"
            onClick={() =>
              router.push("/")
            }
            style={{
              border: "1px solid #d1d5db",
              borderRadius: "8px",
              padding: "10px 16px",
              background: "white",
              color: "#111827",
              cursor: "pointer",
              fontWeight: 600,
            }}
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
      <div
        style={{
          maxWidth: "600px",
          margin: "60px auto",
          padding: "32px 24px",
          textAlign: "center",
          fontFamily: "Arial, sans-serif",
          backgroundColor: "#fff",
          borderRadius: "16px",
          border: "1px solid #fef3c7",
          boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.05)",
        }}
      >
        <div
          style={{
            width: "56px",
            height: "56px",
            margin: "0 auto 16px",
            borderRadius: "50%",
            backgroundColor: "#fffbeb",
            color: "#d97706",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: "24px",
          }}
        >
          ⏳
        </div>

        <h1
          style={{
            fontSize: "22px",
            fontWeight: 700,
            color: "#111827",
            marginBottom: "8px",
          }}
        >
          Awaiting Administrator Approval
        </h1>

        <p
          style={{
            color: "#4b5563",
            fontSize: "14px",
            lineHeight: "1.6",
            marginBottom: "24px",
          }}
        >
          This operational feature is locked. Your business application has been submitted and is awaiting approval by a platform administrator. Once approved, all operational features will automatically become available.
        </p>

        <div
          style={{
            display: "flex",
            justifyContent: "center",
            gap: "12px",
          }}
        >
          <button
            type="button"
            onClick={() => router.push("/")}
            style={{
              border: "none",
              borderRadius: "8px",
              padding: "10px 18px",
              background: "#111827",
              color: "white",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: "14px",
            }}
          >
            Back to Dashboard
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            style={{
              border: "1px solid #d1d5db",
              borderRadius: "8px",
              padding: "10px 18px",
              background: "white",
              color: "#374151",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: "14px",
            }}
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  if (lockScreen === "rejected") {
    return (
      <div
        style={{
          maxWidth: "600px",
          margin: "60px auto",
          padding: "32px 24px",
          textAlign: "center",
          fontFamily: "Arial, sans-serif",
          backgroundColor: "#fff",
          borderRadius: "16px",
          border: "1px solid #fee2e2",
          boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.05)",
        }}
      >
        <div
          style={{
            width: "56px",
            height: "56px",
            margin: "0 auto 16px",
            borderRadius: "50%",
            backgroundColor: "#fef2f2",
            color: "#dc2626",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: "24px",
          }}
        >
          ✕
        </div>

        <h1
          style={{
            fontSize: "22px",
            fontWeight: 700,
            color: "#111827",
            marginBottom: "8px",
          }}
        >
          Registration Application Rejected
        </h1>

        <p
          style={{
            color: "#4b5563",
            fontSize: "14px",
            lineHeight: "1.6",
            marginBottom: "24px",
          }}
        >
          Your business registration was not approved by the platform administrator. Operational access is blocked. If you believe this was an error, please reach out to platform support.
        </p>

        <div
          style={{
            display: "flex",
            justifyContent: "center",
            gap: "12px",
          }}
        >
          <button
            type="button"
            onClick={() => router.push("/")}
            style={{
              border: "none",
              borderRadius: "8px",
              padding: "10px 18px",
              background: "#111827",
              color: "white",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: "14px",
            }}
          >
            Back to Dashboard
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            style={{
              border: "1px solid #d1d5db",
              borderRadius: "8px",
              padding: "10px 18px",
              background: "white",
              color: "#374151",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: "14px",
            }}
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  if (lockScreen === "suspended") {
    return (
      <div
        style={{
          maxWidth: "600px",
          margin: "60px auto",
          padding: "32px 24px",
          textAlign: "center",
          fontFamily: "Arial, sans-serif",
          backgroundColor: "#fff",
          borderRadius: "16px",
          border: "1px solid #fecdd3",
          boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.05)",
        }}
      >
        <div
          style={{
            width: "56px",
            height: "56px",
            margin: "0 auto 16px",
            borderRadius: "50%",
            backgroundColor: "#fff1f2",
            color: "#e11d48",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontSize: "24px",
          }}
        >
          ⛔
        </div>

        <h1
          style={{
            fontSize: "22px",
            fontWeight: 700,
            color: "#111827",
            marginBottom: "8px",
          }}
        >
          Account Suspended
        </h1>

        <p
          style={{
            color: "#4b5563",
            fontSize: "14px",
            lineHeight: "1.6",
            marginBottom: "24px",
          }}
        >
          This business account has been suspended by the platform administrator. All operational features are temporarily disabled. Please contact platform administration to resolve your account status.
        </p>

        <div
          style={{
            display: "flex",
            justifyContent: "center",
            gap: "12px",
          }}
        >
          <button
            type="button"
            onClick={() => router.push("/")}
            style={{
              border: "none",
              borderRadius: "8px",
              padding: "10px 18px",
              background: "#111827",
              color: "white",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: "14px",
            }}
          >
            Back to Dashboard
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            style={{
              border: "1px solid #d1d5db",
              borderRadius: "8px",
              padding: "10px 18px",
              background: "white",
              color: "#374151",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: "14px",
            }}
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  if (lockScreen === "subscription_expired") {
    return (
      <div
        style={{
          maxWidth: "600px",
          margin: "60px auto",
          padding: "32px 24px",
          textAlign: "center",
          fontFamily: "Arial, sans-serif",
          backgroundColor: "#fff",
          borderRadius: "16px",
          border: "1px solid #fde68a",
          boxShadow: "0 4px 6px -1px rgba(0, 0, 0, 0.05)",
        }}
      >
        <h1
          style={{
            fontSize: "22px",
            fontWeight: 700,
            color: "#111827",
            marginBottom: "8px",
          }}
        >
          Subscription Renewal Required
        </h1>

        <p
          style={{
            color: "#4b5563",
            fontSize: "14px",
            lineHeight: "1.6",
            marginBottom: "24px",
          }}
        >
          Your business subscription is inactive or has expired. Operational
          actions are locked until your subscription is renewed.
        </p>

        <div
          style={{
            display: "flex",
            justifyContent: "center",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <button
            type="button"
            onClick={() => router.push("/subscription")}
            style={{
              border: "none",
              borderRadius: "8px",
              padding: "10px 18px",
              background: "#111827",
              color: "white",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: "14px",
            }}
          >
            View Subscription
          </button>

          <button
            type="button"
            onClick={() => void handleLogout()}
            style={{
              border: "1px solid #d1d5db",
              borderRadius: "8px",
              padding: "10px 18px",
              background: "white",
              color: "#374151",
              cursor: "pointer",
              fontWeight: 600,
              fontSize: "14px",
            }}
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
      <div
        style={{
          padding: "40px",
          textAlign: "center",
          fontFamily:
            "Arial, sans-serif",
        }}
      >
        Checking access...
      </div>
    );
  }

  /*
   * User does not have permission
   */
  if (!allowed) {
    return (
      <div
        style={{
          maxWidth: "600px",
          margin: "60px auto",
          padding: "30px 20px",
          textAlign: "center",
          fontFamily:
            "Arial, sans-serif",
        }}
      >
        <h1
          style={{
            marginBottom: "10px",
          }}
        >
          Access Denied
        </h1>

        <p
          style={{
            color: "#666",
            marginBottom: "20px",
          }}
        >
          Your account does not have
          permission to access this
          feature.
        </p>

        <button
          type="button"
          onClick={() =>
            router.push("/")
          }
          style={{
            border: "none",
            borderRadius: "8px",
            padding: "10px 16px",
            background: "#111827",
            color: "white",
            cursor: "pointer",
            fontWeight: 600,
          }}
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
