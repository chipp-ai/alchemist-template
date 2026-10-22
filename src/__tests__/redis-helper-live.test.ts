/**
 * Shared-Redis helpers against a real Redis (src/lib/redis.ts).
 *
 * These run only when REDIS_HELPER_TEST_URL points at a disposable Redis.
 * Use a user with the same ACL as production customer projects (no
 * @scripting, so no EVAL) to prove the helpers need no Lua, for example:
 *
 *   redis-server --port 16391 --save ""
 *   redis-cli -p 16391 ACL SETUSER cust reset on '>pw' '~customer-t:*' \
 *     resetchannels '&customer-t:*' -@all +@read +@write +@keyspace \
 *     +@transaction +@connection +@pubsub -keys -scan
 *   REDIS_HELPER_TEST_URL=redis://cust:pw@127.0.0.1:16391 deno test ...
 *
 * Keys go under `customer-t:<random>:`, so the ACL above allows them.
 */
import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { connect, type Redis } from "redis";
import {
  _heldLockTokenForTest,
  _resetRedisForTest,
  _setAfterGuardedReadForTest,
  acquireApiSlot,
  acquireLock,
  acquireLockToken,
  cached,
  cacheDelete,
  idempotencyClaim,
  idempotencyRelease,
  refreshLock,
  releaseLock,
} from "@/lib/redis.ts";
import { withJobLock } from "@/lib/job-lock.ts";
import { __deleteEnvForTest, __setEnvForTest, getEnv } from "@/lib/env.ts";

const redisUrl = getEnv("REDIS_HELPER_TEST_URL");

/** A second connection that stands in for a peer pod. */
async function rawClient(url: string): Promise<Redis> {
  const u = new URL(url);
  return await connect({
    hostname: u.hostname,
    port: u.port ? Number(u.port) : 6379,
    username: u.username || undefined,
    password: u.password || undefined,
  });
}

function live(name: string, fn: (ctx: { prefix: string; peer: Redis }) => Promise<void>) {
  Deno.test({
    name,
    ignore: !redisUrl,
    sanitizeResources: false,
    sanitizeOps: false,
    async fn() {
      const prevUrl = getEnv("REDIS_URL");
      const prevPrefix = getEnv("REDIS_KEY_PREFIX");
      const prefix = `customer-t:${crypto.randomUUID()}:`;
      __setEnvForTest("REDIS_URL", redisUrl!);
      __setEnvForTest("REDIS_KEY_PREFIX", prefix);
      _resetRedisForTest();
      const peer = await rawClient(redisUrl!);
      try {
        await fn({ prefix, peer });
      } finally {
        peer.close();
        _resetRedisForTest();
        if (prevUrl === undefined) __deleteEnvForTest("REDIS_URL");
        else __setEnvForTest("REDIS_URL", prevUrl);
        if (prevPrefix === undefined) __deleteEnvForTest("REDIS_KEY_PREFIX");
        else __setEnvForTest("REDIS_KEY_PREFIX", prevPrefix);
      }
    },
  });
}

live(
  "acquireLockToken: a second holder is refused; release needs the owner token",
  async ({ prefix, peer }) => {
    const token = await acquireLockToken("t1", 30);
    assert(typeof token === "string");
    assertEquals(await acquireLockToken("t1", 30), null);
    assertEquals(await peer.get(`${prefix}lock:t1`), token);

    await releaseLock("t1", "not-the-owner");
    assertEquals(await peer.get(`${prefix}lock:t1`), token, "a wrong token must not delete");

    await releaseLock("t1", token!);
    assertEquals(await peer.get(`${prefix}lock:t1`), null);
    assert((await acquireLockToken("t1", 30)) !== null);
  },
);

