/**
 * Shared Redis: best-effort cache, locks, rate limits, idempotency.
 *
 * The platform provisions every deployed project with a REDIS_URL
 * pointing at a SHARED multi-tenant Redis. Your credentials are a
 * per-project ACL user confined server-side to your own key prefix
 * (REDIS_KEY_PREFIX, e.g. `customer-<projectId>:`), so nothing you do
 * here can see or touch another project's keys -- and the helpers in
 * this module prepend that prefix automatically, so application code
 * uses plain logical keys ("orders:list", "ratelimit:signup:1.2.3.4").
 *
 * THE CONTRACT (read this before using):
 *
 *   1. FAIL-OPEN, ALWAYS. Every helper returns a miss/no-op result
 *      instead of throwing when Redis is unreachable, slow (>500ms),
 *      or unconfigured. Never gate correctness on Redis: durable state
 *      belongs in Postgres. Redis is for data you can afford to lose
 *      at any moment (it is an LRU cache with no persistence).
 *   2. NEVER cache in a module-level Map instead. In-process caches
 *      silently evaporate on every deploy/restart and break the moment
 *      the app scales past one replica. If a value is worth caching
 *      across requests, it is worth `cacheGet`/`cacheSet` here.
 *   3. SCAN/KEYS are unavailable by design (the ACL denies them --
 *      they leak other tenants' key names). Track your own key sets
 *      explicitly (e.g. a Redis SET of member keys) if you need
 *      enumeration.
 *   4. Dev parity: `scripts/dev.sh` boots a local Redis and exports
 *      REDIS_URL, so this works identically in dev, the build sandbox,
 *      and production. Without REDIS_URL every helper is a silent
 *      no-op (tests run this way).
 *   5. Keep values SMALL: under 100 KB per value, and tens of MB for
 *      the whole project. The shared Redis has a fixed memory budget
 *      and evicts by LRU, so a large value pushes out your other keys.
 *
 * Key namespaces the helpers own (after the project prefix):
 *   lock:<name>              acquireLock / acquireLockToken / withJobLock
 *   ratelimit:<name>         rateLimit
 *   apislot:<name>:<minute>  acquireApiSlot
 *   idem:<key>               idempotencyClaim / idempotencyRelease
 * `cacheGet`/`cacheSet`/`cached` use the key you give them as is, so do
 * not start your own keys with one of the prefixes above.
 */

import { connect, type Redis } from "redis";
import { log } from "@/lib/logger.ts";
import { getEnv } from "@/lib/env.ts";

const SOURCE = "redis";
const OP_TIMEOUT_MS = 500;
const CONNECT_TIMEOUT_MS = 3_000;
const CONNECT_RETRY_COOLDOWN_MS = 15_000;

let connPromise: Promise<Redis | null> | null = null;
let lastConnectFailAt = 0;

export function isRedisConfigured(): boolean {
  return Boolean(getEnv("REDIS_URL"));
}

function keyPrefix(): string {
  return getEnv("REDIS_KEY_PREFIX") ?? "";
}

/** Prefix a logical key into the tenant-scoped keyspace. */
function k(key: string): string {
  return keyPrefix() + key;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`redis op timed out after ${ms}ms`)), ms)
    ),
  ]);
}

async function doConnect(url: string): Promise<Redis | null> {
  let dial: Promise<Redis> | null = null;
  try {
    const u = new URL(url);
    dial = connect({
      hostname: u.hostname,
      port: u.port ? Number(u.port) : 6379,
      username: u.username || undefined,
      password: u.password || undefined,
      db: (() => {
        const db = Number(u.pathname.replace("/", ""));
        return Number.isInteger(db) && db >= 0 ? db : 0;
      })(),
      // We own reconnection (drop + cooldown below); the driver's
      // internal retry would stack on top of our op timeout.
      maxRetryCount: 0,
    });
    return await withTimeout(dial, CONNECT_TIMEOUT_MS);
  } catch (err) {
    // If the timeout won the race but the dial later lands, close the
    // orphan connection instead of leaking it.
    dial?.then((c) => c.close()).catch(() => {});
    lastConnectFailAt = Date.now();
    log.warn(
      "redis: connect failed -- cache degrades to no-op until retry",
      { source: SOURCE, feature: "connect-failed" },
      err instanceof Error ? err : new Error(String(err)),
    );
    return null;
  }
}

