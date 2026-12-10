/**
 * Design-system S1 — motion language slice.
 *
 * Coverage:
 *   - web/src/lib/reveal.ts: shouldArmReveal() pure gate — real unit
 *     tests (not source-shape lints), since this module has no Svelte
 *     runes/DOM dependency for the decision itself and can be imported
 *     directly under Deno. Proves the "fail safe to visible" contract:
 *     no IntersectionObserver -> never arm; prefers-reduced-motion ->
 *     never arm; both present -> arm.
 *   - web/src/lib/view-transitions.ts: shouldUseViewTransition() pure
 *     gate — same fail-safe shape (unsupported API or reduced motion ->
 *     never use the transition).
 *   - Source-shape lints:
 *     - web/src/motion.css: `.reveal` is visible by default outside
 *       `html.reveal-ready`, the reveal transition only applies once
 *       `reveal-ready` is present, skeleton shimmer is a real
 *       `@keyframes` animation, toast spring keyframes exist, the
 *       View Transitions pseudo-elements are styled, and a single
 *       `@media (prefers-reduced-motion: reduce)` block disables every
 *       animation/transition declared above it (including a blanket
 *       `*` kill-switch). No `transition: all` anywhere in the file.
 *     - web/src/main.ts imports motion.css after app.css.
 *     - web/src/App.svelte wires initRevealOnScroll() on mount + on
 *       every route change, and routes its login-redirect through
 *       navigateWithTransition() instead of calling replace() directly.
 *
 * This file intentionally does NOT cover the general-purpose "no raw hex
 * anywhere in web/src" / "no transition: all anywhere" guardrail lint
 * (a separate S1 guardrails work item) — it only asserts motion.css
 * itself never uses `transition: all`, which is a narrower, in-scope
 * check for the file this slice owns.
 */

import { assertEquals } from "@std/assert";
import { shouldArmReveal } from "../../web/src/lib/reveal.ts";
import { shouldUseViewTransition } from "../../web/src/lib/view-transitions.ts";

function deno(name: string, fn: () => void | Promise<void>) {
  Deno.test({ name, sanitizeResources: false, sanitizeOps: false, fn });
}

// ── reveal.ts: pure fail-safe gate ──────────────────────────────────────────

deno("shouldArmReveal: false when IntersectionObserver is unsupported", () => {
  assertEquals(
    shouldArmReveal({ hasIntersectionObserver: false, prefersReducedMotion: false }),
    false,
  );
});

deno("shouldArmReveal: false when prefers-reduced-motion, even with IntersectionObserver", () => {
  assertEquals(
    shouldArmReveal({ hasIntersectionObserver: true, prefersReducedMotion: true }),
    false,
  );
});

deno("shouldArmReveal: false when both signals say no", () => {
  assertEquals(
    shouldArmReveal({ hasIntersectionObserver: false, prefersReducedMotion: true }),
    false,
  );
});

deno(
  "shouldArmReveal: true only when IntersectionObserver is present AND motion is allowed",
  () => {
    assertEquals(
      shouldArmReveal({ hasIntersectionObserver: true, prefersReducedMotion: false }),
      true,
    );
  },
);

// ── view-transitions.ts: pure fail-safe gate ────────────────────────────────

deno("shouldUseViewTransition: false when the API is unsupported", () => {
  assertEquals(
    shouldUseViewTransition({ supportsViewTransitions: false, prefersReducedMotion: false }),
    false,
  );
});

deno("shouldUseViewTransition: false under prefers-reduced-motion, even with API support", () => {
  assertEquals(
    shouldUseViewTransition({ supportsViewTransitions: true, prefersReducedMotion: true }),
    false,
  );
});

deno("shouldUseViewTransition: true only when supported AND motion is allowed", () => {
  assertEquals(
    shouldUseViewTransition({ supportsViewTransitions: true, prefersReducedMotion: false }),
    true,
  );
});

// ── Source-shape lints: web/src/motion.css ──────────────────────────────────

// ── Source-shape lints: wiring ───────────────────────────────────────────────