live(
  "releaseLock: a holder whose TTL lapsed cannot delete the peer's new lock",
  async ({ prefix, peer }) => {
    const stale = await acquireLockToken("t2", 1);
    assert(stale !== null);
    // The TTL lapses and a peer pod takes the lock.
    await new Promise((r) => setTimeout(r, 1_200));
    assertEquals(await peer.get(`${prefix}lock:t2`), null);
    assertEquals(await peer.set(`${prefix}lock:t2`, "peer-token", { ex: 30, mode: "NX" }), "OK");

    assertEquals(await refreshLock("t2", 30, stale!), false, "a stale holder must not extend");
    await releaseLock("t2", stale!);
    assertEquals(await peer.get(`${prefix}lock:t2`), "peer-token");
  },
);

live(
  "acquireLock (boolean form): release stays owner-checked through the remembered token",
  async ({ prefix, peer }) => {
    assertEquals(await acquireLock("t3", 30), true);
    const remembered = _heldLockTokenForTest("t3");
    assert(remembered !== undefined);
    // Simulate expiry and a peer's acquisition.
    await peer.del(`${prefix}lock:t3`);
    await peer.set(`${prefix}lock:t3`, "peer-token", { ex: 30 });
    await releaseLock("t3");
    assertEquals(await peer.get(`${prefix}lock:t3`), "peer-token");
    assertEquals(_heldLockTokenForTest("t3"), undefined);
  },
);

live("refreshLock: the owner extends its TTL", async ({ prefix, peer }) => {
  const token = await acquireLockToken("t4", 2);
  assert(token !== null);
  assertEquals(await refreshLock("t4", 120, token!), true);
  const ttl = await peer.ttl(`${prefix}lock:t4`);
  assert(ttl > 60, `ttl after refresh was ${ttl}`);
  await releaseLock("t4", token!);
});

live(
  "guarded lock ops: concurrent releases on the shared client each act on their own key only",
  async ({ prefix, peer }) => {
    const names = Array.from({ length: 20 }, (_, i) => `c${i}`);
    const tokens = await Promise.all(names.map((n) => acquireLockToken(n, 30)));
    // Every odd lock "expires" and a peer takes it.
    for (let i = 1; i < names.length; i += 2) {
      await peer.del(`${prefix}lock:${names[i]}`);
      await peer.set(`${prefix}lock:${names[i]}`, "peer-token", { ex: 30 });
    }
    await Promise.all(names.map((n, i) => releaseLock(n, tokens[i]!)));
    for (let i = 0; i < names.length; i++) {
      const value = await peer.get(`${prefix}lock:${names[i]}`);
      assertEquals(value, i % 2 === 0 ? null : "peer-token", `lock ${names[i]}`);
    }
  },
);

live(
  "withJobLock: a tick that outlived its TTL does not release the peer's lock",
  async ({ prefix, peer }) => {
    const outcome = await withJobLock("job", 30, async () => {
      await peer.del(`${prefix}lock:job`);
      await peer.set(`${prefix}lock:job`, "peer-token", { ex: 30 });
      return "done";
    });
    assertEquals(outcome, { ran: true, value: "done" });
    assertEquals(await peer.get(`${prefix}lock:job`), "peer-token");
  },
);

live(
  "cached: one loader run for concurrent calls, then a hit with a TTL",
  async ({ prefix, peer }) => {
    let runs = 0;
    const loader = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 50));
      return { n: 42 };
    };
    const results = await Promise.all(Array.from({ length: 5 }, () => cached("k1", 60, loader)));
    assertEquals(runs, 1);
    for (const r of results) assertEquals(r, { n: 42 });
    assertEquals(await cached("k1", 60, loader), { n: 42 });
    assertEquals(runs, 1, "the second call must read the cache");
    const ttl = await peer.ttl(`${prefix}k1`);
    assert(ttl > 0 && ttl <= 60, `ttl was ${ttl}`);

    await cacheDelete("k1");
    await cached("k1", 60, loader);
    assertEquals(runs, 2, "cacheDelete must invalidate");
  },
);

