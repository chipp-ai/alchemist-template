/**
 * Public recipe pages (no DB, no browser).
 *
 * A project makes an app page public by listing its route key in
 * `recipePublicRoutes` (web/src/recipe-routes.ts). The base `isPublicRoute`
 * in web/src/routes.ts consults that list, so a project never edits the
 * base public sets. Five of eight wave 1 QA apps edited PUBLIC_LITERAL_ROUTES
 * because this hook did not exist.
 */
import { assert, assertFalse } from "@std/assert";
import { matchesAnyRoutePattern, matchesRoutePattern } from "../../web/src/lib/route-pattern.ts";


Deno.test("route pattern: literal, param, wildcard and root", () => {
  assert(matchesRoutePattern("/pricing", "/pricing"));
  assertFalse(matchesRoutePattern("/pricing", "/pricing/x"));
  assertFalse(matchesRoutePattern("/pricing", "/pricingx"));

  assert(matchesRoutePattern("/share/:id", "/share/abc"));
  assertFalse(matchesRoutePattern("/share/:id", "/share"));
  assertFalse(matchesRoutePattern("/share/:id", "/share/"));
  assertFalse(matchesRoutePattern("/share/:id", "/share/a/b"));

  assert(matchesRoutePattern("/docs/*", "/docs/"));
  assert(matchesRoutePattern("/docs/*", "/docs/a/b"));
  assertFalse(matchesRoutePattern("/docs/*", "/docs"));
  assertFalse(matchesRoutePattern("/docs/*", "/doc/a"));

  assert(matchesRoutePattern("/", "/"));
  assertFalse(matchesRoutePattern("/", "/settings"));

  // The query inside a hash route does not change the page.
  assert(matchesRoutePattern("/search", "/search?q=abc"));
});

Deno.test("route pattern: any of a list; an empty list matches nothing", () => {
  assert(matchesAnyRoutePattern("/share/x", ["/pricing", "/share/:id"]));
  assertFalse(matchesAnyRoutePattern("/settings", ["/pricing", "/share/:id"]));
  assertFalse(matchesAnyRoutePattern("/", []));
});
