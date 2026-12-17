"use client";

import {
  FormEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import { logout } from "../../lib/auth";
import { supabase } from "../../lib/supabase";
import {
  MIN_PASSWORD_LENGTH,
  validateNewPassword,
} from "../../lib/security/validation";

export default function ResetPasswordPage() {
  const router = useRouter();

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] =
    useState("");

  const [checkingSession, setCheckingSession] =
    useState(true);

  const [saving, setSaving] = useState(false);

  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  const [hasRecoverySession, setHasRecoverySession] =
    useState(false);

  const redirectTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    let recoveryConfirmed = false;
    let fallbackTimerId: number | null = null;

    function clearFallbackTimer() {
      if (fallbackTimerId !== null) {
        window.clearTimeout(fallbackTimerId);
        fallbackTimerId = null;
      }
    }

    function markRecoveryValid() {
      recoveryConfirmed = true;
      clearFallbackTimer();
      if (!cancelled) {
        setHasRecoverySession(true);
        setError("");
        setCheckingSession(false);
      }
    }

    function markRecoveryInvalid(message: string) {
      clearFallbackTimer();
      if (!cancelled) {
        setHasRecoverySession(false);
        setError(message);
        setCheckingSession(false);
      }
    }

    const searchParams =
      typeof window !== "undefined"
        ? new URLSearchParams(window.location.search)
        : null;

    // If Supabase redirected directly here with a PKCE code or token_hash, route
    // through the server callback so the session and HttpOnly recovery cookie are
    // verified cleanly without losing parameters.
    const rawCode = searchParams?.get("code")?.trim();
    const rawTokenHash = searchParams?.get("token_hash")?.trim();
    if (rawCode || rawTokenHash) {
      const confirmUrl = new URL("/auth/confirm", window.location.origin);
      confirmUrl.searchParams.set("type", "recovery");
      confirmUrl.searchParams.set("next", "/auth/reset-password");
      if (rawCode) {
        confirmUrl.searchParams.set("code", rawCode);
      }
      if (rawTokenHash) {
        confirmUrl.searchParams.set("token_hash", rawTokenHash);
      }
      window.location.replace(confirmUrl.toString());
      return;
    }

    if (searchParams?.get("error") === "invalid_or_expired") {
      markRecoveryInvalid(
        "This password reset link is invalid or has expired. If you opened the email on a different browser or device, please request a new reset email.",
      );
      return;
    }

    async function verifyServerRecoveryMarker(): Promise<boolean> {
      try {
        const res = await fetch("/api/auth/recovery-session", {
          method: "GET",
          credentials: "same-origin",
          cache: "no-store",
        });
        if (!res.ok) {
          return false;
        }
        const payload = (await res.json().catch(() => null)) as {
          valid?: unknown;
        } | null;
        return payload?.valid === true;
      } catch {
        return false;
      }
    }

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(
      (event, session) => {
        if (cancelled) {
          return;
        }

        if (event === "PASSWORD_RECOVERY" && session) {
          markRecoveryValid();
        }
      },
    );

    async function checkRecoverySession() {
      try {
        // An ordinary pre-existing signed-in session must NOT bypass recovery
        // validation. Require either a server-verified recovery cookie set by
        // /auth/confirm or a live PASSWORD_RECOVERY event from Supabase Auth.
        const serverMarkerValid = await verifyServerRecoveryMarker();
        if (cancelled || recoveryConfirmed) {
          return;
        }

        if (serverMarkerValid) {
          const {
            data: { user },
            error: userError,
          } = await supabase.auth.getUser();
          if (!cancelled && !userError && user) {
            markRecoveryValid();
            return;
          }
        }

        // Allow time for an in-flight PASSWORD_RECOVERY hash/event on slower mobile networks.
        fallbackTimerId = window.setTimeout(async () => {
          if (cancelled || recoveryConfirmed) {
            return;
          }
          const delayedMarkerValid = await verifyServerRecoveryMarker();
          if (cancelled || recoveryConfirmed) {
            return;
          }
          if (delayedMarkerValid) {
            markRecoveryValid();
          } else {
            markRecoveryInvalid(
              "A valid password reset link is required to change your password here. Please request a new reset email from the Sign In page.",
            );
          }
        }, 2500);
      } catch {
        if (!cancelled && !recoveryConfirmed) {
          markRecoveryInvalid(
            "Unable to verify your password reset session. Please request a new reset email.",
          );
        }
      }
    }

    void checkRecoverySession();

    return () => {
      cancelled = true;
      clearFallbackTimer();
      subscription.unsubscribe();
      if (redirectTimerRef.current !== null) {
        window.clearTimeout(redirectTimerRef.current);
        redirectTimerRef.current = null;
      }
    };
  }, []);

  async function handleSubmit(
    event: FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault();

    setError("");
    setSuccess("");

    if (!hasRecoverySession) {
      setError(
        "Your password reset session is not valid. Please request a new reset email.",
      );
      return;
    }

    if (!password) {
      setError("Please enter a new password.");
      return;
    }

    const passwordCheck = validateNewPassword(password);
    if (!passwordCheck.valid) {
      setError(passwordCheck.error);
      return;
    }

    if (!confirmPassword) {
      setError(
        "Please confirm your new password.",
      );
      return;
    }

    if (password !== confirmPassword) {
      setError("The passwords do not match.");
      return;
    }

    setSaving(true);

    try {
      const { error: updateError } =
        await supabase.auth.updateUser({
          password,
        });

      if (updateError) {
        throw new Error(
          updateError.message ||
            "Unable to update your password.",
        );
      }

      // Immediately invalidate the recovery cookie and terminate the recovery session
      // cleanly (wiping any localStorage auth caches) so navigating away cannot leave
      // an active recovery session signed in.
      await fetch("/api/auth/recovery-session", {
        method: "DELETE",
        credentials: "same-origin",
        cache: "no-store",
      }).catch(() => undefined);

      await logout();

      setHasRecoverySession(false);
      setSuccess(
        "Your password has been changed successfully. Please sign in with your new password.",
      );

      setPassword("");
      setConfirmPassword("");

      redirectTimerRef.current = window.setTimeout(() => {
        router.replace("/auth");
      }, 1800);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Unable to update your password.",
      );
    } finally {
      setSaving(false);
    }
  }

  if (checkingSession) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <div className="w-full max-w-md rounded-2xl bg-white p-8 text-center shadow-sm">
          <div className="mx-auto mb-4 h-10 w-10 animate-spin rounded-full border-4 border-slate-200 border-t-slate-900" />

          <h1 className="text-xl font-bold text-slate-900">
            RwandaInventory
          </h1>

          <p className="mt-2 text-sm text-slate-600">
            Verifying your password reset link...
          </p>
        </div>
      </main>
    );
  }

  if (!hasRecoverySession && !success) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
        <div className="w-full max-w-md rounded-2xl bg-white p-8 shadow-sm">
          <div className="mb-6 text-center">
            <h1 className="text-3xl font-bold text-slate-900">
              RwandaInventory
            </h1>

            <p className="mt-2 text-sm text-slate-500">
              Password reset
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="mb-5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm leading-6 text-red-700"
            >
              {error}
            </div>
          )}

          <button
            type="button"
            onClick={() => router.replace("/auth")}
            className="w-full rounded-xl bg-slate-900 px-5 py-3 font-semibold text-white transition hover:bg-slate-700"
          >
            Return to Sign In
          </button>
        </div>
      </main>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
      <div className="w-full max-w-md">
        <section className="rounded-2xl bg-white p-8 shadow-sm">
          <div className="mb-8 text-center">
            <h1 className="text-3xl font-bold text-slate-900">
              RwandaInventory
            </h1>

            <p className="mt-2 text-sm text-slate-500">
              Create a new password for your account
            </p>
          </div>

          {error && (
            <div
              role="alert"
              className="mb-5 rounded-xl border border-red-200 bg-red-50 p-4 text-sm leading-6 text-red-700"
            >
              {error}
            </div>
          )}

          {success && (
            <div
              role="status"
              className="mb-5 rounded-xl border border-green-200 bg-green-50 p-4 text-sm leading-6 text-green-700"
            >
              {success}
            </div>
          )}

          {!success && (
            <form
              onSubmit={handleSubmit}
              className="space-y-5"
            >
              <div>
                <label
                  htmlFor="new-password"
                  className="mb-2 block text-sm font-medium text-slate-700"
                >
                  New Password
                </label>

                <input
                  id="new-password"
                  type="password"
                  value={password}
                  onChange={(event) =>
                    setPassword(event.target.value)
                  }
                  autoComplete="new-password"
                  disabled={saving}
                  placeholder="Minimum 10 characters (upper, lower, number)"
                  minLength={MIN_PASSWORD_LENGTH}
                  required
                  className="w-full rounded-xl border border-slate-300 px-4 py-3 text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-slate-500 focus:ring-2 focus:ring-slate-200 disabled:bg-slate-100"
                />
              </div>

              <div>
                <label
                  htmlFor="confirm-password"
                  className="mb-2 block text-sm font-medium text-slate-700"
                >
                  Confirm New Password
                </label>

                <input
                  id="confirm-password"
                  type="password"
                  value={confirmPassword}
                  onChange={(event) =>
                    setConfirmPassword(
                      event.target.value,
                    )
                  }
                  autoComplete="new-password"
                  disabled={saving}
                  placeholder="Enter the password again"
                  minLength={MIN_PASSWORD_LENGTH}
                  required
                  className="w-full rounded-xl border border-slate-300 px-4 py-3 text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-slate-500 focus:ring-2 focus:ring-slate-200 disabled:bg-slate-100"
                />
              </div>

              <button
                type="submit"
                disabled={saving}
                className="w-full rounded-xl bg-slate-900 px-5 py-3 font-semibold text-white transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {saving
                  ? "Updating password..."
                  : "Update Password"}
              </button>
            </form>
          )}

          {success && (
            <div className="text-center">
              <p className="text-sm text-slate-500">
                You will be returned to the sign-in page
                shortly.
              </p>
            </div>
          )}
        </section>

        <p className="mt-6 text-center text-xs text-slate-400">
          Secure authentication powered by Supabase
        </p>
      </div>
    </main>
  );
}
