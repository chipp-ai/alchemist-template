/**
 * Process-wide error handlers for production.
 *
 * Without them an unhandled promise rejection (for example a database driver
 * rejection nobody awaited) printed Deno's plain-text "Uncaught (in promise)"
 * and the process exited. That line is not JSON, so Loki gives it no `level`
 * label, and the platform's self-healing error sweep, which reads only
 * `level="error"` lines, never saw it. Only the crash-loop alert did.
 *
 * Here both events first write one structured `log.error` line
 * (`source: "process"`), so the sweep can open a ticket with the stack.
 *
 *   - unhandledrejection: logged, then the process keeps serving
 *     (preventDefault). A stray rejection must not take every in-flight
 *     request down with it.
 *   - error (an uncaught exception): logged, then Deno's default fatal exit
 *     still runs. State after a thrown exception is unknown; a restart is
 *     the safe answer.
 *
 * A lost database connection is the exception to both (Q233, 2026-12-12):
 * postgres.js raises an unowned rejection or a throw from a closed socket
 * when the database restarts (src/db/connection-loss.ts). That is a warn,
 * the process keeps serving, and postgres.js reconnects on the next query.
 * A crash there took 163 apps down for 30 s on an 8 s database restart. The
 * platform runtime's guard usually handles these first (defaultPrevented);
 * then nothing more is logged here.
 *
 * Production only: in the test runner its own reporting must see these, and
 * src/db/client.ts installs a narrow test-teardown filter there. Never put
 * request data here: the logger records the error message and stack only.
 */
import { log } from "@/lib/logger.ts";
import { getEnv } from "@/lib/env.ts";
import { isDbConnectionLoss, noteDbConnectionLoss } from "@/db/connection-loss.ts";

/** Handle a lost database connection: note it, warn, keep serving. */
function absorbConnectionLoss(event: Event, err: unknown, kind: string): boolean {
  if (!isDbConnectionLoss(err)) return false;
  noteDbConnectionLoss();
  event.preventDefault();
  log.warn("Database connection lost; reconnecting on the next query", {
    source: "db",
    feature: "connection-loss",
    kind,
  }, err);
  return true;
}

let installed = false;

export function installProcessErrorHandlers(): void {
  if (installed || getEnv("NODE_ENV") !== "production") return;
  installed = true;

  globalThis.addEventListener("unhandledrejection", (event) => {
    if (event.defaultPrevented) return;
    if (absorbConnectionLoss(event, event.reason, "rejection")) return;
    log.error("Unhandled promise rejection", { source: "process", feature: "unhandled-rejection" }, event.reason);
    event.preventDefault();
  });

  globalThis.addEventListener("error", (event) => {
    if (event.defaultPrevented) return;
    if (absorbConnectionLoss(event, event.error, "exception")) return;
    log.error("Uncaught error", { source: "process", feature: "uncaught-error" }, event.error ?? event.message);
  });
}
