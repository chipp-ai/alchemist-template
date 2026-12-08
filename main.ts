/**
 * Entry Point
 *
 * Starts the Hono server, connects to database, and handles graceful shutdown.
 */

import { app } from "./app.ts";
import { closeDatabase, initDatabase } from "@/db/client.ts";
import { migrateOnDevBoot } from "@/lib/dev-migrate.ts";
import { reindexDocs } from "@/services/docs/reindex.ts";
import { startInboundEmailReaper, stopInboundEmailReaper } from "@/jobs/inbound-email-reaper.ts";
import { startDemoReseedLoop, stopDemoReseedLoop } from "@/jobs/demo-reseed-loop.ts";
import { startExpirationDigestJob, stopExpirationDigestJob } from "@/jobs/expiration-digest.ts";
import { startEventConsumer, stopEventConsumer } from "@/jobs/event-consumer.ts";
import { registerEventHandlers } from "@/events/handlers.ts";
import { jobsEnabled, startJobRunner, stopJobRunner } from "@/jobs/index.ts";
import { log } from "@/lib/logger.ts";
import { assertNoLiveStripeKeyInDemoMode } from "@/lib/stripe.ts";
import { isDemoMode } from "@/config/demo-mode.ts";
import { getWorkerRole, roleRunsBackgroundWork } from "@/lib/worker-role.ts";
import { registerPeopleImport } from "@/services/import/examples/people.ts";
import { registerContactsImport } from "@/services/mailing/contacts.service.ts";
import { getEnv } from "@/lib/env.ts";
import { installProcessErrorHandlers } from "@/lib/process-errors.ts";

// First, so a failure anywhere below leaves a structured level=error line.
installProcessErrorHandlers();

const port = parseInt(getEnv("PORT") ?? "8000");
const nodeEnv = getEnv("NODE_ENV") ?? "development";
const version = getEnv("GIT_SHA")?.slice(0, 7) ?? "dev";

// ── DEMO_MODE boot guard ──
// Refuse to start if this public demo could charge real money via a
// live-mode Stripe key. Fatal by design -- unlike every other boot step
// in this file, this one is NOT best-effort, because the failure mode it
// prevents is real charges.
if (isDemoMode()) {
  log.info("DEMO_MODE=1 -- running as a public demo deployment", { source: "startup" });
  try {
    assertNoLiveStripeKeyInDemoMode();
  } catch (err) {
    log.error("Refusing to start: live Stripe key detected under DEMO_MODE", {
      source: "startup",
    }, err as Error);
    Deno.exit(1);
  }
}

// ── Import definitions ──
// Every spreadsheet import this app offers registers here, before the
// server starts, because the wizard's routes read the registry on the
// first request. Registration is pure bookkeeping: no DB, no network,
// nothing that can fail at boot.
//
// Add yours next to this line. `registerPeopleImport()` is the WORKED
// EXAMPLE (src/services/import/examples/people.ts) -- copy that file for
// your own import, then delete it and this call.
registerPeopleImport();
// The mailing-list contacts import (attestation + list hygiene built in).
// Keep it: it is how a newsletter list gets in safely. See
// src/services/mailing/contacts.service.ts.
registerContactsImport();

// ── Event handlers ──
// Every "when X happens, do Y" handler registers here, before the
// consumer starts, because the consumer syncs event_subscriptions from
// the registry on its first tick. Pure bookkeeping, nothing can fail.
// See src/events/handlers.ts.
registerEventHandlers();

// ── Database connection ──

// Dev only: a migration added since the preview started applies on this
// restart (src/lib/dev-migrate.ts). Production migrates in the image CMD.
await migrateOnDevBoot();

try {
  await initDatabase();
} catch (_err) {
  log.error("Failed to connect to database on startup", {
    source: "startup",
  }, _err);
  // Continue running -- health endpoint will report degraded
}

// ── Role split (WORKER_ROLE) ──
// When the project declares a `worker:` block in .alchemist/deployment.yaml the
// platform runs this SAME image as two pods: `api` (serves traffic) and
// `worker` (runs background work). Every periodic loop below must run in
// exactly one of them or each tick happens twice -- the inbound-email reaper
// claims rows safely, so a duplicate tick does not corrupt data, but it does
// re-pay for the LLM extraction every time.
//
// Resolves to "all" (runs everything) when WORKER_ROLE is absent, which is the
// single-pod default and the majority of deployments. HTTP is NOT gated: both
// roles serve, because the worker pod has its own readiness probe.
const workerRole = getWorkerRole();
const runsBackgroundWork = roleRunsBackgroundWork();
log.info("Worker role resolved", {
  source: "startup",
  workerRole,
  runsBackgroundWork,
});

// ── In-app docs search index ──
// Reindex the docs corpus once at boot (re-embeds only changed chunks).
// Fire-and-forget + non-fatal: a reindex failure must never block serving,
// and we don't delay accepting traffic on the embedding round-trip.
if (runsBackgroundWork) {
  reindexDocs()
    .then((r) => log.info("docs index ready", { source: "startup", ...r }))
    .catch((err) => log.warn("docs reindex skipped (non-fatal)", { source: "startup" }, err));
}

