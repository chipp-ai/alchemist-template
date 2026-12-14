<script lang="ts">
  import { link, location } from "svelte-spa-router";
  import { onMount } from "svelte";
  import { applyBrandLogos } from "../lib/brand-logo";
  import { authStore } from "../stores/auth.svelte";
  import { can } from "../lib/permissions";
  import ThemeToggle from "./ThemeToggle.svelte";
  import { recipeNavItems } from "../recipe-routes";
  import { clientTicketsPortalNavItems } from "../features/client-tickets-portal";
  import { cmsNavItems } from "../features/cms";
  import { supportNavItems } from "../features/support";
  import { moduleOn } from "../lib/app-config";
  import { onAppNameChange, readAppName } from "../lib/app-name";

  // File review is admin-only. Hiding the link for everyone else is a UX
  // choice, not the control: the API gate is what enforces it.
  const baseNavItems = $derived([
    { path: "/", label: "Dashboard", icon: "grid" },
    // Built-in sections the app keeps are switched in web/src/chipp-app.json
    // (lib/app-modules.ts); an off section has no link and no routes.
    ...(moduleOn("inboundEmail") ? [{ path: "/inbound-emails", label: "Inbound Email", icon: "mail" }] : []),
    // Import is listed for everyone. The page itself says which imports
    // this person may run, which is more useful than a link that
    // silently is not there.
    ...(moduleOn("import") ? [{ path: "/import", label: "Import", icon: "upload" }] : []),
    ...(moduleOn("fileReview") && can(authStore.user?.role ?? "", "files.review")
      ? [{ path: "/files/review", label: "File review", icon: "folder" }]
      : []),
    // No "Settings" link here: account settings (profile, team, email
    // preferences) live in the footer next to the user, so the main nav
    // holds only the app's own features (2026-11-03).
    // No "Design" link: the design system sheet (/#/design) is Builder
    // tooling. The Builder opens it by URL as a new project's first step,
    // so the app's own users never need it in their sidebar (2026-10-07).
  ]);

  // Recipe links (web/src/recipe-routes.ts) come first, then feature links
  // (web/src/features/*.ts). A link for a path the base also lists
  // (usually "/") replaces the base link.
  const navItems = $derived.by(() => {
    const role = authStore.user?.role ?? "";
    const added = [...recipeNavItems, ...clientTicketsPortalNavItems, ...cmsNavItems, ...supportNavItems];
    const recipe = added
      .filter((item) => !item.visibleTo || item.visibleTo(role))
      .map((item) => ({ path: item.path, label: item.label, icon: item.icon, testId: item.testId }));
    const taken = new Set(added.map((item) => item.path));
    const base = baseNavItems
      .filter((item) => !taken.has(item.path))
      .map((item) => ({ ...item, testId: item.icon }));
    return [...recipe, ...base];
  });

  // A recipe or feature that lists its own /settings link keeps it in the
  // main nav; the footer link then stays out to avoid a duplicate.
  const showFooterSettings = $derived(!navItems.some((item) => item.path === "/settings"));

  // Phones: the sidebar is a drawer behind a top bar (see the 768px media
  // query below). Any navigation closes it.
  let menuOpen = $state(false);
  $effect(() => {
    void $location;
    menuOpen = false;
  });

  function isActive(itemPath: string, currentPath: string): boolean {
    if (itemPath === "/") return currentPath === "/";
    return currentPath.startsWith(itemPath);
  }

  // The sidebar names the APP (the brand), never the org (Hunter,
  // 2026-12-14). It used to show orgStore.currentOrg?.name first, so every
  // signed-in user saw their org ("Team") and a rename in the Builder never
  // reached the sidebar. The org name belongs in a small secondary line or
  // the account menu only when a person belongs to more than one org; in
  // this template a user has exactly one org (users.organization_id, no
  // switcher), so it is not shown. A recipe that adds org switching shows
  // the current org there, not here.
  // Live: brand-loader.js publishes the platform brand name on boot and on
  // every brand change (web/src/lib/app-name.ts), so a rename shows at once,
  // not only after the next publish (the meta tag is baked at build).
  let appName = $state(readAppName());
  $effect(() => onAppNameChange((name) => (appName = name)));
  const sidebarName = $derived(appName ?? "App");

  onMount(applyBrandLogos);
</script>

<header class="mobile-topbar" data-testid="sidebar-topbar">
  <button
    class="btn btn-ghost icon-btn mobile-menu-btn"
    aria-label="Open menu"
    aria-expanded={menuOpen}
    aria-controls="app-sidebar"
    onclick={() => (menuOpen = true)}
    data-testid="sidebar-btn-menu"
  >
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
  </button>
  <span class="sidebar-logo">
    <img data-brand-logo="light" class="brand-logo-img" alt={sidebarName} hidden />
    <span class="brand-logo-name">{sidebarName}</span>
  </span>
</header>

