/**
 * web/src/lib/app-name.ts: the app's own name reaches the SPA as
 * `<meta name="app-name">`, and the sidebar shows it (never the org name).
 *
 * Why: the sidebar showed a literal "App" for a user with no organization,
 * which is every Builder preview's dev user (Chipp bug 47).
 */

import { assertEquals } from "@std/assert";
import { APP_NAME_EVENT, appNameMetaTag, onAppNameChange, readAppName } from "../../web/src/lib/app-name.ts";

const fakeDoc = (content: string | null) => ({
  querySelector: (sel: string) =>
    sel === 'meta[name="app-name"]' && content !== null ? { getAttribute: () => content } : null,
});

Deno.test("appNameMetaTag escapes the name and is empty without one", () => {
  assertEquals(appNameMetaTag("Launchwell"), '<meta name="app-name" content="Launchwell" />');
  assertEquals(
    appNameMetaTag(`Joe's "Best" <Pizza> & Co`),
    '<meta name="app-name" content="Joe&#39;s &quot;Best&quot; &lt;Pizza&gt; &amp; Co" />',
  );
  assertEquals(appNameMetaTag("   "), "");
  assertEquals(appNameMetaTag(undefined), "");
});

Deno.test("readAppName reads the tag, and is null when there is none", () => {
  assertEquals(readAppName(fakeDoc(" Launchwell ")), "Launchwell");
  assertEquals(readAppName(fakeDoc("")), null);
  assertEquals(readAppName(fakeDoc(null)), null);
  assertEquals(readAppName(undefined), null);
});

Deno.test("onAppNameChange follows brand-loader's live name, and stops after unsubscribe", () => {
  // A Builder rename reaches the sidebar through this event (brand-loader.js),
  // not only after the next publish re-bakes the meta tag.
  const target = new EventTarget();
  const seen: string[] = [];
  const stop = onAppNameChange((name) => seen.push(name), target);
  target.dispatchEvent(new CustomEvent(APP_NAME_EVENT, { detail: { name: " Battle Station " } }));
  target.dispatchEvent(new CustomEvent(APP_NAME_EVENT, { detail: { name: "" } }));
  target.dispatchEvent(new CustomEvent(APP_NAME_EVENT, { detail: {} }));
  stop();
  target.dispatchEvent(new CustomEvent(APP_NAME_EVENT, { detail: { name: "After stop" } }));
  assertEquals(seen, ["Battle Station"]);
});