// ── Inbound-email extraction reaper ──
// Fire-and-forget background drain of captured inbound_email rows.
// Dormant unless DB + LLM proxy are configured AND an extraction profile
// is registered; never throws at boot. Stopped in shutdown() BEFORE
// closeDatabase() so no tick races the pool teardown.
if (runsBackgroundWork) {
  try {
    startInboundEmailReaper();
  } catch (err) {
    log.warn("inbound-email reaper failed to start (non-fatal)", { source: "startup" }, err);
  }
}

// ── Demo nightly re-seed loop ──
// Fire-and-forget background re-seed of the DEMO_MODE demo content.
// Dormant unless DEMO_MODE=1 AND the database is configured; never throws
// at boot. Stopped in shutdown() BEFORE closeDatabase() so no tick races
// the pool teardown.
if (runsBackgroundWork) {
  try {
    startDemoReseedLoop();
  } catch (err) {
    log.warn("demo reseed loop failed to start (non-fatal)", { source: "startup" }, err);
  }
}

// ── Expiring-records digest (scheduled-alert scaffold) ──
// Fire-and-forget periodic "these records expire soon" digest. Dormant
// unless an app registers an expiring-records provider (see
// src/services/expiration-digest.ts); never throws at boot. Stopped in
// shutdown() BEFORE closeDatabase() so no tick races the pool teardown.
if (runsBackgroundWork) {
  try {
    startExpirationDigestJob();
  } catch (err) {
    log.warn("expiration digest job failed to start (non-fatal)", { source: "startup" }, err);
  }
}

// ── Event consumer ──
// Fire-and-forget loop that claims event_deliveries and runs handlers
// and outbound webhooks. Syncs the subscription registry first, then
// polls and listens for Redis nudges. Dormant without a database; never
// throws at boot. Stopped (and awaited) in shutdown() BEFORE
// closeDatabase() so an in-flight batch can still write its outcomes.
if (runsBackgroundWork) {
  try {
    startEventConsumer();
  } catch (err) {
    log.warn("event consumer failed to start (non-fatal)", { source: "startup" }, err);
  }
}

// ── Job runner: scheduled jobs + email outbox ──
// Every tick runs due scheduled_jobs (cron handlers, see src/jobs/) and
// then delivers due email_outbox rows. Row claims are FOR UPDATE SKIP
// LOCKED, so several pods never double-run; there is no leader. Dormant
// without a database or with JOBS_ENABLED=0; never throws at boot. Stopped
// (and awaited) in shutdown() BEFORE closeDatabase() so an in-flight tick
// can still write its outcomes.
if (runsBackgroundWork) {
  try {
    if (jobsEnabled()) startJobRunner();
    else log.info("Job runner disabled by JOBS_ENABLED", { source: "startup" });
  } catch (err) {
    log.warn("job runner failed to start (non-fatal)", { source: "startup" }, err);
  }
}

// ── Start server ──

log.info("Server starting", {
  source: "startup",
  port,
  nodeEnv,
  version,
});

const server = Deno.serve({ port }, app.fetch);

// ── Graceful shutdown ──

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;

  log.info(`Received ${signal}, starting graceful shutdown`, {
    source: "shutdown",
    signal,
  });

  try {
    // Stop accepting new connections
    await server.shutdown();
    log.info("HTTP server drained", { source: "shutdown" });
  } catch (err) {
    log.warn("Error draining HTTP server", { source: "shutdown" }, err);
  }

  // Stop the background reaper BEFORE closing the database so no tick
  // races the pool teardown.
  try {
    stopInboundEmailReaper();
  } catch (err) {
    log.warn("Error stopping inbound-email reaper", { source: "shutdown" }, err);
  }

  try {
    stopDemoReseedLoop();
  } catch (err) {
    log.warn("Error stopping demo reseed loop", { source: "shutdown" }, err);
  }

  try {
    stopExpirationDigestJob();
  } catch (err) {
    log.warn("Error stopping expiration digest job", { source: "shutdown" }, err);
  }

  // Awaited: the tick in flight must write its outcomes before the pool
  // is torn down, or its rows stay `running` and are re-run as
  // duplicates by the stale reaper ten minutes later.
  try {
    await stopEventConsumer();
  } catch (err) {
    log.warn("Error stopping event consumer", { source: "shutdown" }, err);
  }

  try {
    await stopJobRunner();
  } catch (err) {
    log.warn("Error stopping job runner", { source: "shutdown" }, err);
  }

  try {
    await closeDatabase();
  } catch (err) {
    log.warn("Error closing database", { source: "shutdown" }, err);
  }

  log.info("Shutdown complete", { source: "shutdown" });
}

Deno.addSignalListener("SIGTERM", () => shutdown("SIGTERM"));
Deno.addSignalListener("SIGINT", () => shutdown("SIGINT"));
