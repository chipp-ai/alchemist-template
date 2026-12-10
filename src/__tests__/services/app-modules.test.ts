/**
 * web/src/chipp-app.json switches built-in sections off (Chipp Builder writes
 * it when a plan is approved). A section that is off loses its routes and
 * its sidebar link; a missing file or key keeps the section on.
 */
import { assertEquals } from "@std/assert";
import { isModuleOn, withoutOffModules } from "../../../web/src/lib/app-modules.ts";

const routes = { "/": 1, "/import": 2, "/inbound-emails": 3, "/inbound-emails/:id": 4, "/docs": 5, "*": 9 };

Deno.test("app modules: on unless switched off", () => {
  assertEquals(isModuleOn(null, "import"), true);
  assertEquals(isModuleOn({ modules: {} }, "import"), true);
  assertEquals(isModuleOn({ modules: { import: false } }, "import"), false);
});

Deno.test("app modules: an off module's routes go, the rest keep their order", () => {
  const kept = withoutOffModules({ modules: { inboundEmail: false } }, routes);
  assertEquals(Object.keys(kept), ["/", "/import", "/docs", "*"]);
  assertEquals(withoutOffModules(null, routes), routes);
});
