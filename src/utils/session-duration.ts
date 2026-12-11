/**
 * Session-duration policy.
 *
 * HIPAA Security Rule §164.312(a)(2)(iii) requires "automatic logoff" — the
 * application terminates an electronic session after a predetermined time
 * of inactivity. The standard interpretation is a 4-hour idle ceiling
 * with a warning shortly before timeout.
 *
 * Activation is binary, gated by the `HIPAA_ENABLED` env var that the
 * Alchemist platform sets on the customer-runtime pod when the project
 * was opted into HIPAA during onboarding (and the BAA is signed). When
 * unset/false, sessions get the default long-lived TTL — there's no
 * org-level toggle inside the template, because the decision is
 * project-scoped (the SAME deployed app is HIPAA-bound or not, not
 * per-org-within-the-app).
 *
 * Accounting mode (`ACCOUNTING_MODE=true`, 2026-12-11) is the second
 * compliance profile on this same machinery. The Chipp platform sets the
 * env var on the customer pod (and on the coding agents' sandboxes) when a
 * tax or accounting firm's project is opted in; the opt-in is one-way.
 * It uses the same idle sign-out as HIPAA, with an 8-hour window
 * (one working day without activity), not 4:
 *   - FTC Safeguards Rule, 16 CFR 314.4(c): access controls for customer
 *     information. Tax preparers are "financial institutions" under the
 *     Gramm-Leach-Bliley Act, so the rule binds them.
 *   - IRS Publication 4557 (Safeguarding Taxpayer Data) and Publication
 *     5708 (the Written Information Security Plan): lock or sign out idle
 *     sessions so an unattended screen does not expose taxpayer data.
 * The 8-hour number matches ACCOUNTING_SESSION_IDLE_HOURS in chipp-deno
 * (src/utils/accounting-project-policy.ts), which the project's Security
 * tab shows to the builder. Change both together.
 *
 * When both flags are on, the stricter HIPAA window (4 hours) wins.
 * Accounting mode never changes what a HIPAA pod does.
 *
 * Its other half, Google or Microsoft only for staff sign-in, is in
 * `src/lib/sign-in-policy.ts`.
 *
 * Customer apps reading this module:
 * - Always call `getSessionDurationMs()` when issuing a JWT — never
 *   hard-code an expiry.
 * - Always read `isIdleSignOutEnforced()` to decide whether to arm SPA-side
 *   activity tracking + the warning modal (HIPAA or Accounting mode).
 *   `isHipaaEnabled()` stays HIPAA only: other code (conformance, copy)
 *   reads it to mean HIPAA and nothing else.
 */

import { getEnv } from "@/lib/env.ts";

/** 4-hour HIPAA-compliant session timeout. */
export const HIPAA_SESSION_DURATION_MS = 4 * 60 * 60 * 1000;

/**
 * 8-hour idle timeout for Accounting mode pods (FTC Safeguards Rule,
 * IRS Pub 4557 / 5708; see the header). Same number as
 * ACCOUNTING_SESSION_IDLE_HOURS in chipp-deno.
 */
export const ACCOUNTING_SESSION_DURATION_MS = 8 * 60 * 60 * 1000;

/** 30-day default session timeout for non-HIPAA deployments. */
export const DEFAULT_SESSION_DURATION_MS = 30 * 24 * 60 * 60 * 1000;

/** True if this customer pod was provisioned with HIPAA mode on. */
export function isHipaaEnabled(): boolean {
  const v = getEnv("HIPAA_ENABLED");
  return v === "true" || v === "1";
}

/**
 * True if this customer pod was provisioned with Accounting mode on
 * (`ACCOUNTING_MODE`, set by the Chipp platform's accounting opt-in). Same
 * truthy values as HIPAA_ENABLED.
 */
export function isAccountingModeEnabled(): boolean {
  const v = getEnv("ACCOUNTING_MODE");
  return v === "true" || v === "1";
}

/**
 * True when sessions end after a period of inactivity: HIPAA mode or
 * Accounting mode. The SPA arms its idle tracker and warning modal on this
 * (`idleSignOut` in the auth responses).
 */
export function isIdleSignOutEnforced(): boolean {
  return isHipaaEnabled() || isAccountingModeEnabled();
}

/**
 * The session TTL this deployment should issue, in ms. On HIPAA and
 * Accounting pods it is an idle window: POST /auth/touch re-issues the
 * JWT on activity, so only inactivity lets it lapse. HIPAA is checked
 * first so its stricter 4-hour window wins when both are on.
 */
export function getSessionDurationMs(): number {
  if (isHipaaEnabled()) return HIPAA_SESSION_DURATION_MS;
  if (isAccountingModeEnabled()) return ACCOUNTING_SESSION_DURATION_MS;
  return DEFAULT_SESSION_DURATION_MS;
}

/** The same TTL expressed as `setExpirationTime` argument for jose. */
export function getSessionDurationJoseExpr(): string {
  // jose accepts a number (seconds) or a duration string. Pass seconds
  // so the caller doesn't have to know the unit.
  return String(Math.floor(getSessionDurationMs() / 1000));
}