live("cached: a null result and a loader error are not cached", async ({ prefix, peer }) => {
  assertEquals(await cached("k2", 60, () => Promise.resolve(null)), null);
  assertEquals(await peer.exists(`${prefix}k2`), 0);
  let threw = false;
  try {
    await cached("k3", 60, () => Promise.reject(new Error("boom")));
  } catch {
    threw = true;
  }
  assert(threw);
  assertEquals(await cached("k3", 60, () => Promise.resolve("ok")), "ok");
});

live(
  "acquireApiSlot: allows perMinute calls per window across clients, then refuses",
  async ({ prefix, peer }) => {
    // Start well inside a window so the minute does not flip mid-test.
    const intoWindow = Date.now() % 60_000;
    if (intoWindow > 55_000) await new Promise((r) => setTimeout(r, 60_000 - intoWindow + 100));
    const windowIndex = Math.floor(Date.now() / 60_000);
    assertEquals(await acquireApiSlot("vendor", 3, { maxWaitMs: 0 }), true);
    assertEquals(await acquireApiSlot("vendor", 3, { maxWaitMs: 0 }), true);
    // A peer pod used one slot of the same window.
    await peer.incr(`${prefix}apislot:vendor:${windowIndex}`);
    assertEquals(await acquireApiSlot("vendor", 3, { maxWaitMs: 0 }), false);
    const ttl = await peer.ttl(`${prefix}apislot:vendor:${windowIndex}`);
    assert(ttl > 0 && ttl <= 120, `ttl was ${ttl}`);
  },
);

live("acquireApiSlot: waits for the next window when allowed to", async () => {
  const intoWindow = Date.now() % 60_000;
  assertEquals(await acquireApiSlot("vendor2", 1, { maxWaitMs: 0 }), true);
  const started = Date.now();
  const ok = await acquireApiSlot("vendor2", 1, { maxWaitMs: 61_000 });
  assertEquals(ok, true);
  const waited = Date.now() - started;
  // It slept until the window boundary (allow for timer slack).
  assert(waited >= 60_000 - intoWindow - 1_000, `waited ${waited}ms`);
});

live(
  "idempotencyClaim: first claim wins, a repeat is refused, release re-opens",
  async ({ prefix, peer }) => {
    assertEquals(await idempotencyClaim("evt_1", 600), true);
    assertEquals(await idempotencyClaim("evt_1", 600), false);
    const ttl = await peer.ttl(`${prefix}idem:evt_1`);
    assert(ttl > 0 && ttl <= 600, `ttl was ${ttl}`);
    await idempotencyRelease("evt_1");
    assertEquals(await idempotencyClaim("evt_1", 600), true);
    assertNotEquals(await peer.get(`${prefix}idem:evt_1`), null);
  },
);

live(
  "guarded lock ops: a peer's lock taken between compare and EXEC survives a concurrent release",
  async ({ prefix, peer }) => {
    // WATCH state belongs to the connection, and EXEC clears every watched
    // key on it. Without the queue that serializes guarded ops, release B's
    // EXEC would clear release A's WATCH while A waits, and A's EXEC would
    // then delete the lock a peer took after A's compare.
    const a = await acquireLockToken("race-a", 30);
    const b = await acquireLockToken("race-b", 30);
    let releaseB: Promise<void> | null = null;
    _setAfterGuardedReadForTest(async (key) => {
      if (key !== `${prefix}lock:race-a`) return;
      // A's TTL lapses here and a peer takes the lock, while B releases.
      await peer.set(`${prefix}lock:race-a`, "peer-token", { ex: 30 });
      releaseB = releaseLock("race-b", b!);
      await new Promise((r) => setTimeout(r, 50));
    });
    try {
      await releaseLock("race-a", a!);
      await releaseB;
    } finally {
      _setAfterGuardedReadForTest(null);
    }
    assertEquals(await peer.get(`${prefix}lock:race-a`), "peer-token");
    assertEquals(await peer.get(`${prefix}lock:race-b`), null, "B's own release still applies");
  },
);