async function getClient(): Promise<Redis | null> {
  const url = getEnv("REDIS_URL");
  if (!url) return null;
  if (!connPromise) {
    // Cooldown stops a dead Redis from adding CONNECT_TIMEOUT_MS of
    // latency to every request; within the window we short-circuit.
    if (Date.now() - lastConnectFailAt < CONNECT_RETRY_COOLDOWN_MS) {
      return null;
    }
    connPromise = doConnect(url);
  }
  const client = await connPromise;
  if (client === null) connPromise = null; // allow a later retry
  return client;
}

function dropClient(): void {
  const stale = connPromise;
  connPromise = null;
  lastConnectFailAt = Date.now();
  stale?.then((c) => {
    try {
      c?.close();
    } catch {
      // already dead
    }
  });
}

/**
 * Run one bounded Redis op; any failure logs at warn, drops the
 * connection (next call reconnects after the cooldown), and yields
 * null so callers take their fail-open branch.
 */
async function run<T>(
  feature: string,
  fn: (client: Redis) => Promise<T>,
): Promise<T | null> {
  let client: Redis | null = null;
  try {
    client = await getClient();
    if (!client) return null;
    return await withTimeout(fn(client), OP_TIMEOUT_MS);
  } catch (err) {
    if (client) dropClient();
    log.warn(
      `redis: ${feature} failed (fail-open)`,
      { source: SOURCE, feature },
      err instanceof Error ? err : new Error(String(err)),
    );
    return null;
  }
}

/** Read a JSON value. null = miss OR Redis unavailable (same branch). */
export async function cacheGet<T = unknown>(key: string): Promise<T | null> {
  const raw = await run("cache-get", (c) => c.get(k(key)));
  if (raw === null || raw === undefined) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null; // foreign/corrupt value: treat as miss
  }
}

