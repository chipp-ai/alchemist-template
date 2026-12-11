/**
 * Accounting mode (ACCOUNTING_MODE=true): the 8-hour idle sign-out and
 * Google or Microsoft only staff sign-in. Security behavior, so it runs the
 * real routes and policy functions (src/utils/session-duration.ts,
 * src/lib/sign-in-policy.ts). Legal basis: FTC Safeguards Rule 16 CFR 314,
 * IRS Publication 4557 and 5708.
 *
 * Also guards that HIPAA mode keeps its 4-hour window and its email-code
 * sign-in, and that a default pod is unchanged.
 */

import { assert, assertEquals } from "@std/assert";
import * as jose from "jose";
import { app } from "../../../app.ts";
import { createIsolatedUser, dbTest } from "../helpers.ts";
import { createSessionToken } from "@/api/middleware/auth.ts";
import { __deleteEnvForTest, __setEnvForTest } from "@/lib/env.ts";
import {
  ACCOUNTING_SESSION_DURATION_MS,
  DEFAULT_SESSION_DURATION_MS,
  getSessionDurationMs,
  HIPAA_SESSION_DURATION_MS,
  isIdleSignOutEnforced,
} from "@/utils/session-duration.ts";
import { idTokenSaysNoMfa, oauthProviderAllowed } from "@/lib/sign-in-policy.ts";

function deno(name: string, fn: () => void | Promise<void>) {
  Deno.test({ name, sanitizeResources: false, sanitizeOps: false, fn });
}

type Mode = { hipaa?: boolean; accounting?: boolean };

/** Run fn with the given modes, then hide both flags again. */
async function withMode<T>(mode: Mode, fn: () => T | Promise<T>): Promise<T> {
  if (mode.hipaa) __setEnvForTest("HIPAA_ENABLED", "true");
  else __deleteEnvForTest("HIPAA_ENABLED");
  if (mode.accounting) __setEnvForTest("ACCOUNTING_MODE", "true");
  else __deleteEnvForTest("ACCOUNTING_MODE");
  try {
    return await fn();
  } finally {
    __deleteEnvForTest("HIPAA_ENABLED");
    __deleteEnvForTest("ACCOUNTING_MODE");
  }
}

function postJson(path: string, body: unknown): Promise<Response> {
  return Promise.resolve(app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }));
}

async function assertSsoRequired(res: Response): Promise<void> {
  assertEquals(res.status, 403);
  assertEquals((await res.json()).code, "SSO_REQUIRED");
}