{#if menuOpen}
  <button class="sidebar-backdrop" aria-label="Close menu" onclick={() => (menuOpen = false)} data-testid="sidebar-backdrop"></button>
{/if}

<nav class="sidebar" class:open={menuOpen} id="app-sidebar" data-testid="sidebar">
  <div class="sidebar-header">
    <span class="sidebar-logo" data-testid="sidebar-logo">
      <!-- Uploaded logo (brand-loader.js sets src and clears hidden). The
           text name stays as the fallback until a logo exists. -->
      <img data-brand-logo="light" class="brand-logo-img" alt={sidebarName} hidden data-testid="sidebar-logo-img" />
      <span class="brand-logo-name">{sidebarName}</span>
    </span>
  </div>

  <div class="sidebar-nav">
    {#each navItems as item}
      <a
        href="#{item.path}"
        class="nav-link"
        class:active={isActive(item.path, $location)}
        data-testid="sidebar-nav-{item.testId}"
      >
        <span class="sidebar-icon">{@html getIcon(item.icon)}</span>
        <span>{item.label}</span>
      </a>
    {/each}
  </div>

  <div class="sidebar-footer">
    {#if showFooterSettings}
      <a
        href="#/settings"
        class="nav-link sidebar-settings"
        class:active={isActive("/settings", $location)}
        data-testid="sidebar-nav-settings"
      >
        <span class="sidebar-icon">{@html getIcon("settings")}</span>
        <span>Settings</span>
      </a>
    {/if}
    <div class="sidebar-user" data-testid="sidebar-user">
      <div class="sidebar-user-avatar">
        {authStore.user?.name?.charAt(0).toUpperCase() ?? "?"}
      </div>
      <div class="sidebar-user-info">
        <div class="sidebar-user-name">{authStore.user?.name ?? ""}</div>
        <div class="sidebar-user-email">{authStore.user?.email ?? ""}</div>
      </div>
      <ThemeToggle />
    </div>
    <button
      class="btn btn-ghost sidebar-logout"
      onclick={() => authStore.logout()}
      data-testid="sidebar-btn-logout"
    >
      Log out
    </button>
  </div>
</nav>

<script lang="ts" module>
  function getIcon(name: string): string {
    const icons: Record<string, string> = {
      activity: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/></svg>`,
      chart: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>`,
      users: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
      plug: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>`,
      palette:
        '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="13.5" cy="6.5" r="1.5"/><circle cx="17.5" cy="10.5" r="1.5"/><circle cx="8.5" cy="7.5" r="1.5"/><circle cx="6.5" cy="12.5" r="1.5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H16c3.3 0 6-2.7 6-6 0-4.9-4.5-8.6-10-8.6z"/></svg>',
      grid: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/></svg>`,
      layers: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>`,
      folder: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
      mail: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>`,
      upload: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
      settings: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
    };
    return icons[name] ?? "";
  }
</script>

<style>
  .mobile-topbar,
  .sidebar-backdrop {
    display: none;
  }

  /* Phones and narrow tablets: a fixed top bar, and the sidebar slides in
     as a drawer over the page. App.svelte pads the page below the bar. */
  @media (max-width: 768px) {
    .mobile-topbar {
      display: flex;
      align-items: center;
      gap: var(--space-sm);
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      /* viewport-fit=cover: the bar runs under the status bar and notch,
         its content stays below and beside them. */
      height: calc(56px + env(safe-area-inset-top));
      padding: env(safe-area-inset-top) calc(var(--space-sm) + env(safe-area-inset-right)) 0
        calc(var(--space-sm) + env(safe-area-inset-left));
      background: var(--color-surface);
      border-bottom: 1px solid var(--color-border);
      z-index: 200;
    }
    .mobile-topbar .sidebar-logo {
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .sidebar-backdrop {
      display: block;
      position: fixed;
      inset: 0;
      border: 0;
      padding: 0;
      background: color-mix(in srgb, var(--color-text) 35%, transparent);
      z-index: 210;
    }
    .sidebar {
      position: fixed;
      top: 0;
      left: 0;
      bottom: 0;
      height: 100dvh;
      max-width: 85vw;
      padding: env(safe-area-inset-top) 0 env(safe-area-inset-bottom) env(safe-area-inset-left);
      z-index: 220;
      transform: translateX(-100%);
      visibility: hidden;
      transition: transform 0.2s ease, visibility 0.2s;
    }
    .sidebar.open {
      transform: none;
      visibility: visible;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .sidebar {
      transition: none;
    }
  }

  .sidebar {
    width: 240px;
    height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--color-surface);
    border-right: 1px solid var(--color-border);
    flex-shrink: 0;
  }

  .sidebar-header {
    padding: var(--space-lg) var(--space-md);
    border-bottom: 1px solid var(--color-border);
  }

  .sidebar-logo {
    display: inline-flex;
    align-items: center;
    min-width: 0;
    font-size: var(--text-lg);
    font-weight: 600;
    color: var(--color-text);
  }
  .brand-logo-img {
    max-height: 28px;
    max-width: 160px;
    object-fit: contain;
  }
  .brand-logo-img[hidden] {
    display: none;
  }
  /* A shown logo replaces the text name; the name stays as its alt text. */
  .brand-logo-img:not([hidden]) + .brand-logo-name {
    display: none;
  }

  .sidebar-nav {
    flex: 1;
    padding: var(--space-sm);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  /* Link styling is the global .nav-link primitive in app.css — hoisted
     so /#/design (and any future nav surface) renders the same thing. */
  .sidebar-icon {
    display: flex;
    align-items: center;
    flex-shrink: 0;
    color: inherit;
  }

  .sidebar-footer {
    padding: var(--space-md);
    border-top: 1px solid var(--color-border);
  }

  .sidebar-settings {
    margin-bottom: var(--space-sm);
  }

  .sidebar-user {
    display: flex;
    align-items: center;
    gap: var(--space-sm);
    margin-bottom: var(--space-sm);
  }

  .sidebar-user-avatar {
    width: 32px;
    height: 32px;
    border-radius: var(--radius-full);
    background: var(--color-accent);
    color: var(--color-accent-text);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: var(--text-sm);
    font-weight: 600;
    flex-shrink: 0;
  }

  .sidebar-user-info {
    min-width: 0;
  }

  .sidebar-user-name {
    font-size: var(--text-sm);
    font-weight: 500;
    color: var(--color-text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .sidebar-user-email {
    font-size: var(--text-xs);
    color: var(--color-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .sidebar-logout {
    width: 100%;
    font-size: var(--text-xs);
  }
</style>