/** Write a JSON value with a TTL. Returns false when unavailable. */
export async function cacheSet(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<boolean> {
  const reply = await run(
    "cache-set",
    (c) => c.set(k(key), JSON.stringify(value), { ex: Math.max(1, ttlSeconds) }),
  );
  return reply === "OK";
}

/** Delete one or more keys. Returns false when unavailable. */
export async function cacheDelete(...keys: string[]): Promise<boolean> {
  if (keys.length === 0) return true;
  const deleted = await run("cache-delete", (c) => c.del(...keys.map(k)));
  return deleted !== null;
}

/**
 * Locks this process took with `acquireLock` (the boolean form): name ->
 * the owner token stored as the key's value. Per-process state is right
 * here (the holder IS this process); it is not a cache. `releaseLock` and
 * `refreshLock` read it when the caller passes no token, so old callers
 * that never kept the token stay owner-checked.
 */
const heldLocks = new Map<string, string>();

/** Value stored under `lock:<name>` while this process holds the lock. */
export function _heldLockTokenForTest(name: string): string | undefined {
  return heldLocks.get(name);
}

/**
 * Serializes the WATCH ... EXEC sequences on the shared connection. WATCH
 * state belongs to the connection, and EXEC or UNWATCH clears ALL watched
 * keys on it. Two overlapping guarded ops on the one shared client would
 * therefore clear each other's WATCH, and the second EXEC would run with
 * no compare at all. Plain commands (GET, SET, INCR) do not touch WATCH
 * state, so only the guarded ops need this queue.
 */
let guardedTail: Promise<unknown> = Promise.resolve();

/** Test seam: runs after a guarded op's compare read and before its EXEC. */
let afterGuardedRead: ((key: string) => Promise<void>) | null = null;

/** Test seam: set (or clear with null) the hook between compare and EXEC. */
export function _setAfterGuardedReadForTest(
  hook: ((key: string) => Promise<void>) | null,
): void {
  afterGuardedRead = hook;
}

/**
 * Compare-and-run: WATCH the lock key, read it, and only when it still
 * holds `token` run `mutate` inside MULTI/EXEC. EXEC returns nil when the
 * key changed under us, so a peer's fresh lock is never touched. The ACL
 * grants @transaction but not @scripting, which is why this is WATCH
 * and not a Lua script. Returns true when the mutation was applied.
 */
function guardedLockOp(
  feature: string,
  key: string,
  token: string,
  mutate: (tx: ReturnType<Redis["tx"]>) => void,
): Promise<boolean> {
  const op = async (): Promise<boolean> => {
    const applied = await run(feature, async (c) => {
      await c.watch(key);
      const current = await c.get(key);
      if (current !== token) {
        await c.unwatch();
        return false;
      }
      if (afterGuardedRead) await afterGuardedRead(key);
      const tx = c.tx();
      mutate(tx);
      // The batch replies are MULTI, one QUEUED per command, then EXEC. An
      // aborted EXEC (the key changed after WATCH) is a nil reply.
      const replies = await tx.flush();
      const exec = replies[replies.length - 1];
      return Array.isArray(exec) && exec.length > 0;
    });
    return applied === true;
  };
  // `run` never throws, so the queue never sees a rejection.
  const result = guardedTail.then(op, op);
  guardedTail = result;
  return result;
}

/**
 * Take the lock `lock:<name>` (SET NX EX) and return its owner token, or
 * null when another holder has it. Keep the token and pass it to
 * `refreshLock` and `releaseLock`: they act only while the key still
 * holds that token, so a holder whose TTL lapsed can never extend or
 * delete the lock a peer took after it.
 *
 * FAIL-OPEN: when Redis is unconfigured, unreachable or errors, this
 * returns a fresh token that is stored nowhere (the work proceeds, and a
 * later release with it is a no-op). Treat the lock as de-duplication,
 * never as a correctness guarantee; see `acquireLock` for what to use
 * when correctness depends on it.
 */
export async function acquireLockToken(
  name: string,
  ttlSeconds: number,
): Promise<string | null> {
  const token = crypto.randomUUID();
  const client = await getClient();
  if (!client) return token; // fail-open
  // Wrap the reply so a nil reply (lost the NX race) is not confused
  // with null from `run` (a Redis error, already logged).
  const result = await run("acquire-lock", async (c) => ({
    reply: await c.set(k(`lock:${name}`), token, {
      ex: Math.max(1, ttlSeconds),
      mode: "NX",
    }),
  }));
  if (result === null) return token; // Redis error: fail-open
  return result.reply === "OK" ? token : null;
}

/**
 * Best-effort distributed lock (SET NX EX). Returns true when this call
 * holds the lock. This boolean form remembers the owner token for this
 * process, so `releaseLock(name)` and `refreshLock(name, ttl)` stay
 * owner-checked without the caller keeping the token. New code can use
 * `acquireLockToken` and pass the token on, or `withJobLock` for a job
 * tick, which does all of this for you.
 *
 * FAIL-OPEN: returns true when Redis is unavailable. The lock damps
 * duplicate work; it does not prove that only one pod runs.
 *
 * - For scheduler exclusion (one pod runs a tick), use `withJobLock` from
 *   `src/lib/job-lock.ts`.
 * - For correctness-critical uniqueness (one order per checkout, one row
 *   per external id), use the database: a unique index, or a row lock
 *   (`SELECT ... FOR UPDATE`, or `FOR UPDATE SKIP LOCKED` to claim work)
 *   inside one transaction.
 * - NEVER use `pg_try_advisory_lock` / `pg_advisory_lock`. Behind
 *   pgbouncer's transaction pooling a dead holder's session lock is never
 *   released, and the scheduler stalls on every pod (see the hub
 *   CLAUDE.md, "Shared Redis").
 *
 * This lock's TTL is what makes a dead holder harmless, so keep the TTL
 * SHORT (a minute) and call `refreshLock` from a timer while the work
 * runs; a long TTL turns every crash, OOM kill or missed release into a
 * stall of that whole length for every pod.
 */
export async function acquireLock(
  name: string,
  ttlSeconds: number,
): Promise<boolean> {
  const token = await acquireLockToken(name, ttlSeconds);
  if (token === null) {
    // Lost the race. A token this process may still hold for the same
    // name stays: release and refresh compare it against the key, so a
    // stale entry is a no-op, never a wrong delete.
    return false;
  }
  heldLocks.set(name, token);
  return true;
}

/**
 * Extend a lock by `ttlSeconds` from now. Pass the token from
 * `acquireLockToken`; without one, the token `acquireLock` remembered for
 * this process is used. Call it from a timer while a long tick runs so
 * the TTL can stay short. Returns false when the lock is no longer ours
 * (expired and re-taken by a peer, or never held) or Redis is
 * unavailable; the caller keeps working either way, because correctness
 * never rests on the lock.
 */
export async function refreshLock(
  name: string,
  ttlSeconds: number,
  token?: string,
): Promise<boolean> {
  const owner = token ?? heldLocks.get(name);
  if (owner === undefined) return false;
  return await guardedLockOp(
    "refresh-lock",
    k(`lock:${name}`),
    owner,
    (tx) => tx.expire(k(`lock:${name}`), Math.max(1, ttlSeconds)),
  );
}

/**
 * Release a lock. Pass the token from `acquireLockToken`; without one,
 * the token `acquireLock` remembered for this process is used.
 * Best-effort and owner-checked: the key is deleted only while it still
 * holds that token. When the shared client is in its connect cooldown
 * (a slow op a moment ago dropped it) the delete is retried once after
 * the cooldown, so one 500 ms Redis hiccup cannot leave a lock held for
 * its whole TTL.
 */
export async function releaseLock(name: string, token?: string): Promise<void> {
  const remembered = heldLocks.get(name);
  const owner = token ?? remembered;
  if (remembered !== undefined && remembered === owner) heldLocks.delete(name);
  if (owner === undefined) return;
  const key = k(`lock:${name}`);
  const attempt = () => guardedLockOp("release-lock", key, owner, (tx) => tx.del(key));
  if (await attempt()) return;
  if (!isRedisConfigured()) return;
  const inCooldown = connPromise === null &&
    Date.now() - lastConnectFailAt < CONNECT_RETRY_COOLDOWN_MS;
  if (!inCooldown) return; // the key is gone, expired, or a peer's
  const wait = CONNECT_RETRY_COOLDOWN_MS - (Date.now() - lastConnectFailAt) + 50;
  const timer = setTimeout(() => {
    attempt().catch((err) => {
      log.warn(
        "redis: deferred lock release failed (fail-open; the TTL will clear it)",
        { source: SOURCE, feature: "release-lock", name },
        err instanceof Error ? err : new Error(String(err)),
      );
    });
  }, wait);
  // Never keep the process alive for a best-effort delete.
  Deno.unrefTimer(timer);
}

/**
 * Fixed-window rate limit (INCR + EXPIRE). FAIL-OPEN: allows the
 * action when Redis is unavailable. Use for abuse damping (signup
 * attempts, webhook floods), not billing-critical quotas.
 */
export async function rateLimit(
  name: string,
  opts: { limit: number; windowSeconds: number },
): Promise<{ allowed: boolean; remaining: number }> {
  const count = await run("rate-limit", async (c) => {
    const key = k(`ratelimit:${name}`);
    const n = await c.incr(key);
    if (n === 1) await c.expire(key, Math.max(1, opts.windowSeconds));
    return n;
  });
  if (count === null) return { allowed: true, remaining: opts.limit }; // fail-open
  return {
    allowed: count <= opts.limit,
    remaining: Math.max(0, opts.limit - count),
  };
}

/**
 * Loads now in flight in this process, by key. An entry lives only while
 * its loader runs, so this is a request coalescer, not a cache.
 */
const inflightLoads = new Map<string, Promise<unknown>>();

/**
 * Read-through cache. Returns the cached value for `key`, or runs
 * `loader`, stores its result for `ttlSeconds`, and returns it.
 *
 * Use it for an expensive or rate-limited read that many requests or pods
 * repeat: a report, an external API lookup, a rendered fragment. Cache
 * the data, never a permission decision.
 *
 * - Single-flight per process: concurrent calls for the same key in this
 *   process share one `loader` run. Other pods may each run it once.
 * - FAIL-OPEN to the loader: when Redis is unavailable every call runs
 *   `loader`, so a Redis outage costs speed, never correctness.
 * - A `loader` error goes to the caller and nothing is cached.
 * - A null or undefined result is returned but not cached (a null read
 *   means "miss" here).
 * - The value must be JSON-serializable and small (under 100 KB).
 * - Invalidate with `cacheDelete(key)`.
 */
export function cached<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>,
): Promise<T> {
  const running = inflightLoads.get(key);
  if (running) return running as Promise<T>;
  const load = (async () => {
    const hit = await cacheGet<T>(key);
    if (hit !== null) return hit;
    const value = await loader();
    if (value !== null && value !== undefined) {
      await cacheSet(key, value, ttlSeconds);
    }
    return value;
  })();
  inflightLoads.set(key, load);
  const clear = () => {
    if (inflightLoads.get(key) === load) inflightLoads.delete(key);
  };
  load.then(clear, clear);
  return load;
}

