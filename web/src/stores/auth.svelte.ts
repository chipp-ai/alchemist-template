/**
 * Auth store — current user session + login/signup/logout actions.
 *
 * Built on `defineStore` (the canonical store factory — see
 * web/src/lib/devpanel/store.svelte.ts). Every shared store in this
 * app follows the same pattern so the dev panel can introspect them
 * at runtime.
 *
 * Update convention: top-level property assignment only. Whole-object
 * replacements like `state.user = newUser` notify the dev panel
 * immediately. Avoid nested mutation (`state.user.name = "X"`) — see
 * the `docs/conventions/frontend.md` "Stores and the DevPanel" section for the rationale.
 */

import { api, ApiError } from "../lib/api";
import { defineStore } from "../lib/devpanel/store.svelte";
import { runContextSwitch } from "../lib/context-switch.svelte";
import { identifyChippInsightsUser } from "../lib/chipp-insights";

// ---------- Types ----------

export interface User {
  id: string;
  email: string;
  name: string;
  role: string;
  organizationId: string | null;
}

interface AuthState {
  user: User | null;
  isLoading: boolean;
  error: string | null;
  /**
   * Deployment-scoped HIPAA flag. Sourced from /auth/me, which reads
   * the customer pod's HIPAA_ENABLED env var. When true, the SPA arms
   * activity tracking + the 4-hour session-timeout warning.
   */
  hipaaEnabled: boolean;
  /**
   * True when sessions end after inactivity: HIPAA mode or Accounting mode
   * (the pod's ACCOUNTING_MODE env var; FTC Safeguards Rule 16 CFR 314,
   * IRS Pub 4557 / 5708). The SPA arms the idle tracker on this. An older
   * server that does not send it falls back to hipaaEnabled.
   */
  idleSignOut: boolean;
  /** Session TTL in ms: 4 h on HIPAA pods, 8 h on Accounting pods, 30 d otherwise. */
  sessionDurationMs: number;
}

// ---------- State ----------

const state = defineStore<AuthState>("auth", {
  user: null,
  isLoading: true,
  error: null,
  hipaaEnabled: false,
  idleSignOut: false,
  sessionDurationMs: 30 * 24 * 60 * 60 * 1000,
});

// ---------- Actions ----------

async function checkAuth(): Promise<void> {
  state.isLoading = true;
  state.error = null;
  try {
    // GET /auth/session answers 200 `{ user: null }` for an anonymous
    // visitor, so a public page logs no console error. (GET /auth/me
    // answers 401 there, and the browser prints every 4xx fetch.)
    // silent401 stays for a stale cookie the server still rejects: without
    // it the api client redirects to /login, which fights App.svelte's own
    // routing and bounces a freshly-signed-up user from /signup.
    const data = await api.get<{
      user: User | null;
      hipaaEnabled?: boolean;
      idleSignOut?: boolean;
      sessionDurationMs?: number;
    }>("/auth/session", { silent401: true });
    state.user = data.user;
    state.hipaaEnabled = data.hipaaEnabled ?? false;
    state.idleSignOut = data.idleSignOut ?? state.hipaaEnabled;
    state.sessionDurationMs = data.sessionDurationMs ?? 30 * 24 * 60 * 60 * 1000;
    if (data.user) identifyChippInsightsUser(data.user.email);
  } catch (err) {
    // 401 is still possible (a rejected cookie) and means "signed out".
    if (err instanceof ApiError && err.status === 401) {
      state.user = null;
    } else {
      console.error("Auth check failed:", err);
      state.user = null;
    }
  } finally {
    state.isLoading = false;
  }
}

async function sendOtp(email: string, name?: string): Promise<void> {
  state.error = null;
  try {
    await api.post("/auth/send-otp", {
      email: email.toLowerCase().trim(),
      ...(name ? { name: name.trim() } : {}),
    });
  } catch (err) {
    const message = err instanceof ApiError
      ? err.message
      : "Failed to send code. Please try again.";
    state.error = message;
    throw err;
  }
}

async function verifyOtp(
  email: string,
  otpCode: string,
  name?: string,
): Promise<void> {
  state.error = null;
  try {
    const data = await api.post<{
      user: User;
      hipaaEnabled?: boolean;
      idleSignOut?: boolean;
      sessionDurationMs?: number;
    }>("/auth/verify-otp", {
      email: email.toLowerCase().trim(),
      otpCode,
      ...(name ? { name: name.trim() } : {}),
    });
    // The stored user must carry role: every can(role, ...) check on the
    // page reads authStore.user.role, and a user without it sees every
    // gated control as forbidden until a refresh (2026-12-04: a project
    // owner was told to ask a teammate to connect HubSpot). verify-otp
    // returns the same body as GET /auth/session. If a response still
    // lacks role (an older server), re-read the session instead of
    // keeping a half user.
    if (!data.user?.role) {
      await checkAuth();
      return;
    }
    state.user = data.user;
    if (data.hipaaEnabled !== undefined) state.hipaaEnabled = data.hipaaEnabled;
    if (data.idleSignOut !== undefined) state.idleSignOut = data.idleSignOut;
    if (data.sessionDurationMs !== undefined) state.sessionDurationMs = data.sessionDurationMs;
    identifyChippInsightsUser(data.user.email);
  } catch (err) {
    const message = err instanceof ApiError
      ? err.message
      : "Verification failed. Please try again.";
    state.error = message;
    throw err;
  }
}

/**
 * Sign out and land somewhere sensible.
 *
 * `redirectTo` exists for the end-user portal lane: a portal user who
 * signs out must see "ask for a new link" (`#/portal`), not the
 * workspace's admin sign-in form, which they have no business
 * completing. Admin surfaces keep the default.
 */
async function logout(redirectTo = "#/login"): Promise<void> {
  try {
    await api.post("/auth/logout");
  } catch {
    // Swallow errors — we clear state regardless.
  }
  state.user = null;
  // Signing out is a context switch: clear every tenant-scoped store and
  // the query cache so the next sign-in (same SPA lifetime, maybe another
  // user or organization) never sees this session's data.
  runContextSwitch();
  window.location.hash = redirectTo;
}

// ---------- Export ----------

/**
 * Read-only(-ish) interface for components and other stores. The
 * underlying `state` object is also reactive, but consumers should
 * go through this getter-shape API for stability.
 */
export const authStore = {
  get user() {
    return state.user;
  },
  get isLoading() {
    return state.isLoading;
  },
  get error() {
    return state.error;
  },
  get isAuthenticated() {
    return state.user !== null;
  },
  get hipaaEnabled() {
    return state.hipaaEnabled;
  },
  get idleSignOut() {
    return state.idleSignOut;
  },
  get sessionDurationMs() {
    return state.sessionDurationMs;
  },
  checkAuth,
  sendOtp,
  verifyOtp,
  logout,
};
