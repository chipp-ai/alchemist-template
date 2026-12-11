/**
 * Q292 (Hunter, 2026-12-11; chipp-deno docs/hipaa-edge.md): HIPAA apps are
 * served on <label>.hipaa.chipp.ai, a subdomain of chipp.ai, so browsers send
 * the Chipp builder's `Domain=.chipp.ai` `session_id` cookie to the app next
 * to the app's own `session_id`. The customer-router proxy drops a
 * `session_id` cookie whose JWT payload has a `sid` claim (every Chipp
 * platform session has one) WITHOUT verifying it, so it needs no platform
 * secret. If this app's own session token ever carried `sid`, the proxy
 * would drop it and every HIPAA app user would be signed out on every
 * request. This test runs the real token minters and refuses a `sid` claim.
 */
import { assert } from "@std/assert";
import * as jose from "jose";
import { createSessionToken, createVerificationSessionToken } from "@/api/middleware/auth.ts";
import { __setEnvForTest, getEnv } from "@/lib/env.ts";

if (!getEnv("JWT_SECRET")) __setEnvForTest("JWT_SECRET", "session-token-no-sid-test-secret");

const USER = { id: "u1", email: "a@example.invalid", name: "A", organizationId: "o1", role: "owner" };

function claims(token: string): Record<string, unknown> {
  return jose.decodeJwt(token) as Record<string, unknown>;
}

Deno.test("the app session token never carries a `sid` claim (hipaa-edge cookie isolation)", async () => {
  const c = claims(await createSessionToken(USER));
  assert(!("sid" in c), `session token must not carry sid, got ${JSON.stringify(Object.keys(c))}`);
});

Deno.test("the verification session token never carries a `sid` claim either", async () => {
  const c = claims(await createVerificationSessionToken(USER, { ttlSeconds: 60, jti: "j1" }));
  assert(!("sid" in c), `verification token must not carry sid, got ${JSON.stringify(Object.keys(c))}`);
});