const API_SLOT_WINDOW_MS = 60_000;

/**
 * Cross-pod limiter for OUTBOUND calls to a third-party API (a vendor that
 * allows N requests per minute for your whole account). Call it before
 * each request; it returns true when the call may go now.
 *
 * It counts calls in a fixed one-minute window shared by every pod
 * (`apislot:<name>:<minute>`, INCR and EXPIRE in one MULTI). When the
 * window is full it waits for the next window, up to `maxWaitMs`
 * (default 10 s), and then returns false. On false, skip the call or
 * retry later; do not call anyway, or the vendor's limit trips.
 *
 * Fixed windows let up to 2x `perMinute` through across a window edge.
 * Set `perMinute` a little below the vendor limit to absorb that.
 *
 * FAIL-OPEN: returns true at once when Redis is unavailable, so an outage
 * means the vendor's own 429 handling applies. Keep a retry with backoff
 * on 429 in the API client regardless.
 *
 * For INBOUND abuse damping (signups, logins), use `rateLimit` instead:
 * it answers at once and never waits.
 */
export async function acquireApiSlot(
  name: string,
  perMinute: number,
  opts: { maxWaitMs?: number } = {},
): Promise<boolean> {
  const maxWaitMs = Math.max(0, opts.maxWaitMs ?? 10_000);
  const deadline = Date.now() + maxWaitMs;
  while (true) {
    const now = Date.now();
    const windowIndex = Math.floor(now / API_SLOT_WINDOW_MS);
    const key = k(`apislot:${name}:${windowIndex}`);
    const count = await run("api-slot", async (c) => {
      // One MULTI so the key never exists without its TTL.
      const tx = c.tx();
      tx.incr(key);
      tx.expire(key, Math.ceil((API_SLOT_WINDOW_MS * 2) / 1000));
      const replies = await tx.flush();
      const exec = replies[replies.length - 1];
      return Array.isArray(exec) && typeof exec[0] === "number" ? exec[0] : null;
    });
    if (count === null) return true; // fail-open
    if (count <= perMinute) return true;
    const nextWindowAt = (windowIndex + 1) * API_SLOT_WINDOW_MS;
    // A small jitter spreads waiting pods over the start of the window.
    const wakeAt = nextWindowAt + Math.floor(Math.random() * 250);
    if (wakeAt > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, wakeAt - Date.now()));
  }
}

