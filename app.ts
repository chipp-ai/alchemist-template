/**
 * Hono Application Setup
 *
 * Registers global middleware, mounts routes, and configures error handling.
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { compress } from "hono/compress";
import { timing } from "hono/timing";
import { serveStatic } from "hono/deno";
import { AppError } from "@/utils/errors.ts";
import { log } from "@/lib/logger.ts";
import { isDbConnectionLoss, noteDbConnectionLoss } from "@/db/connection-loss.ts";
import { requestTimingMiddleware } from "@/api/middleware/request-timing.ts";
import { verificationReadOnlyGuard } from "@/api/middleware/auth.ts";
import { apiAuthByDefault } from "@/api/middleware/route-access.ts";
import { recentActivityMiddleware } from "@/api/middleware/recent-activity.ts";
import { chippInsightsMiddleware } from "@/api/middleware/chipp-insights.ts";
import { demoNoindexHeaderMiddleware, demoRobotsTxtRoute } from "@/api/middleware/demo-noindex.ts";
import {
  DEMO_BANNER_DISMISS_PATH,
  demoBannerDismissRoute,
  demoBannerMiddleware,
} from "@/api/middleware/demo-banner.ts";
import { demoLandingRoute } from "@/api/routes/demo-landing.ts";

// Route imports
import { healthRoutes } from "@/api/routes/health/index.ts";
import { authRoutes } from "@/api/routes/auth/index.ts";
import { orgRoutes } from "@/api/routes/org/index.ts";
import { billingRoutes } from "@/api/routes/billing/index.ts";
import { chippPaymentsRoutes } from "@/api/routes/chipp-payments/index.ts";
import { devRoutes } from "@/api/routes/dev/index.ts";
import { fileRoutes } from "@/api/routes/files/index.ts";
import { importRoutes } from "@/api/routes/imports/index.ts";
import { inviteRoutes } from "@/api/routes/invite/index.ts";
import { realtimeRoutes } from "@/api/routes/realtime/index.ts";
import { observabilityRoutes } from "@/api/routes/observability/index.ts";
import { docsRoutes } from "@/api/routes/docs/index.ts";
import { ingestEmailRoutes } from "@/api/routes/ingest-email/index.ts";
import { inboundEmailRoutes } from "@/api/routes/inbound-emails/index.ts";
import { emailRoutes } from "@/api/routes/email/index.ts";
import { mailingRoutes } from "@/api/routes/mailing/index.ts";
import { unsubscribeRoutes } from "@/api/routes/unsubscribe/index.ts";
import { emailFeedbackRoutes } from "@/api/routes/email-feedback/index.ts";
import { portalRoutes } from "@/api/routes/portal/index.ts";
import { agentMcpRoutes } from "@/api/routes/agent-mcp/index.ts";
import { storageLocalRoutes } from "@/api/routes/storage-local/index.ts";
import { eventsRoutes } from "@/api/routes/events/index.ts";
import { platformMemberSyncRoutes } from "@/api/routes/platform/member-sync.ts";
import { assistantsRoutes } from "@/api/routes/assistants/index.ts";
import { devRoutesEnabled } from "@/lib/dev-mode.ts";
import { headlessApiRouter } from "@/services/headless-api/router.ts";
import { embeddedAgentRouter } from "@/services/embedded-agent/router.ts";
import { mcpProtocolRouter } from "@/services/mcp-protocol/router.ts";
import { mcpWellKnownRouter } from "@/services/mcp-protocol/well-known-router.ts";
import { commandCenterDashboardRouter } from "@/services/dashboard/command-center-router.ts";
import { landingPageRouter } from "@/services/landing-page/router.ts";
import { cmsRouter } from "@/services/cms/router.ts";
import { storefrontRouter } from "@/services/storefront/router.ts";
import { clientTicketsPortalRouter } from "@/services/client-tickets-portal/router.ts";
import { supportRouter } from "@/services/support/router.ts";
import { landingSiteMiddleware } from "@/lib/landing-site.ts";
import { siteRedirectsMiddleware } from "@/lib/site-redirects.ts";
import { siteFormsRoutes } from "@/api/routes/site-forms/index.ts";
import { serveSpaShell } from "@/lib/spa-shell.ts";
import { spaFallbackMiddleware } from "@/lib/spa-fallback.ts";
import { APP_BASE_PATH } from "@/config/site.ts";
import { isAllowedCorsOrigin } from "@/services/app-links.ts";

// ── App types ──

import type { AuthUser } from "@/api/middleware/auth.ts";

type AppEnv = {
  Variables: {
    requestId: string;
    user: AuthUser;
    organizationId: string;
    /** Set by onError when the request failed on a lost database connection. */
    dbConnectionLoss?: boolean;
  };
};

