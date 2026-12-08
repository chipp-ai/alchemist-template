/**
 * request-timing logs the matched route pattern, not the middleware's own
 * "/*" (read after the handlers ran). The platform's latency alert groups
 * by this field.
 */

import { assertEquals } from "@std/assert";
import { Hono } from "hono";
import { requestTimingMiddleware } from "@/api/middleware/request-timing.ts";

async function routesLogged(paths: string[]): Promise<string[]> {
  const app = new Hono();
  app.use("*", requestTimingMiddleware);
  const boards = new Hono();
  boards.get("/:id", (c) => c.text("ok"));
  app.route("/api/boards", boards);
  app.get("/health", (c) => c.text("ok"));

  const lines: string[] = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const grab = (...a: unknown[]) => lines.push(a.map(String).join(" "));
  console.log = grab;
  console.warn = grab;
  console.error = grab;
  try {
    for (const p of paths) await app.request(p);
  } finally {
    Object.assign(console, orig);
  }
  return lines.flatMap((l) => {
    const m = l.match(/(?:GET) (\S+) \d{3} /);
    return m ? [m[1]] : [];
  });
}

Deno.test("request-timing logs the matched route pattern", async () => {
  assertEquals(await routesLogged(["/api/boards/42", "/health"]), [
    "/api/boards/:id",
    "/health",
  ]);
});

Deno.test("request-timing keeps logging unmatched requests", async () => {
  assertEquals((await routesLogged(["/nope"])).length, 1);
});