/**
 * Claim `key` once (SET NX EX on `idem:<key>`). Returns true for the
 * first claim in `ttlSeconds`, false for a repeat. Use it to drop a
 * webhook or inbound message that the provider delivers twice: claim the
 * provider's message id, and process only on true.
 *
 * If processing then fails and you want the provider's retry to run, call
 * `idempotencyRelease(key)` before you return the error.
 *
 * FAIL-OPEN: returns true when Redis is unavailable, so a repeat may get
 * through during an outage. The handler must stay idempotent, and when a
 * duplicate is a real bug (a double charge, a double row), enforce it in
 * the database with a unique index on the provider id.
 */
export async function idempotencyClaim(
  key: string,
  ttlSeconds: number,
): Promise<boolean> {
  const result = await run("idempotency-claim", async (c) => ({
    reply: await c.set(k(`idem:${key}`), String(Date.now()), {
      ex: Math.max(1, ttlSeconds),
      mode: "NX",
    }),
  }));
  if (result === null) return true; // fail-open
  return result.reply === "OK";
}

/** Drop a claim from `idempotencyClaim` so a retry can process `key`. */
export async function idempotencyRelease(key: string): Promise<void> {
  await run("idempotency-release", (c) => c.del(k(`idem:${key}`)));
}

/**
 * Publish to a tenant-scoped pub/sub channel (the channel name is
 * prefixed like keys are). Returns receiver count, or null when
 * unavailable.
 */
