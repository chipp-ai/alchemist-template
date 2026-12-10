/**
 * WORKER_ROLE resolution + the background-work gate.
 *
 * The platform can run this image as TWO pods when the project declares a
 * `worker:` block in `.alchemist/deployment.yaml`: `WORKER_ROLE=api` serves
 * traffic, `WORKER_ROLE=worker` runs background work. Without gating, every
 * periodic loop runs in BOTH pods.
 *
 * The load-bearing case is the DEFAULT. An absent WORKER_ROLE must run
 * background work, because a project that never declared a worker runs a
 * single pod with no such env var and must keep doing its work. Defaulting to
 * "api" would silently stop every loop with nothing erroring -- the failure
 * mode is invisible.
 *
 * Concrete cost of getting the gate wrong, in this template specifically: the
 * inbound-email reaper claims rows safely, so a duplicate tick does not
 * corrupt data, but it re-pays for the LLM extraction on every tick, in every
 * extra pod, forever. `reindexDocs()` re-embeds changed chunks at boot, so a
 * second pod pays for the same embeddings again.
 */

import { assertEquals } from "@std/assert";
import { getWorkerRole, roleRunsBackgroundWork } from "@/lib/worker-role.ts";
import { __deleteEnvForTest, __setEnvForTest, getEnv } from "@/lib/env.ts";

function withRole<T>(value: string | undefined, fn: () => T): T {
  const prev = getEnv("WORKER_ROLE");
  if (value === undefined) __deleteEnvForTest("WORKER_ROLE");
  else __setEnvForTest("WORKER_ROLE", value);
  try {
    return fn();
  } finally {
    if (prev === undefined) __deleteEnvForTest("WORKER_ROLE");
    else __setEnvForTest("WORKER_ROLE", prev);
  }
}

Deno.test("absent WORKER_ROLE runs background work (fail-open default)", () => {
  withRole(undefined, () => {
    assertEquals(getWorkerRole(), "all");
    assertEquals(roleRunsBackgroundWork(), true);
  });
});

Deno.test("api role does NOT run background work", () => {
  withRole("api", () => {
    assertEquals(getWorkerRole(), "api");
    assertEquals(roleRunsBackgroundWork(), false);
  });
});

Deno.test("worker role runs background work", () => {
  withRole("worker", () => {
    assertEquals(getWorkerRole(), "worker");
    assertEquals(roleRunsBackgroundWork(), true);
  });
});

Deno.test("whitespace and case are tolerated", () => {
  withRole("  API  ", () => assertEquals(getWorkerRole(), "api"));
  withRole("Worker", () => assertEquals(getWorkerRole(), "worker"));
});

Deno.test("a typo or empty value falls back to running background work", () => {
  // Fail OPEN: a misspelled role must never be the reason a deployment
  // silently stops draining its queue. Only an exact "api" suppresses work.
  for (const bad of ["", "   ", "apii", "API_POD", "wrker", "none", "false"]) {
    withRole(bad, () => {
      assertEquals(getWorkerRole(), "all", `"${bad}" should resolve to all`);
      assertEquals(roleRunsBackgroundWork(), true, `"${bad}" should run work`);
    });
  }
});
