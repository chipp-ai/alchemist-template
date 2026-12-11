<script lang="ts">
  import { onMount } from "svelte";
  import Router, { location, push, replace } from "svelte-spa-router";
  import routes, { isPortalRoute, isPublicRoute } from "./routes";
  import { authStore } from "./stores/auth.svelte";
  import { contextSwitch } from "./lib/context-switch.svelte";
  import { sessionTimeoutStore } from "./stores/sessionTimeout.svelte";
  import Sidebar from "./components/Sidebar.svelte";
  import SessionTimeoutWarning from "./components/SessionTimeoutWarning.svelte";
  import DevPanel from "./components/DevPanel.svelte";
  import ToastContainer from "./components/ToastContainer.svelte";
  import TestModeBanner from "./components/chipp-payments/TestModeBanner.svelte";
  import AppErrorBoundary from "./components/AppErrorBoundary.svelte";
  import { initRevealOnScroll } from "./lib/reveal-dom";
  import { navigateWithTransition } from "./lib/view-transitions-dom";
  import { rememberReturnTo } from "./lib/return-to";

  // One-shot session check on mount.
  //
  // Use onMount, NOT $effect. checkAuth() synchronously writes to the
  // auth store (`state.isLoading = true`), and Svelte 5's $effect tracks
  // those writes as deps via its internal read-for-comparison — so the
  // effect ends up depending on isLoading, the finally-block flips
  // isLoading back to false, the effect re-runs, calls checkAuth again,
  // and you get an unbounded /auth/me loop. (Reproduced live: 24K
  // /auth/me requests in 13min before this fix.) onMount fires exactly
  // once after mount with no reactive tracking — the right tool for a
  // one-shot side effect. See docs/conventions/frontend.md → "Stores: $effect on mount
  // is a trap; use onMount".
  onMount(() => {
    authStore.checkAuth();
    // Arm the staggered reveal-on-scroll utility (web/src/motion.css'
    // `.reveal` class) for whatever's on the initial screen. No-op when
    // IntersectionObserver is unsupported or prefers-reduced-motion is
    // set — see web/src/lib/reveal.ts for the fail-safe contract.
    initRevealOnScroll();
  });

  // Redirect to login when not authenticated and on a protected route.
  // Wrapped in a View Transition (web/src/lib/view-transitions.ts) so
  // browsers that support the API get a cross-fade instead of a hard cut
  // — degrades to a plain replace() everywhere else (unsupported browser,
  // prefers-reduced-motion).
  $effect(() => {
    if (authStore.isLoading) return;
    const path = $location;

    if (!authStore.isAuthenticated && !isPublicRoute(path)) {
      // Remember the page they asked for, so sign-in lands them there.
      rememberReturnTo(path);
      navigateWithTransition(replace, "/login");
    }
  });

  // Re-scan for newly-mounted `.reveal` elements after every route change.
  // initRevealOnScroll() is idempotent — it skips anything already carrying
  // data-reveal-observed — so calling it on each navigation is safe.
  $effect(() => {
    void $location;
    initRevealOnScroll();
  });

  // Idle sign-out: arm activity tracking + the warning modal ONLY when
  // the customer pod was provisioned with HIPAA mode (4 h) or Accounting
  // mode (8 h) on. The /auth/session response carries idleSignOut, sourced
  // from the pod's HIPAA_ENABLED / ACCOUNTING_MODE env vars, and
  // sessionDurationMs, the window the store counts down. Mount/unmount the store as the user
  // signs in / signs out so the listeners don't leak across sessions.
  $effect(() => {
    const shouldArm =
      !authStore.isLoading &&
      authStore.isAuthenticated &&
      authStore.idleSignOut;

    if (shouldArm && !sessionTimeoutStore.active) {
      sessionTimeoutStore.init();
    } else if (!shouldArm && sessionTimeoutStore.active) {
      sessionTimeoutStore.destroy();
    }
  });

  const onPublicRoute = $derived(isPublicRoute($location));
  // Portal routes bring their OWN shell (PortalLayout): brand, the user's
  // own data, a sign-out button, and no admin navigation. Checked
  // explicitly rather than leaning on isPublicRoute, so a future change to
  // the public-route set can never wrap an end user in the admin sidebar.
  const onPortalRoute = $derived(isPortalRoute($location));
  const showLayout = $derived(
    !authStore.isLoading && authStore.isAuthenticated && !onPublicRoute && !onPortalRoute,
  );

  // Router key: the routed page mounts fresh whenever the tenant context
  // changes (contextSwitch.epoch, bumped by runContextSwitch() on an
  // org / workspace / account switch and on logout) or the path changes
  // ($location, so /things/A -> /things/B remounts the detail page
  // instead of leaving it on A's data). Pages fetch in onMount and rely
  // on THIS to re-run; never add a per-page org-id watch instead. See
  // web/src/lib/context-switch.svelte.ts and docs/conventions/frontend.md -> "Tenant and
  // route context". Both <Router> mounts below must stay inside the key.
  const routerKey = $derived(`${contextSwitch.epoch}:${$location}`);
