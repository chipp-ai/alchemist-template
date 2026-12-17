<script lang="ts">
  import { onMount } from "svelte";
  import { push, querystring, replace } from "svelte-spa-router";
  import { authStore } from "../stores/auth.svelte";
  import { api } from "../lib/api";
  import { startOAuth, takeReturnTo } from "../lib/return-to";

  interface OAuthProviderConfig {
    id: string;
    label: string;
    color: string;
  }

  let email = $state("");
  let otpCode = $state("");
  let step = $state<1 | 2>(1);
  let isSubmitting = $state(false);
  let errorMessage = $state<string | null>(null);
  let providers = $state<OAuthProviderConfig[]>([]);
  // False in Accounting mode (src/lib/sign-in-policy.ts): staff sign in
  // with Google or Microsoft only, so the email-code form is hidden. The
  // server refuses the code routes too; this only stops the page offering
  // them. Starts true so a slow /auth/config never hides the form on a
  // normal app.
  let otpEnabled = $state(true);
  let resendMessage = $state<string | null>(null);
  // The provider sign-in opened in a new tab (the app is framed by another site).
  let openedTab = $state(false);
  // A Chipp sign-in handoff that failed lands here with ?handoff=failed
  // (POST /api/auth/platform-handoff).
  const handoffFailed = $derived(
    new URLSearchParams($querystring).get("handoff") === "failed",
  );

  // Fetch the auth config (OAuth providers list) once on mount.
  // Use onMount, NOT $effect — see docs/conventions/frontend.md → "Stores: $effect on
  // mount is a trap; use onMount". The .then() callback writes to
  // `providers` ($state), and inside an $effect that write would
  // attribute itself as a dep, looping the fetch.
  onMount(() => {
    // Already signed in: go on to the page that sent us here, or the app
    // home. App.svelte mounts this page only after the session check, so
    // this is a real answer. It happens when a page reloads on #/login
    // after a session came back: the Chipp Builder preview signs the
    // builder in at the edge on every page load (docs/conventions/
    // dev-affordances.md), and a builder must never see this page there.
    //
    // The server must agree. The API client sends a 401 here without
    // clearing the store, so the store alone could bounce a dead session
    // between this page and the app forever. And at most once per 10s per
    // tab: an endpoint that answers 401 for another reason must not loop.
    if (authStore.isAuthenticated && takeSignedInBounce()) {
      void fetch("/api/auth/session", { credentials: "same-origin" })
        .then((res) => (res.ok ? res.json() : null))
        .then((body: { user?: unknown } | null) => {
          if (body?.user) replace(takeReturnTo() ?? "/");
        })
        .catch(() => {
          // Offline or a restarting server: stay on the sign-in page.
        });
    }

    api.get<{
      otpEnabled: boolean;
      providers: OAuthProviderConfig[];
      googleEnabled?: boolean; // legacy field, ignored
    }>("/auth/config").then((data) => {
      providers = data.providers ?? [];
      otpEnabled = data.otpEnabled !== false;
    }).catch(() => {});

    // ?autodev=1 → fire dev-login automatically. Older Chipp preview
    // links carry it; the Builder preview now signs in at the edge before
    // the page loads, so this rarely runs. Gated on import.meta.env.DEV
    // so a prod-built SPA ignores the param.
    if (import.meta.env.DEV && new URLSearchParams(location.search).get("autodev") === "1") {
      void handleDevLogin();
    }
  });

  const BOUNCE_KEY = "app:login-signed-in-bounce";
  const BOUNCE_GAP_MS = 10_000;

  /** True at most once per BOUNCE_GAP_MS in this tab. Storage blocked: true. */
  function takeSignedInBounce(): boolean {
    try {
      const last = Number(sessionStorage.getItem(BOUNCE_KEY) ?? 0);
      if (Date.now() - last < BOUNCE_GAP_MS) return false;
      sessionStorage.setItem(BOUNCE_KEY, String(Date.now()));
    } catch {
      // A sandboxed frame can throw on storage; the server check still guards.
    }
    return true;
  }

  async function handleSendOtp(e: Event) {
    e.preventDefault();
    if (!email.trim()) return;

    isSubmitting = true;
    errorMessage = null;

    try {
      await authStore.sendOtp(email);
      step = 2;
    } catch (err) {
      errorMessage =
        err instanceof Error ? err.message : "Failed to send code. Please try again.";
    } finally {
      isSubmitting = false;
    }
  }

  async function handleVerifyOtp(e: Event) {
    e.preventDefault();
    if (!otpCode.trim()) return;

    isSubmitting = true;
    errorMessage = null;

    try {
      await authStore.verifyOtp(email, otpCode);
      push(takeReturnTo() ?? "/");
    } catch (err) {
      errorMessage =
        err instanceof Error ? err.message : "Verification failed. Please try again.";
    } finally {
      isSubmitting = false;
    }
  }

  async function handleResend() {
    errorMessage = null;
    resendMessage = null;
    try {
      await authStore.sendOtp(email);
      resendMessage = "Sent again. The code is the same in every email, so any of them works. Check your junk folder too.";
    } catch (err) {
      errorMessage =
        err instanceof Error ? err.message : "Failed to resend code. Please try again.";
    }
  }

  function goBack() {
    step = 1;
    otpCode = "";
    errorMessage = null;
    resendMessage = null;
  }

  // Dev-only escape hatch: bypass OTP via /api/dev/login. The server
  // self-protects (`/api/dev/*` 404s in production), but we ALSO gate
  // this UI on import.meta.env.DEV so a production-built SPA never
  // ships a misleading button. Local browser testing without an SMTP
  // / inbox harness would otherwise be a wall — this is the well-lit
  // workaround.
  const isDev = import.meta.env.DEV;
  const DEV_DEFAULT_EMAIL = "dev@example.com";

  async function handleDevLogin() {
    isSubmitting = true;
    errorMessage = null;
    const targetEmail = email.trim() || DEV_DEFAULT_EMAIL;
    try {
      const res = await fetch("/api/dev/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ email: targetEmail }),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Dev login failed (${res.status}): ${body || "no body"}`);
      }
      // Refresh the store from /auth/me so the rest of the SPA sees
      // the freshly-issued session without a hard reload.
      await authStore.checkAuth();
      push(takeReturnTo() ?? "/");
    } catch (err) {
      errorMessage = err instanceof Error ? err.message : "Dev login failed";
    } finally {
      isSubmitting = false;
    }
  }
