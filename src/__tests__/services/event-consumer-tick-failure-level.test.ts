/**
 * A failed event-consumer tick is retried on the next poll, so one DB
 * timeout logs a warning. Only a run of failures logs an error and trips
 * the level=error alert.
 */

import { assertEquals } from "@std/assert";
import { TICK_FAILURE_ERROR_THRESHOLD, tickFailureLogLevel } from "@/jobs/event-consumer.ts";

Deno.test("an isolated tick failure is a warning", () => {
  assertEquals(tickFailureLogLevel(1), "warn");
  assertEquals(tickFailureLogLevel(TICK_FAILURE_ERROR_THRESHOLD - 1), "warn");
});

Deno.test("a run of tick failures is an error", () => {
  assertEquals(tickFailureLogLevel(TICK_FAILURE_ERROR_THRESHOLD), "error");
  assertEquals(tickFailureLogLevel(TICK_FAILURE_ERROR_THRESHOLD + 10), "error");
});