export async function redisPublish(
  channel: string,
  payload: unknown,
): Promise<number | null> {
  return await run("publish", (c) => c.publish(k(channel), JSON.stringify(payload)));
}

/** A live subscription. `close()` ends it; the callback never fires again after that. */
export interface RedisSubscriptionHandle {
  close(): void;
}

/**
 * Subscribe to a tenant-scoped pub/sub channel on a DEDICATED connection
 * (a subscribed Redis connection can run no other command, so the shared
 * client is never used here). `onMessage` gets the raw message string.
 *
 * FAIL-OPEN like everything else in this module: with REDIS_URL unset
 * the handle is a no-op and nothing ever arrives; a dropped connection
 * is re-dialed after the connect cooldown until `close()` is called.
 * Callers must therefore treat a message as a hint, never as the only
 * way work gets noticed (the event consumer polls regardless).
 *
 * A throwing `onMessage` is logged and does not end the subscription.
 */
export function redisSubscribe(
  channel: string,
  onMessage: (message: string) => void,
): RedisSubscriptionHandle {
  const url = getEnv("REDIS_URL");
  if (!url) return { close() {} };

  let closed = false;
  let current: { close(): void } | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleRetry = () => {
    if (closed) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void loop();
    }, CONNECT_RETRY_COOLDOWN_MS);
  };

  const loop = async () => {
    if (closed) return;
    const client = await doConnect(url);
    if (!client) {
      scheduleRetry();
      return;
    }
    if (closed) {
      client.close();
      return;
    }
    try {
      const sub = await withTimeout(client.subscribe(k(channel)), OP_TIMEOUT_MS);
      current = { close: () => sub.close() };
      log.info("redis: subscribed", { source: SOURCE, feature: "subscribe", channel });
      for await (const { message } of sub.receive()) {
        if (closed) break;
        try {
          onMessage(message);
        } catch (err) {
          log.error(
            "redis: subscription message handler threw",
            { source: SOURCE, feature: "subscribe", channel },
            err instanceof Error ? err : new Error(String(err)),
          );
        }
      }
    } catch (err) {
      if (!closed) {
        log.warn(
          "redis: subscription dropped (fail-open; will re-dial after cooldown)",
          { source: SOURCE, feature: "subscribe", channel },
          err instanceof Error ? err : new Error(String(err)),
        );
      }
    } finally {
      current = null;
      try {
        client.close();
      } catch {
        // already closed
      }
    }
    scheduleRetry();
  };

  void loop();

  return {
    close() {
      closed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      try {
        current?.close();
      } catch {
        // already closed
      }
    },
  };
}

/** Test seam: reset connection state (e.g. after env var changes). */
export function _resetRedisForTest(): void {
  dropClient();
  lastConnectFailAt = 0;
}