/** An unsigned JWT-shaped string with this payload (the policy reads only the payload). */
function fakeIdToken(payload: Record<string, unknown>): string {
  const b64 = (v: unknown) =>
    btoa(JSON.stringify(v)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${b64({ alg: "RS256" })}.${b64(payload)}.sig`;
}

// ── Session window ─────────────────────────────────────────────────────

deno("session window: default 30 d, Accounting 8 h, HIPAA 4 h, both 4 h", async () => {
  assertEquals(ACCOUNTING_SESSION_DURATION_MS, 8 * 60 * 60 * 1000);
  await withMode({}, () => {
    assertEquals(getSessionDurationMs(), DEFAULT_SESSION_DURATION_MS);
    assertEquals(isIdleSignOutEnforced(), false);
  });
  await withMode({ accounting: true }, () => {
    assertEquals(getSessionDurationMs(), ACCOUNTING_SESSION_DURATION_MS);
    assertEquals(isIdleSignOutEnforced(), true);
  });
  await withMode({ hipaa: true }, () => {
    assertEquals(getSessionDurationMs(), HIPAA_SESSION_DURATION_MS);
    assertEquals(isIdleSignOutEnforced(), true);
  });
  // The stricter HIPAA window wins: Accounting mode never loosens HIPAA.
  await withMode({ hipaa: true, accounting: true }, () => {
    assertEquals(getSessionDurationMs(), HIPAA_SESSION_DURATION_MS);
  });
});

deno("Accounting mode: a session JWT expires 8 h after it is issued", async () => {
  await withMode({ accounting: true }, async () => {
    const token = await createSessionToken({
      id: crypto.randomUUID(),
      email: "staff@example.com",
      name: null,
      organizationId: crypto.randomUUID(),
      role: "owner",
    });
    const claims = jose.decodeJwt(token);
    assertEquals(claims.exp! - claims.iat!, 8 * 60 * 60);
  });
});

// ── Sign-in methods ────────────────────────────────────────────────────

deno("Accounting mode: /auth/config offers only Google and Microsoft, no email code", async () => {
  for (const k of ["GOOGLE", "MICROSOFT", "GITHUB"]) {
    __setEnvForTest(`${k}_CLIENT_ID`, "id");
    __setEnvForTest(`${k}_CLIENT_SECRET`, "secret");
  }
  try {
    await withMode({ accounting: true }, async () => {
      const body = await (await app.request("/api/auth/config")).json();
      assertEquals(body.otpEnabled, false);
      assertEquals(body.providers.map((p: { id: string }) => p.id).sort(), ["google", "microsoft"]);
    });
    await withMode({ hipaa: true }, async () => {
      const body = await (await app.request("/api/auth/config")).json();
      assertEquals(body.otpEnabled, true);
      assertEquals(body.providers.length, 3);
    });
  } finally {
    for (const k of ["GOOGLE", "MICROSOFT", "GITHUB"]) {
      __deleteEnvForTest(`${k}_CLIENT_ID`);
      __deleteEnvForTest(`${k}_CLIENT_SECRET`);
    }
  }
});

deno("Accounting mode: email-code send and verify are refused", async () => {
  await withMode({ accounting: true }, async () => {
    await assertSsoRequired(await postJson("/api/auth/send-otp", { email: "staff@example.com" }));
    await assertSsoRequired(
      await postJson("/api/auth/verify-otp", { email: "staff@example.com", otpCode: "123456" }),
    );
  });
});

deno("Accounting mode: the one-click invite link does not sign anyone in", async () => {
  await withMode({ accounting: true }, async () => {
    await assertSsoRequired(await postJson("/api/invite/any-token/claim", {}));
  });
});

deno("Accounting mode: the Chipp sign-in handoff is refused before the token is read", async () => {
  __setEnvForTest("ALCH_MEMBER_SYNC_SECRET", "f".repeat(64));
  __setEnvForTest("PROJECT_ID", "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d");
  try {
    await withMode({ accounting: true }, async () => {
      const res = await app.request("/api/auth/platform-handoff", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "not-even-a-jwt" }),
      });
      assertEquals(res.status, 303);
      assert(res.headers.get("location")?.includes("handoff=failed"));
      assert(!(res.headers.get("set-cookie") ?? "").includes("session_id="));
    });
  } finally {
    __deleteEnvForTest("ALCH_MEMBER_SYNC_SECRET");
    __deleteEnvForTest("PROJECT_ID");
  }
});

deno("Accounting mode: GitHub sign-in is refused, Google and Microsoft start", async () => {
  for (const k of ["GOOGLE", "MICROSOFT", "GITHUB"]) {
    __setEnvForTest(`${k}_CLIENT_ID`, "id");
    __setEnvForTest(`${k}_CLIENT_SECRET`, "secret");
  }
  try {
    await withMode({ accounting: true }, async () => {
      assertEquals(oauthProviderAllowed("oidc"), false);
      await assertSsoRequired(await app.request("/api/auth/github"));
      await assertSsoRequired(await app.request("/api/auth/github/callback?code=x&state=y"));
      for (const id of ["google", "microsoft"]) {
        const res = await app.request(`/api/auth/${id}`);
        assertEquals(res.status, 302, id);
        await res.body?.cancel();
      }
    });
    // Default pod: GitHub still starts.
    await withMode({}, async () => {
      const res = await app.request("/api/auth/github");
      assertEquals(res.status, 302);
      await res.body?.cancel();
    });
  } finally {
    for (const k of ["GOOGLE", "MICROSOFT", "GITHUB"]) {
      __deleteEnvForTest(`${k}_CLIENT_ID`);
      __deleteEnvForTest(`${k}_CLIENT_SECRET`);
    }
  }
});

deno("MFA claim: refuse only an amr list without mfa", () => {
  assertEquals(idTokenSaysNoMfa(fakeIdToken({ amr: ["pwd"] })), true);
  assertEquals(idTokenSaysNoMfa(fakeIdToken({ amr: ["pwd", "mfa"] })), false);
  assertEquals(idTokenSaysNoMfa(fakeIdToken({ sub: "no amr, like Google" })), false);
  assertEquals(idTokenSaysNoMfa(undefined), false);
  assertEquals(idTokenSaysNoMfa("garbage"), false);
});

// ── With a database: the cookie and the SPA flags ──────────────────────

dbTest("Accounting mode: session reports idle sign-out and /touch sets an 8 h cookie", async () => {
  const a = await createIsolatedUser("owner");
  try {
    await withMode({ accounting: true }, async () => {
      const cookie = `session_id=${await createSessionToken(a.user)}`;
      const s = await (await app.request("/api/auth/session", { headers: { cookie } })).json();
      assertEquals(s.idleSignOut, true);
      assertEquals(s.hipaaEnabled, false);
      assertEquals(s.sessionDurationMs, 8 * 60 * 60 * 1000);

      const touch = await app.request("/api/auth/touch", { method: "POST", headers: { cookie } });
      assertEquals(touch.status, 200);
      assert((touch.headers.get("set-cookie") ?? "").includes("Max-Age=28800"));
      await touch.body?.cancel();
    });
  } finally {
    await a.cleanup();
  }
});
