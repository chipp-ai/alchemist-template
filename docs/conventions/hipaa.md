# HIPAA mode

## HIPAA mode — env-var-gated, no schema changes

The template ships every building block for HIPAA-compliant session handling. Activation is binary, sourced from a single env var the Chipp platform sets on the customer pod when the project was opted into HIPAA during onboarding (and the BAA was signed):

```
HIPAA_ENABLED=true
```

When set:
- Session JWTs expire after **4 hours** instead of 30 days (`src/utils/session-duration.ts`).
- The session cookie's `Max-Age` matches the JWT's `exp`.
- `/auth/me` returns `hipaaEnabled: true` and `sessionDurationMs: 14400000`.
- The SPA arms `sessionTimeoutStore` (`web/src/stores/sessionTimeout.svelte.ts`): activity tracking on `mousedown / keydown / scroll / touchstart / click` (throttled 1/sec), server-touch via `POST /auth/touch` (throttled 1/5 min), warning modal at TTL−5min, force-logout at TTL.
- Multiple tabs sync via `BroadcastChannel("alchemist-session-activity")` so activity in one tab resets timers in others.

When unset/false:
- 30-day default sessions, no activity tracking, no warning modal. The `sessionTimeoutStore` stays inert (`active: false`).

There is **no per-user / per-org HIPAA toggle inside this template**. The whole deployed app is HIPAA-bound or it isn't. That is a project-scope decision the Chipp platform records and propagates via the env var. Don't add a `hipaa_enabled` column on `organizations`; the platform's onboarding flow + customer-pod env is the only source of truth.

The `POST /auth/touch` endpoint re-issues a JWT with a fresh `exp` claim and resets the cookie. It calls `requireAuth`, so a session that already lapsed gets 401 → SPA force-logout. The store throttles outgoing `/touch` calls to once per 5 minutes regardless of how active the user is.

## Accounting mode: the same machinery, 8 hours, Google or Microsoft only

`ACCOUNTING_MODE=true` is the second compliance profile. The Chipp platform
sets it on the customer pod (and the coding agents' sandboxes) when a tax or
accounting firm's project is opted in. The opt-in is one-way. Legal basis:
FTC Safeguards Rule, 16 CFR 314 (tax preparers are financial institutions
under the Gramm-Leach-Bliley Act; 314.4(c)(5) asks for MFA), and IRS
Publication 4557 and Publication 5708 (the firm's written security plan).

When set:
- Sessions end after **8 hours** without activity. Same JWT, cookie,
  `POST /auth/touch` and `sessionTimeoutStore` as HIPAA mode. The number is
  `ACCOUNTING_SESSION_DURATION_MS` in `src/utils/session-duration.ts` and
  `ACCOUNTING_SESSION_IDLE_HOURS` in chipp-deno; change both together.
- Auth responses carry `idleSignOut: true`; the SPA arms the idle tracker on
  `idleSignOut`, not on `hipaaEnabled`. `hipaaEnabled` stays HIPAA only.
- Staff sign in with Google or Microsoft only (`src/lib/sign-in-policy.ts`):
  no email code, no invite-link sign-in, no Chipp handoff, no GitHub,
  Salesforce or OIDC. A Google or Microsoft ID token whose `amr` claim lists
  methods without `mfa` is refused. The end-user portal link is unchanged.

When HIPAA and Accounting mode are both on, the 4-hour HIPAA window wins.
Never change HIPAA behavior to fit Accounting mode.
