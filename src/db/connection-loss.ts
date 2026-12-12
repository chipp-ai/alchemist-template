/**
 * "The database connection went away": one definition for the whole app.
 *
 * Incident (Chipp Q233, 2026-12-12): the shared customers Postgres restarted
 * and was down about 8 s. pgbouncer closed every client socket, then answered
 * `server_login_retry` while the server came back. postgres.js 3.4.8 rejected
 * a promise nobody held (`write CONNECTION_CLOSED ...`, connection.js
 * `Socket.closed`) or threw from a buffered write on the closed socket
 * (`Cannot read properties of null (reading 'write')`, deno#29262). Deno
 * exits on both, so 163 apps restarted and answered 502 for about 30 s.
 *
 * postgres.js has already dropped the connection when it raises these, and
 * the next query opens a new one, so the process must keep serving. Used by:
 *   - src/lib/process-errors.ts: such an error is a warn, never a crash.
 *   - src/db/client.ts withTimeout: a short retry when the query never ran.
 *   - src/api/routes/health: a cached "ok" is dropped after a loss, so
 *     /health tells the truth during an outage.
 *
 * The platform runtime has the same guard (Chipp repo,
 * alchemist-infra/customer-runtime/app-main.ts) in front of main.ts; this
 * copy keeps the app safe on its own (local dev, an older base image) and
 * keeps the classification next to the code that retries.
 */

/** postgres.js connection error codes (src/errors.js `Errors.connection`). */
const POSTGRES_JS_CONNECTION_CODES = new Set([
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "CONNECT_TIMEOUT",
]);

/** Socket errors that mean the peer went away, when raised inside postgres.js. */
const SOCKET_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT", "ENOTCONN"]);

/**
 * 57P01 admin_shutdown, 57P02 crash_shutdown, 57P03 cannot_connect_now, and
 * class 08 (connection exception; pgbouncer uses it for server_login_retry).
 */
function isConnectionSqlState(code: string): boolean {
  return code === "57P01" || code === "57P02" || code === "57P03" || code.startsWith("08");
}

function fromPostgresJs(stack: string): boolean {
  return /[\\/]postgres[\\/]\d+\.\d+\.\d+[\\/]src[\\/]/.test(stack);
}

function parts(
  err: unknown,
): { code: string; name: string; message: string; stack: string } | null {
  if (!err || typeof err !== "object") return null;
  const e = err as { code?: unknown; name?: unknown; message?: unknown; stack?: unknown };
  return {
    code: typeof e.code === "string" ? e.code : "",
    name: typeof e.name === "string" ? e.name : "",
    message: typeof e.message === "string" ? e.message : "",
    stack: typeof e.stack === "string" ? e.stack : "",
  };
}

/** True when postgres.js lost (or could not open) its database connection. */
export function isDbConnectionLoss(err: unknown): boolean {
  const p = parts(err);
  if (!p) return false;
  if (POSTGRES_JS_CONNECTION_CODES.has(p.code)) return true;
  if (p.name === "PostgresError") {
    return isConnectionSqlState(p.code) || p.message.includes("server_login_retry");
  }
  if (!fromPostgresJs(p.stack)) return false;
  if (SOCKET_CODES.has(p.code)) return true;
  return err instanceof TypeError &&
    (p.message.includes("reading 'write'") ||
      p.message.includes("May not write null values to stream"));
}

/**
 * True when the error happened while OPENING a connection, so no statement
 * reached the server and running it again cannot apply anything twice.
 * CONNECTION_CLOSED is NOT here: a statement may have run before the socket
 * dropped.
 */
export function isConnectPhaseFailure(err: unknown): boolean {
  const p = parts(err);
  if (!p) return false;
  if (p.code === "CONNECT_TIMEOUT" || p.code === "ECONNREFUSED") return true;
  if (p.name === "PostgresError") {
    return p.code === "57P03" || p.message.includes("server_login_retry") ||
      p.message.includes("the database system is starting up");
  }
  return false;
}

let lastLossAt = 0;

/** Record a connection loss (feeds the /health cache and log levels). */
export function noteDbConnectionLoss(now: number = Date.now()): void {
  lastLossAt = now;
}

/**
 * When the last connection loss was seen (ms since epoch; 0 = never).
 *
 * The platform runtime's guard handles an unowned postgres.js error before
 * this app's own handlers see it (it stops the event so an older template
 * does not log it as an error), so it records the time on
 * `globalThis.__alchemistDbConnectionLossAt` instead. Both count.
 */
export function lastDbConnectionLossAt(): number {
  const platform = (globalThis as { __alchemistDbConnectionLossAt?: unknown }).__alchemistDbConnectionLossAt;
  return Math.max(lastLossAt, typeof platform === "number" ? platform : 0);
}

/** How recent a connection loss must be to explain a database timeout. */
const LOSS_EXPLAINS_TIMEOUT_MS = 60_000;

/**
 * True when `err` is a lost connection, or a transient database failure
 * (a timeout, pool acquisition) within a minute of one. Background loops use
 * it to log a database restart as a warn. A timeout with no connection loss
 * near it is not explained by a restart and stays an error.
 */
export function isDuringDbConnectionLoss(
  err: unknown,
  isTransient: (e: unknown) => boolean,
  now: number = Date.now(),
): boolean {
  if (isDbConnectionLoss(err)) return true;
  const last = lastDbConnectionLossAt();
  return last > 0 && now - last < LOSS_EXPLAINS_TIMEOUT_MS && isTransient(err);
}