/** Where the agent tool endpoint is mounted. */
const AGENT_MCP_PATH = "/api/agent-mcp";

// ── App instance ──

const app = new Hono<AppEnv>();

// ── Global middleware ──

// Request ID
app.use("*", async (c, next) => {
  const requestId = c.req.header("x-request-id") ?? crypto.randomUUID();
  c.set("requestId", requestId);
  c.header("X-Request-Id", requestId);
  await next();
});

// CORS: credentialed, so only the app's own origins (isAllowedCorsOrigin in
// app-links.ts). Reflecting any Origin would let every site read the API with
// the visitor's session cookie.
const corsMiddleware = cors({
  origin: (origin) => (isAllowedCorsOrigin(origin) ? origin : null),
  credentials: true,
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization"],
});
app.use("*", async (c, next) => {
  // The agent tool endpoint is server to server (the Chipp runtime calls it
  // with a bearer token). No CORS headers, so no browser page can call it.
  if (c.req.path === AGENT_MCP_PATH || c.req.path.startsWith(`${AGENT_MCP_PATH}/`)) {
    await next();
    return;
  }
  return await corsMiddleware(c, next);
});

// Security headers
app.use("*", secureHeaders());

// Compression
app.use("*", compress());

// Timing (Server-Timing header)
app.use("*", timing());

// Chipp Insights -- first-party analytics beacon. Injects a <script> tag
// referencing https://build.chipp.ai/i/beacon.js right before </head> on
// every HTML response, ONLY when chipp-insights.json (committed to the
// repo root by the Alchemist platform at generation time) carries a
// minted telemetryPublicKey. Complete no-op otherwise -- most template
// checkouts have no such file. Registered after compress()/
// secureHeaders()/timing() (mirrors demoBannerMiddleware's ordering
// below) so the body it rewrites is still uncompressed at this point.
// See src/api/middleware/chipp-insights.ts.
app.use("*", chippInsightsMiddleware);

// DEMO_MODE noindex guard -- X-Robots-Tag on every response, no-op when
// DEMO_MODE is unset. See src/api/middleware/demo-noindex.ts.
app.use("*", demoNoindexHeaderMiddleware);

// DEMO_MODE robots.txt -- disallow-all when DEMO_MODE=1, otherwise falls
// through untouched to whatever would have served this path before.
app.get("/robots.txt", demoRobotsTxtRoute);

// DEMO_MODE banner -- injects a server-rendered, session-dismissable
// banner into every HTML response. Complete no-op when DEMO_MODE is
// off. Registered after compress()/secureHeaders()/timing() (all
// earlier in this file, so they wrap OUTSIDE this middleware) so the
// body it rewrites is still uncompressed at this point, and any later
// compression sees the final, banner-injected body. See
// src/api/middleware/demo-banner.ts.
app.use("*", demoBannerMiddleware);

// DEMO_MODE banner dismissal -- sets the session cookie and redirects
// back. Falls through untouched when DEMO_MODE is off.
app.get(DEMO_BANNER_DISMISS_PATH, demoBannerDismissRoute);

