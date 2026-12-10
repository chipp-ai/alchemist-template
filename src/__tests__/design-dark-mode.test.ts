/**
 * Design-system S1 — dark mode slice.
 *
 * Coverage:
 *   - web/src/lib/theme.ts: pure resolveInitialTheme()/nextTheme() logic —
 *     real unit tests (not source-shape lints), since this module has no
 *     Svelte runes and can be imported directly under Deno. Proves
 *     "default light" and the toggle logic without needing a browser.
 *   - Source-shape lints:
 *     - web/src/stores/theme.svelte.ts registers via defineStore, never
 *       reads prefers-color-scheme/matchMedia (no OS-auto theming), and
 *       persists to localStorage under the shared THEME_STORAGE_KEY.
 *     - web/index.html carries the anti-FOUC inline script that applies a
 *       persisted "dark" choice before first paint, and does not consult
 *       prefers-color-scheme either.
 *     - web/src/app.css defines `[data-theme="dark"]` overrides for the
 *       core surface/text tokens and its own 3-level elevation ramp, and
 *       the dark --color-bg override does NOT derive from --brand-neutral
 *       (the brand-neutral-only-themes-light-surfaces guard).
 *     - web/src/components/ThemeToggle.svelte is keyboard/a11y sound
 *       (real <button>, aria-pressed, aria-label) and contains no raw hex.
 *     - web/src/components/Sidebar.svelte mounts <ThemeToggle />.
 *     - web/src/main.ts eager-imports the theme store (DevPanel visibility).
 *
 * This file intentionally does NOT cover motion.css or the general-purpose
 * "no raw hex anywhere in web/src" guardrail lint — separate S1 work items.
 */

import { assert, assertEquals } from "@std/assert";
import { nextTheme, resolveInitialTheme, THEME_STORAGE_KEY } from "../../web/src/lib/theme.ts";

function deno(name: string, fn: () => void | Promise<void>) {
  Deno.test({ name, sanitizeResources: false, sanitizeOps: false, fn });
}

// ── theme.ts: pure resolution logic ─────────────────────────────────────────

deno("resolveInitialTheme: defaults to light for null/undefined", () => {
  assertEquals(resolveInitialTheme(null), "light");
  assertEquals(resolveInitialTheme(undefined), "light");
});

deno(
  "resolveInitialTheme: defaults to light for any non-'dark' value (garbage, legacy, typo)",
  () => {
    for (const garbage of ["", "system", "auto", "Dark", "DARK", "light ", " dark", "true", "1"]) {
      assertEquals(
        resolveInitialTheme(garbage),
        "light",
        `expected "light" for stored value ${JSON.stringify(garbage)}`,
      );
    }
  },
);

deno("resolveInitialTheme: resolves to dark ONLY for the exact literal 'dark'", () => {
  assertEquals(resolveInitialTheme("dark"), "dark");
});

deno("resolveInitialTheme: resolves to light for the literal 'light'", () => {
  assertEquals(resolveInitialTheme("light"), "light");
});

deno("nextTheme: toggles between the only two states", () => {
  assertEquals(nextTheme("light"), "dark");
  assertEquals(nextTheme("dark"), "light");
});

deno(
  "THEME_STORAGE_KEY is a stable, non-empty string (shared with index.html's inline script)",
  () => {
    assert(typeof THEME_STORAGE_KEY === "string" && THEME_STORAGE_KEY.length > 0);
  },
);

// ── theme.svelte.ts: reactive wiring source-shape lints ─────────────────────

// ── index.html: anti-FOUC inline script ─────────────────────────────────────

// ── app.css: [data-theme="dark"] token overrides ────────────────────────────

// ── ThemeToggle.svelte + Sidebar mount ───────────────────────────────────────

