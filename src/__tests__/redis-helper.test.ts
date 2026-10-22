/**
 * Tests for the shared-Redis helper's FAIL-OPEN contract. The test env
 * never sets REDIS_URL, so these pin the unconfigured/no-op branch --
 * the same branch production takes during a Redis outage. If a future
 * change makes any helper THROW (or block) without Redis, application
 * code written against the fail-open contract breaks in ways that only
 * surface during an outage; these tests catch it in CI instead.
 */

import { assert, assertEquals } from "@std/assert";
import {
  _resetRedisForTest,
  acquireApiSlot,
  acquireLock,
  acquireLockToken,
  cached,
  cacheDelete,
  cacheGet,
  cacheSet,
  idempotencyClaim,
  idempotencyRelease,
  isRedisConfigured,
  rateLimit,
  redisPublish,
  refreshLock,
  releaseLock,
} from "@/lib/redis.ts";
import { __deleteEnvForTest, __setEnvForTest, getEnv } from "@/lib/env.ts";

Deno.test("redis helpers: unconfigured env is a silent no-op", async () => {
  const saved = getEnv("REDIS_URL");
  try {
    __deleteEnvForTest("REDIS_URL");
    _resetRedisForTest();

    assertEquals(isRedisConfigured(), false);
    assertEquals(await cacheGet("some:key"), null);
    assertEquals(await cacheSet("some:key", { a: 1 }, 60), false);
    assertEquals(await cacheDelete("some:key"), false);
    // Locks + rate limits FAIL OPEN: the action proceeds.
    assertEquals(await acquireLock("job", 30), true);
    await releaseLock("job"); // must not throw
    const rl = await rateLimit("signup:1.2.3.4", {
      limit: 5,
      windowSeconds: 60,
    });
    assertEquals(rl.allowed, true);
    assertEquals(await redisPublish("events", { hello: true }), null);
    // The token form fails open with a token that is stored nowhere.
    const token = await acquireLockToken("job", 30);
    assert(typeof token === "string" && token.length > 0);
    assertEquals(await refreshLock("job", 30, token!), false);
    await releaseLock("job", token!); // must not throw
    // Outbound limiter, idempotency: the action proceeds.
    assertEquals(await acquireApiSlot("vendor", 1), true);
    assertEquals(await acquireApiSlot("vendor", 1), true);
    assertEquals(await idempotencyClaim("evt_1", 60), true);
    assertEquals(await idempotencyClaim("evt_1", 60), true);
    await idempotencyRelease("evt_1"); // must not throw
  } finally {
    if (saved !== undefined) __setEnvForTest("REDIS_URL", saved);
    _resetRedisForTest();
  }
});

Deno.test({
  name: "redis helpers: unreachable REDIS_URL fails open (bounded, no throw)",
  // The scenario under test IS an abandoned TCP dial (the helper's
  // connect timeout fires and the OS-level dial to the blackhole
  // address stays in flight past test end). The helper closes the
  // orphan if it ever lands; the sanitizer can't know that.
  sanitizeOps: false,
  sanitizeResources: false,
}, async () => {
  const saved = getEnv("REDIS_URL");
  try {
    // TEST-NET-1 address: connect attempts fail fast or time out at the
    // helper's 3s connect bound; every call after the first failure
    // short-circuits on the retry cooldown.
    __setEnvForTest("REDIS_URL", "redis://192.0.2.1:6379");
    _resetRedisForTest();

    assertEquals(isRedisConfigured(), true);
    const started = Date.now();
    assertEquals(await cacheGet("some:key"), null);
    const rl = await rateLimit("x", { limit: 1, windowSeconds: 1 });
    assert(rl.allowed);
    // First call pays at most the connect timeout; the second is a
    // cooldown short-circuit. Generous bound so slow CI never flakes.
    assert(Date.now() - started < 10_000);
  } finally {
    if (saved !== undefined) __setEnvForTest("REDIS_URL", saved);
    else __deleteEnvForTest("REDIS_URL");
    _resetRedisForTest();
  }
});

Deno.test("cached: without Redis it runs the loader, single-flight per process", async () => {
  const saved = getEnv("REDIS_URL");
  try {
    __deleteEnvForTest("REDIS_URL");
    _resetRedisForTest();
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loader = async () => {
      runs++;
      await gate;
      return { v: runs };
    };
    const a = cached("report:1", 60, loader);
    const b = cached("report:1", 60, loader);
    release();
    assertEquals(await a, { v: 1 });
    assertEquals(await b, { v: 1 });
    assertEquals(runs, 1, "concurrent calls share one loader run");
    // No Redis: the next call is a miss and runs the loader again.
    assertEquals(await cached("report:1", 60, loader), { v: 2 });
    // A loader error reaches the caller and does not stick.
    let threw = false;
    try {
      await cached("report:2", 60, () => Promise.reject(new Error("boom")));
    } catch {
      threw = true;
    }
    assert(threw);
    assertEquals(await cached("report:2", 60, () => Promise.resolve("ok")), "ok");
  } finally {
    if (saved !== undefined) __setEnvForTest("REDIS_URL", saved);
    _resetRedisForTest();
  }
});