// DEMO_MODE public landing page -- the base template's SPA is
// auth-gated, so a visitor hitting the bare `/` with no account would
// otherwise see nothing but a login form. Replaces the EXACT `/` path
// with a read-only page describing the template when DEMO_MODE=1;
// falls through to the normal SPA static fallback otherwise. The SPA
// itself stays reachable at `/index.html` either way. See
// src/api/routes/demo-landing.ts.
app.get("/", demoLandingRoute);

// Request-timing middleware — emits one NDJSON log line per request
// via the platform logger so Loki/Grafana can alert on error rate +
// p95 latency degradation. Mounted AFTER the body-touching middleware
// (CORS / secureHeaders / compress / timing) so it sees the final
// status the client receives, not the pre-mutation one.
app.use("*", requestTimingMiddleware);

// Recent-activity middleware — populates the in-memory ring buffers
// (src/lib/dev-activity.ts) consumed by /api/dev/app-state and the
// in-browser DevPanel. Gated on the FAIL-CLOSED dev flag (see
// lib/dev-mode.ts) so the ring buffer never accumulates customer-facing
// traffic unless dev routes are explicitly enabled. Matches the gate on
// the dev-routes router that EXPOSES this data.
if (devRoutesEnabled()) {
  app.use("*", recentActivityMiddleware);
}

// Platform verification sessions are read-only app-wide: any
// state-changing request carrying one gets 403, whatever the route. Mounted
// before every route so no handler (or recipe router) can forget it. See
// src/api/routes/auth/verification-session.ts.
app.use("*", verificationReadOnlyGuard);

// Every API route requires sign-in unless it is marked public:
// `publicRoute("<reason>")` as the route's first middleware. The template's
// own API surfaces do their own checks and are listed in
// TEMPLATE_API_PREFIXES. Mounted before every route, so a new route is
// protected even when its author forgot requireAuth. Chipp's build checks
// the same rule (`deno task conformance`, "Route access"). See
// src/api/middleware/route-access.ts.
app.use("/api/*", apiAuthByDefault);

// ── Routes ──

// Health checks (no auth required)
app.route("/", healthRoutes);

// API routes
app.route("/api/auth", authRoutes);
app.route("/api/org", orgRoutes);
app.route("/api/billing", billingRoutes);
app.route("/api/chipp-payments", chippPaymentsRoutes);

// In-app docs section + semantic search. Auth-required (docs are
// internal). Content is static (the registry); search is served from
// the boot-built index (src/services/docs/). See docs/in-app/.
app.route("/api/docs", docsRoutes);

// File storage (tenant-isolated via R2_KEY_PREFIX, see
// src/services/storage.service.ts). Auth-required. Provides
// presigned upload + download URLs so the browser can talk to the
// store directly without proxying file bytes through this server.
app.route("/api/files", fileRoutes);

// Local storage driver object routes. PUBLIC by design: these are the
// local stand-in for a presigned R2 URL, and a presigned URL carries no
// cookie -- the HMAC signature in the query string IS the credential.
// The whole router 404s when R2 is configured, because nothing points
// here then. See src/api/routes/storage-local/index.ts.
app.route("/api/storage/local", storageLocalRoutes);

// Spreadsheet import wizard. Auth-required; each import declares its
// own capability (app.write by default) and every route checks it. The
// definitions list is a menu and marks what THIS caller may run. See
// src/services/import/definitions.ts.
app.route("/api/imports", importRoutes);

// Invite acceptance (public preview + auth-required accept). NOT
// nested under /api/org because invitees aren't bound to an org yet
// when they hit these endpoints. See src/api/routes/invite/index.ts.
app.route("/api/invite", inviteRoutes);

// Inbound-email ingestion (Postmark webhook -> durable capture). Token-
// gated (INGEST_EMAIL_TOKEN, fail-closed), NOT session auth -- the caller
// is Postmark. Dormant until the token is configured. See
// src/api/routes/ingest-email/index.ts.
app.route("/api/ingest/email", ingestEmailRoutes);