</script>

<div class="auth-page" data-testid="login-page">
  <div class="auth-card card reveal">
    <h1 class="auth-title">Welcome back</h1>
    <p class="auth-subtitle">Sign in to your account</p>

    {#if handoffFailed && !errorMessage}
      <div class="alert alert-warning" data-testid="login-alert-handoff-failed">
        {#if otpEnabled}
          That sign-in link expired or was already used. Sign in with your email.
        {:else}
          This app needs a Google or Microsoft account. Sign in with one below.
        {/if}
      </div>
    {/if}

    {#if !otpEnabled && providers.length === 0}
      <div class="alert alert-warning" data-testid="login-alert-no-sso">
        This app allows only Google or Microsoft sign-in, and neither is set up
        yet. Ask the app's owner to connect one.
      </div>
    {:else if !otpEnabled}
      <p class="auth-subtitle" data-testid="login-sso-only">
        Use your firm's Google or Microsoft account.
      </p>
    {/if}

    {#if errorMessage}
      <div class="alert alert-error" data-testid="login-alert-error">
        {errorMessage}
      </div>
    {/if}

    {#if !otpEnabled}
      <!-- Accounting mode: no email-code form, only the buttons below. -->
    {:else if step === 1}
      <form onsubmit={handleSendOtp} class="auth-form">
        <div class="form-field">
          <label class="label" for="login-email">Email</label>
          <input
            id="login-email"
            class="input"
            type="email"
            bind:value={email}
            placeholder="you@example.com"
            required
            autocomplete="email"
            data-testid="login-input-email"
          />
        </div>

        <button
          class="btn btn-primary auth-submit"
          type="submit"
          disabled={isSubmitting}
          data-testid="login-btn-submit"
        >
          {isSubmitting ? "Sending code..." : "Continue"}
        </button>
      </form>
    {:else}
      <p class="otp-sent-message" data-testid="login-otp-sent">
        We sent a code to <strong>{email}</strong>
      </p>

      {#if resendMessage}
        <div class="alert alert-success" data-testid="login-alert-resend">
          {resendMessage}
        </div>
      {/if}

      <form onsubmit={handleVerifyOtp} class="auth-form">
        <div class="form-field">
          <label class="label" for="login-otp">Verification code</label>
          <input
            id="login-otp"
            class="input otp-input"
            type="text"
            bind:value={otpCode}
            oninput={() => (otpCode = otpCode.replace(/\D/g, "").slice(0, 6))}
            placeholder="000000"
            required
            pattern="[0-9]*"
            inputmode="numeric"
            autocomplete="one-time-code"
            data-testid="login-input-otp"
          />
        </div>

        <button
          class="btn btn-primary auth-submit"
          type="submit"
          disabled={isSubmitting}
          data-testid="login-btn-verify"
        >
          {isSubmitting ? "Verifying..." : "Verify"}
        </button>
      </form>

      <div class="otp-actions">
        <button
          class="link-btn"
          type="button"
          onclick={handleResend}
          data-testid="login-btn-resend"
        >
          Resend code
        </button>
        <button
          class="link-btn"
          type="button"
          onclick={goBack}
          data-testid="login-btn-back"
        >
          Back
        </button>
      </div>
    {/if}

    {#if providers.length > 0 && step === 1}
      {#if otpEnabled}
        <div class="auth-divider">
          <span>or</span>
        </div>
      {/if}

      <div class="oauth-buttons">
        {#each providers as p (p.id)}
          <button
            class="btn btn-secondary oauth-btn"
            style="--provider-color: {p.color}"
            onclick={() => (openedTab = startOAuth(p.id))}
            data-testid="login-btn-{p.id}"
          >
            {p.label}
          </button>
        {/each}
      </div>
      {#if openedTab}
        <p class="auth-footer" role="status" data-testid="login-oauth-new-tab">
          Sign-in opened in a new tab. Continue there.
        </p>
      {/if}
    {/if}

    <!-- Accounting mode has no email signup: a new person signs in with
         Google or Microsoft above, which creates the account. -->
    {#if otpEnabled}
      <p class="auth-footer">
        Don't have an account? <a href="#/signup" data-testid="login-link-signup">Sign up</a>
      </p>
    {/if}

    {#if isDev && step === 1}
      <div class="dev-login-section" data-testid="login-dev-section">
        <div class="dev-login-divider">
          <span>dev only · skips OTP email</span>
        </div>
        <button
          type="button"
          class="btn btn-secondary dev-login-btn"
          onclick={handleDevLogin}
          disabled={isSubmitting}
          data-testid="login-btn-dev"
        >
          Dev login as {email.trim() || DEV_DEFAULT_EMAIL}
        </button>
        <p class="dev-login-help">
          Local-only escape hatch: there's no SMTP harness in dev, so the
          OTP code never reaches an inbox. This calls
          <code>POST /api/dev/login</code> directly. The endpoint 404s
          unless the dev routes are on (never in a published app), and
          this button is stripped from production SPA builds.
        </p>
      </div>
    {/if}
  </div>
</div>

<style>
  .auth-page {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 100dvh;
    padding: var(--space-lg);
    background: var(--color-surface);
  }

  .auth-card {
    width: 100%;
    max-width: 400px;
    padding: var(--space-xl);
  }

  .auth-title {
    font-size: var(--text-2xl);
    font-weight: 600;
    margin-bottom: var(--space-xs);
  }

  .auth-subtitle {
    font-size: var(--text-sm);
    color: var(--color-muted);
    margin-bottom: var(--space-lg);
  }

  .auth-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-md);
  }

  .form-field {
    display: flex;
    flex-direction: column;
  }

  .auth-submit {
    width: 100%;
    margin-top: var(--space-sm);
  }

  .otp-sent-message {
    font-size: var(--text-sm);
    color: var(--color-muted);
    margin-bottom: var(--space-md);
  }

  .otp-input {
    text-align: center;
    font-size: var(--text-2xl);
    font-family: var(--font-mono);
    letter-spacing: 0.5em;
    padding: var(--space-md);
  }

  /* ── Dev login affordance ───────────────────────────────────────── */
  /* Visually distinct from the primary auth flow so it's obvious this */
  /* is a dev convenience, not the production sign-in path.            */
  .dev-login-section {
    margin-top: var(--space-lg);
    padding-top: var(--space-md);
    border-top: 1px dashed var(--color-muted);
  }
  .dev-login-divider {
    text-align: center;
    font-size: var(--text-xs);
    color: var(--color-muted);
    text-transform: uppercase;
    letter-spacing: 0.1em;
    margin-bottom: var(--space-sm);
  }
  .dev-login-btn {
    width: 100%;
  }
  .dev-login-help {
    margin-top: var(--space-xs);
    font-size: var(--text-xs);
    color: var(--color-muted);
    line-height: 1.4;
  }
  .dev-login-help code {
    font-family: var(--font-mono);
    font-size: 0.95em;
    background: var(--color-surface);
    padding: 0 0.25em;
    border-radius: 2px;
  }

  .otp-actions {
    display: flex;
    justify-content: center;
    gap: var(--space-lg);
    margin-top: var(--space-md);
  }

  .link-btn {
    background: none;
    border: none;
    color: var(--color-accent);
    cursor: pointer;
    font-size: var(--text-sm);
    padding: 0;
    text-decoration: underline;
  }

  @media (hover: hover) and (pointer: fine) {
    .link-btn:hover {
      opacity: 0.8;
    }
  }
  .link-btn:active {
    opacity: 0.8;
  }

  .auth-divider {
    display: flex;
    align-items: center;
    gap: var(--space-md);
    margin: var(--space-lg) 0;
    color: var(--color-muted);
    font-size: var(--text-sm);
  }

  .auth-divider::before,
  .auth-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--color-border);
  }

  .oauth-buttons {
    display: flex;
    flex-direction: column;
    gap: var(--space-sm);
  }

  .oauth-btn {
    width: 100%;
    border-color: color-mix(in srgb, var(--provider-color) 40%, var(--color-border));
  }
  @media (hover: hover) and (pointer: fine) {
    .oauth-btn:hover {
      border-color: var(--provider-color);
    }
  }
  .oauth-btn:active {
    border-color: var(--provider-color);
  }

  .auth-footer {
    margin-top: var(--space-lg);
    text-align: center;
    font-size: var(--text-sm);
    color: var(--color-muted);
  }

  .alert {
    margin-bottom: var(--space-md);
  }
</style>
