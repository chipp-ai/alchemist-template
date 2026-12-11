/**
 * Which ways a staff member (an org user of this app: owner, admin, editor,
 * viewer) may sign in.
 *
 * Default: every way the template ships (email code, invite link, Chipp
 * sign-in handoff, every configured OAuth provider). Nothing here changes a
 * default pod.
 *
 * Accounting mode (`ACCOUNTING_MODE=true`, see src/utils/session-duration.ts
 * for how the platform sets it) allows only Google or Microsoft sign-in for
 * staff. The legal basis:
 *   - FTC Safeguards Rule, 16 CFR 314.4(c)(5): multi-factor authentication
 *     for anyone who reaches customer information. Tax preparers are
 *     "financial institutions" under the Gramm-Leach-Bliley Act. An email
 *     code alone is one factor (the inbox), and so is an invite link.
 *   - IRS Publication 4557 and Publication 5708: the firm's Written
 *     Information Security Plan names MFA for every system with taxpayer
 *     data.
 * The app cannot see whether a Google or Microsoft account has MFA on.
 * Google tokens carry no MFA claim, and Microsoft sends `amr` only in some
 * tenants and token versions. So the firm turns MFA on in its Google
 * Workspace or Microsoft 365 admin console (the platform's Security tab
 * tells the builder so: ACCOUNTING_SSO_MFA_SENTENCE in chipp-deno
 * src/utils/accounting-project-policy.ts), and this app refuses a sign-in
 * only when the ID token says outright that no MFA was used
 * (`idTokenSaysNoMfa`).
 *
 * What Accounting mode refuses for staff (each route calls this module):
 *   - POST /api/auth/send-otp and /verify-otp: email-code sign-in and signup.
 *   - POST /api/invite/:token/claim: the one-click invite link mints a
 *     session from inbox access alone. An invited person signs in with
 *     Google or Microsoft first; the invite page then calls /accept, which
 *     checks the signed-in email matches the invite.
 *   - POST /api/auth/platform-handoff: the Chipp sign-in handoff trusts the
 *     Chipp account's own sign-in, which can be an email code.
 *   - GET /api/auth/<provider> and its callback for any provider other than
 *     Google or Microsoft (GitHub, Salesforce, generic OIDC).
 * GET /api/auth/config reports the same rules, so the sign-in page shows
 * only the Google and Microsoft buttons.
 *
 * Not changed, on purpose:
 *   - The end-user portal (POST /api/portal/claim). Portal users are the
 *     firm's clients, not staff, and see only their own record. Their
 *     sessions do get the 8-hour idle sign-out, because every session
 *     cookie shares getSessionDurationMs().
 *   - Platform verification sessions (auth/verification-session.ts):
 *     platform-signed, read-only, minutes long, never a person.
 *   - /api/dev/login: dev surface only, 404 in a published app.
 *   - The email-change confirm code: it changes the address of a person
 *     already signed in; it does not sign anyone in.
 *   - HIPAA mode: no HIPAA rule reads this module.
 */

import { AppError } from "@/utils/errors.ts";
import { isAccountingModeEnabled } from "@/utils/session-duration.ts";

/** The OAuth providers Accounting mode allows (ids in src/lib/oauth-providers.ts). */
export const ACCOUNTING_SSO_PROVIDER_IDS: readonly string[] = ["google", "microsoft"];

/** Error code the SPA keys on to send the person to the Google / Microsoft buttons. */
export const SSO_REQUIRED_CODE = "SSO_REQUIRED";

export const SSO_REQUIRED_MESSAGE =
  "This app needs a Google or Microsoft account to sign in. Use the Google or Microsoft button on the sign-in page.";

/** True when staff may sign in by email code, invite link or the Chipp handoff. */
export function emailSignInAllowed(): boolean {
  return !isAccountingModeEnabled();
}

/** Throws 403 SSO_REQUIRED when email-based staff sign-in is off (Accounting mode). */
export function assertEmailSignInAllowed(): void {
  if (!emailSignInAllowed()) {
    throw new AppError(SSO_REQUIRED_MESSAGE, 403, SSO_REQUIRED_CODE);
  }
}

/** True when this OAuth provider may sign staff in on this pod. */
export function oauthProviderAllowed(providerId: string): boolean {
  if (!isAccountingModeEnabled()) return true;
  return ACCOUNTING_SSO_PROVIDER_IDS.includes(providerId);
}

/**
 * True only when the provider's ID token says outright that the sign-in
 * used no MFA: an `amr` (authentication methods) claim that is a list and
 * does not hold "mfa". A missing or unreadable token or claim is false:
 * absence proves nothing (Google never sends it), and the firm's admin
 * console is the MFA control then (see the header).
 *
 * The token is not signature-checked here. It came straight from the
 * provider's token endpoint over TLS in the same request, which OpenID
 * Connect Core 3.1.3.7 allows in place of a signature check, and this
 * function can only refuse a sign-in, never admit one.
 */
export function idTokenSaysNoMfa(idToken: unknown): boolean {
  if (typeof idToken !== "string") return false;
  const parts = idToken.split(".");
  if (parts.length < 2) return false;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(new TextDecoder().decode(
      Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0)),
    )) as { amr?: unknown };
    if (!Array.isArray(payload.amr)) return false;
    return !payload.amr.includes("mfa");
  } catch {
    return false;
  }
}