// Event inbox (platform and external relays -> the durable event log).
// HMAC-gated (EVENTS_INBOX_SECRET, fail-closed), NOT session auth: the
// caller is the platform or a relay. Dormant until the secret is
// configured. See src/api/routes/events/index.ts.
app.route("/api/events", eventsRoutes);

// Platform member sync: the Chipp platform keeps the people who hold a role
// on the Chipp project in step with this app's users. HMAC-signed, 404 until
// the platform injects ALCH_MEMBER_SYNC_SECRET. See
// src/api/routes/platform/member-sync.ts.
app.route("/api/platform", platformMemberSyncRoutes);

// What the Settings "AI assistants" panel needs: is the MCP server on, and
// its URL. See src/api/routes/assistants/index.ts.
app.route("/api/assistants", assistantsRoutes);

// Inbound-email dashboard reads (auth-required, org-scoped). See
// src/api/routes/inbound-emails/index.ts.
app.route("/api/inbound-emails", inboundEmailRoutes);

// OUTBOUND email admin surface -- kind list, in-browser preview, test
// send, and the org/personal communications toggles. Auth-required;
// writes are admin-gated. See src/api/routes/email/index.ts.
app.route("/api/email", emailRoutes);

// Mailing lists: contacts, campaigns (newsletters), readiness. Admin-gated
// (email.broadcast). A campaign never sends from the shared platform
// sender. See src/services/mailing/index.ts.
app.route("/api/mailing", mailingRoutes);

// One-click unsubscribe (RFC 8058). PUBLIC: the signed token is the
// credential. GET shows a button, only POST unsubscribes. See
// src/api/routes/unsubscribe/index.ts.
app.route("/api/unsubscribe", unsubscribeRoutes);

// Provider bounce/complaint feedback. Bearer EMAIL_FEEDBACK_TOKEN, fail
// closed; dormant until the platform forwards provider events. See
// src/api/routes/email-feedback/index.ts.
app.route("/api/email-feedback", emailFeedbackRoutes);

// Landing site forms (form sections in landing/src/content/pages/): public
// POST /api/site-forms/:name, stored in site_form_submissions, owner emailed
// through the outbox. Unknown form names answer 404.
app.route("/api/site-forms", siteFormsRoutes);

// End-user portal lane. Claim is public (the emailed token IS the
// credential); reads are self-scoped; issuing and revoking links are
// admin-gated. Admins arrive by invite, end users NEVER do. See
// src/api/routes/portal/index.ts.
app.route("/api/portal", portalRoutes);

// Embedded Chipp agent tools (MCP over JSON-RPC). Server to server: bearer
// agent token only (never the session cookie), no CORS, rate-limited per
// user. Tools live in src/services/agent-tools/. See
// src/api/routes/agent-mcp/index.ts.
app.route(AGENT_MCP_PATH, agentMcpRoutes);

// Realtime / WebSocket. Auth via short-lived ws-token (issued from
// GET /api/auth/ws-token). The baseline route echoes messages so
// customers can replace the on-message branch with their own
// dispatch (chat, presence, live cursors).
app.route("/api/realtime", realtimeRoutes);

// Dev-only routes (instant login + DB seeding for agent verification).
// The whole router self-404s in production via its own middleware, so
// it's safe to register unconditionally — the routes simply don't
// exist when NODE_ENV=production. See src/api/routes/dev/index.ts.
app.route("/api/dev", devRoutes);

// Observability collector — receives batched client breadcrumbs and
// writes to the unified .scratch/logs/observability.jsonl stream.
// Dev-only by virtue of recordClientEvents being a no-op in prod,
// but the route mount stays unconditional so a misconfigured
// NODE_ENV doesn't break the SPA's breadcrumb POSTs with 404s. See
// src/observability/envelope.ts.
app.route("/api/_observability", observabilityRoutes);