</script>

{#if authStore.isLoading}
  <div class="loading-screen" data-testid="app-loading">
    <div class="loading-spinner"></div>
  </div>
{:else if showLayout}
  <div class="app-layout" data-testid="app-layout">
    <Sidebar />
    <main class="app-main">
      <!-- Chipp Payments: a banner while payments run in test mode. Renders nothing otherwise. -->
      <TestModeBanner />
      {#key routerKey}
        <AppErrorBoundary>
          <Router {routes} />
        </AppErrorBoundary>
      {/key}
    </main>
  </div>
{:else if onPublicRoute || onPortalRoute || authStore.isAuthenticated}
  {#key routerKey}
    <AppErrorBoundary>
      <Router {routes} />
    </AppErrorBoundary>
  {/key}
{:else}
  <!-- Signed out on a protected path: the redirect effect above is already
       moving us to /login. Rendering nothing here (instead of mounting the
       protected page for one frame) keeps its onMount loaders from firing
       against a session that no longer exists, which is what a logout
       from /settings used to do: three 401s and an aborted view
       transition in the console for every sign-out. -->
{/if}

<!--
  HIPAA session-timeout warning. Renders only when the store reports
  showWarning=true; the store itself only arms when the deployment is
  HIPAA-enabled. On non-HIPAA deployments this stays inert.
-->
<SessionTimeoutWarning />

<!--
  Toast stack: mounts on every route (auth-gated and public alike) so
  any part of the app can call toastStore.show(...) and have it render.
  See web/src/stores/toast.svelte.ts + web/src/components/ToastContainer.svelte.
-->
<ToastContainer />

<!--
  Dev panel: floating button + expanded view of every store + recent
  client errors. Mounts on EVERY route — auth-gated and public alike,
  so the agent can see app state during signup/login flows too. The
  component itself short-circuits in production via import.meta.env.PROD.
-->
<DevPanel />

<style>
  .loading-screen {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100dvh;
  }

  .loading-spinner {
    width: 24px;
    height: 24px;
    border: 2px solid var(--color-border);
    border-top-color: var(--color-accent);
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .app-layout {
    display: flex;
    height: 100dvh;
  }

  .app-main {
    flex: 1;
    min-width: 0;
    overflow-y: auto;
    padding: var(--space-xl);
  }

  /* Phones: Sidebar.svelte shows a 56px top bar and a drawer instead of the
     side column, so the page takes the full width and scrolls the body. */
  @media (max-width: 768px) {
    .app-layout {
      display: block;
      height: auto;
    }
    .app-main {
      overflow: visible;
      /* Below the fixed top bar (56px + the status bar inset); the bottom
         clears the home indicator. body pads the left/right insets. */
      padding: calc(56px + env(safe-area-inset-top) + var(--space-md)) var(--space-md)
        calc(var(--space-md) + env(safe-area-inset-bottom));
    }
  }
</style>
