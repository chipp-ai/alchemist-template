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
 * Production only: in the test runner its own reporting must see these, and
 * src/db/client.ts installs a narrow test-teardown filter there. Never put
 * request data here: the logger records the error message and stack only.
 */
import { log } from "@/lib/logger.ts";
import { getEnv } from "@/lib/env.ts";

let installed = false;

export function installProcessErrorHandlers(): void {
  if (installed || getEnv("NODE_ENV") !== "production") return;
  installed = true;

  globalThis.addEventListener("unhandledrejection", (event) => {
    log.error("Unhandled promise rejection", { source: "process", feature: "unhandled-rejection" }, event.reason);
    event.preventDefault();
  });

  globalThis.addEventListener("error", (event) => {
    log.error("Uncaught error", { source: "process", feature: "uncaught-error" }, event.error ?? event.message);
  });
}