// Built-in API and MCP features, OFF until the project turns them on
// (ALCHEMIST_FEATURE_API / ALCHEMIST_FEATURE_MCP, src/lib/features.ts).
// While off, every route they own answers 404. Each router gates only the
// exact paths it owns (/api/api-keys and /api/v1 for the API; /api/mcp and
// the /.well-known/oauth-* documents for MCP), so the /api mount never
// shadows another route. OAuth discovery is a separate router because RFC
// 8414/9728 put it at the origin root, not under /api/mcp.
app.route("/api", headlessApiRouter);
app.route("/api/mcp", mcpProtocolRouter);
app.route("/api/mcp/", mcpProtocolRouter);
app.route("/.well-known", mcpWellKnownRouter);

// command-center-dashboard-data previously touched THIS
// FILE directly, so every command-center project's real entrypoint was
// replaced wholesale by that pack's two-line route registration -- no
// auth, no billing, no docs routes, no static SPA serving. Fixed the same
// way as the headless stubs above: a dedicated stub the pack's overlay
// replaces instead. The path is unique to command-center, so the empty
// base router is inert for every other recipe. See
// src/services/dashboard/command-center-router.ts.
app.route("/api/dashboard/command-center", commandCenterDashboardRouter);

// Client Tickets Portal feature stub: an empty router, inert until a builder
// turns the portal on. The client-tickets-portal pack replaces the stub FILE
// (src/services/client-tickets-portal/router.ts) with the owner-only ticket
// queue and ledger summary, and restores it when the portal is turned off.
// Its SPA half is web/src/features/client-tickets-portal.ts.
app.route("/api/tickets-and-billing", clientTicketsPortalRouter);

// Support page feature stub: an empty router, inert (404) until a builder
// turns on "Support page for app users". The app-support pack replaces the
// stub FILE (src/services/support/router.ts) with the end-user support API
// (file a request, list my own requests), and restores it when the feature
// is turned off. Its SPA half is web/src/features/support.ts.
app.route("/api/support", supportRouter);

// embedded-chipp-agent feature stub: an empty router, inert until a builder
// turns the embedded Chipp agent on. The pack replaces the stub FILE
// (src/services/embedded-agent/router.ts) with the chat session proxy. The
// path is unique to that feature.
app.route("/api/embedded-agent", embeddedAgentRouter);

// Agency CMS stub: an empty router at the site root, inert until the CMS is
// turned on. The cms-admin-shell pack replaces the stub FILE
// (src/services/cms/router.ts) with the CMS API at /api/cms and the public
// client sites (by Host header, or at /_sites/<slug>/). Mounted before the
// landing-page stub so a client site's Host wins over a marketing page.
app.route("/", cmsRouter);

// landing-page recipe stub: an empty router at the site root, so it is inert
// for every other recipe. The marketing-site-scaffold pack replaces the stub
// FILE (src/services/landing-page/router.ts) with the public marketing page,
// /sitemap.xml, /robots.txt and POST /api/leads. Mounted after the API
// routes and before the SPA fallback, so it owns `/` only in landing-page
// projects. In DEMO_MODE the demo landing route above still wins `/`.
app.route("/", landingPageRouter);

// Storefront SSR kernel: public server-rendered pages. The router mounts
// every src/services/storefront/*.routes.ts at boot; the base ships none, so
// it is empty and inert for every recipe that does not add one. The
// storefront recipes (agent-storefront, commerce-storefront) add the landing
// page at "/", the SPA at /admin, product pages, cart and checkout. Mounted
// after the API routes and before the SPA fallback, like the landing-page
// stub above. See .claude/rules/ssr.md.
app.route("/", storefrontRouter);

