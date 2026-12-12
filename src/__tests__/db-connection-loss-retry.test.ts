/**
 * Data integrity of withTimeout's retry on a lost database connection
 * (src/db/client.ts, Q233). The retry exists so a database restart does not
 * fail work that never ran; it must NEVER run the caller's work a second
 * time once that work has started, because a statement may already have
 * committed (a double insert, a double charge).
 *
 * The test kills the transaction's own server connection from inside the
 * caller's work (pg_terminate_backend on its own pid), which is exactly a
 * socket dropped mid-work, then checks the work ran once and the caller got
 * an error. The error is either the connection loss or withTimeout's own
 * timeout: Kysely's ROLLBACK goes to the dead socket, and postgres.js never
 * settles that write (the closed-socket `nextWrite` throw), so the
 * wall-clock race is what ends the call.
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { sql as kyselySql } from "kysely";
import { isDatabaseConfigured, withTimeout } from "@/db/client.ts";
import { isDbConnectionLoss } from "@/db/connection-loss.ts";

Deno.test({
  name: "withTimeout never re-runs work whose connection dropped after it started",
  ignore: !isDatabaseConfigured(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    let runs = 0;
    const err = await assertRejects(() =>
      withTimeout(2_000, async (trx) => {
        runs++;
        await kyselySql`SELECT pg_terminate_backend(pg_backend_pid())`.execute(trx);
      })
    );
    assertEquals(runs, 1);
    assert(
      isDbConnectionLoss(err) || String(err).includes("DB operation timed out"),
      `expected a connection-loss or timeout error, got: ${String(err)}`,
    );
  },
});

Deno.test({
  name: "withTimeout works again on the next call after a dropped connection",
  ignore: !isDatabaseConfigured(),
  sanitizeOps: false,
  sanitizeResources: false,
  fn: async () => {
    const result = await withTimeout(5_000, async (trx) => {
      const r = await kyselySql<{ one: number }>`SELECT 1 AS one`.execute(trx);
      return r.rows[0].one;
    });
    assertEquals(result, 1);
  },
});