// ── SPA at its prefix ──
// The signed-in SPA lives at APP_BASE_PATH ("/app", src/config/site.ts).
// Hash routes work unchanged: /app/#/settings. Vite `base` stays "/", so the
// shell's /assets/... URLs resolve through the static handler below.
if (APP_BASE_PATH) {
  app.get(APP_BASE_PATH, serveSpaShell);
  app.get(`${APP_BASE_PATH}/*`, serveSpaShell);
}

// ── Landing site ──
// The static Astro build in landing/dist owns "/" and the marketing pages
// (src/lib/landing-site.ts). It answers only files that exist there, never
// /api/*, /index.html or the SPA prefix, so everything else falls through
// to the SPA below exactly as before. When landing/dist is not built (local
// dev, an older image) this is skipped and "/" serves the SPA as it always did.
const landingSite = landingSiteMiddleware();
if (landingSite) app.use("/*", landingSite);

// ── Site redirects ──
// chipp/redirects.json (a migrated site's old URLs). After every app route
// and the landing site, before the SPA fallback: a redirect applies only
// when nothing else serves the path (src/lib/site-redirects.ts).
const siteRedirects = siteRedirectsMiddleware();
if (siteRedirects) app.use("/*", siteRedirects);

// ── Static SPA ──
// Serves the Svelte frontend built in the Dockerfile's web-builder stage
// (output goes to web/dist/). Mounted AFTER the API routes so /api/*
// requests still hit their handlers, and BEFORE app.notFound so visiting
// the customer URL in a browser returns the SPA shell instead of the
// API's JSON 404 fallback.
//
// The SPA fallback (line 2 below) MUST exclude /api/* paths — Hono's
// serveStatic with `path:` matches every unmatched route, so without
// this gate it would intercept malformed API requests and return the
// SPA shell with a 200 status, swallowing real 4xx/5xx from API
// handlers. The first-line bare-asset serveStatic is already path-
// scoped (only matches when web/dist/<path> exists), so it's safe.
app.use("/*", serveStatic({ root: "./web/dist" }));
// A missing hashed build file (/assets/*, /_astro/*) is a 404 with no-store,
// never the shell: see src/lib/spa-fallback.ts.
app.use("/*", spaFallbackMiddleware());

// ── Global error handler ──

app.onError((err, c) => {
  // AppError subclasses carry their own status code
  if (err instanceof AppError) {
    return c.json(
      { error: err.message, code: err.code },
      err.statusCode,
    );
  }

  // The database connection went away (a platform database restart or
  // failover, Q233 2026-12-12; src/db/connection-loss.ts). Not a bug in this
  // app: answer 503 with Retry-After so clients retry, and warn instead of
  // error, so a few seconds of database restart does not open a
  // self-healing ticket per app. postgres.js reconnects on the next query.
  if (isDbConnectionLoss(err)) {
    noteDbConnectionLoss();
    c.set("dbConnectionLoss", true);
    log.warn("Request failed: database connection lost", {
      source: "app",
      feature: "db-connection-loss",
      path: c.req.path,
      method: c.req.method,
      requestId: c.get("requestId"),
    }, err);
    c.header("Retry-After", "2");
    return c.json(
      { error: "The database is briefly unavailable. Try again in a moment.", code: "DB_UNAVAILABLE" },
      503,
    );
  }

  // Unexpected errors. The requestId carries through every log on
  // this request and into the X-Request-Id response header, so
  // operators (and the autonomous self-healing pipeline) can trace
  // a 500 a user reports back to the exact server-side stack trace.
  log.error("Unhandled error", {
    source: "app",
    feature: "unhandled-error",
    path: c.req.path,
    method: c.req.method,
    requestId: c.get("requestId"),
  }, err);

  return c.json(
    { error: "Internal server error", code: "INTERNAL_ERROR" },
    500,
  );
});

// ── 404 handler ──

app.notFound((c) => {
  return c.json({ error: "Not found", code: "NOT_FOUND" }, 404);
});

export { app };
export type { AppEnv };
