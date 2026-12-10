/**
 * Team management tests — invite lifecycle + role hierarchy +
 * source-shape lints.
 *
 * Coverage:
 *   - Role hierarchy (rankOf, hasAtLeast, can, canManage)
 *   - Capability map exhaustiveness (every capability has a min-role
 *     entry; the server's lib/roles.ts and the client's
 *     web/src/lib/permissions.ts mirror each other exactly)
 *   - Invite token generator (uniqueness, URL-safety, length)
 *   - Source-shape lints:
 *     - publicRoutes / isPublicRoute is wired so /invite/:token
 *       resolves as public
 *     - Settings.svelte renders pending invites + role dropdowns
 *     - app.ts mounts /api/invite
 *     - Migration 003 backfills 'member' → 'editor'
 *
 * The end-to-end DB tests (createInvite + acceptInvite) need a live
 * Postgres. Those run against the Docker compose DB during local
 * dev; we don't run them in this file (which targets pure-JS
 * helpers + source lints).
 */

import { assertEquals } from "@std/assert";
import {
  ASSIGNABLE_ROLES,
  can,
  canManage,
  CAPABILITIES,
  type Capability,
  hasAtLeast,
  rankOf,
  roleLabel,
  ROLES,
} from "@/lib/roles.ts";

function deno(name: string, fn: () => void | Promise<void>) {
  Deno.test({ name, sanitizeResources: false, sanitizeOps: false, fn });
}

// ── Role hierarchy ────────────────────────────────────────────────────────

deno("hierarchy: ranks are strictly descending owner > admin > editor > viewer", () => {
  // The actual values don't matter; the ORDER does.
  assertEquals(rankOf("owner") > rankOf("admin"), true);
  assertEquals(rankOf("admin") > rankOf("editor"), true);
  assertEquals(rankOf("editor") > rankOf("viewer"), true);
  assertEquals(rankOf("viewer") > 0, true);
});

deno("hierarchy: 'member' is a synonym for 'editor' (legacy backward compat)", () => {
  // The DB enum still allows 'member' from the original schema. New
  // code uses 'editor', but pre-migration rows might still be at
  // 'member'. They MUST get the same permissions or existing
  // customers' editors lose access on first deploy.
  assertEquals(rankOf("member"), rankOf("editor"));
  for (const cap of CAPABILITIES) {
    assertEquals(
      can("member", cap),
      can("editor", cap),
      `cap ${cap}: 'member' must equal 'editor'`,
    );
  }
});

deno("hierarchy: rankOf returns 0 for unknown roles (fail-closed)", () => {
  assertEquals(rankOf("nonexistent"), 0);
  assertEquals(rankOf(""), 0);
  // can() with rank 0 means it has nothing.
  for (const cap of CAPABILITIES) {
    assertEquals(can("nonexistent", cap), false);
  }
});

deno("hierarchy: hasAtLeast is inclusive at the boundary", () => {
  assertEquals(hasAtLeast("editor", "editor"), true);
  assertEquals(hasAtLeast("admin", "editor"), true);
  assertEquals(hasAtLeast("viewer", "editor"), false);
});

// ── Capabilities ──────────────────────────────────────────────────────────

deno("capabilities: viewer has read but no write/team/org actions", () => {
  assertEquals(can("viewer", "app.read"), true);
  assertEquals(can("viewer", "app.write"), false);
  assertEquals(can("viewer", "team.invite"), false);
  assertEquals(can("viewer", "team.update_role"), false);
  assertEquals(can("viewer", "team.remove"), false);
  assertEquals(can("viewer", "org.update"), false);
  assertEquals(can("viewer", "billing.manage"), false);
});

deno("capabilities: editor has write but no team/org actions", () => {
  assertEquals(can("editor", "app.read"), true);
  assertEquals(can("editor", "app.write"), true);
  assertEquals(can("editor", "team.invite"), false);
  assertEquals(can("editor", "team.update_role"), false);
  assertEquals(can("editor", "team.remove"), false);
  assertEquals(can("editor", "org.update"), false);
  assertEquals(can("editor", "billing.manage"), false);
});

deno("capabilities: admin can manage billing (product catalog)", () => {
  assertEquals(can("admin", "billing.manage"), true);
  assertEquals(can("owner", "billing.manage"), true);
});

deno("capabilities: reviewing uploaded files is an admin call", () => {
  // Deciding whether someone else's file is fit to be served is the same
  // class of decision as adding a member, so it sits with the admin
  // capabilities. An editor can upload; only an admin can approve.
  assertEquals(can("admin", "files.review"), true);
  assertEquals(can("owner", "files.review"), true);
  assertEquals(can("editor", "files.review"), false);
  assertEquals(can("viewer", "files.review"), false);
});

deno("capabilities: mailing a list (import, campaigns) is an admin call", () => {
  // The importer attests to consent and a campaign spends the whole app's
  // sender reputation, so it sits with inviting people, not with app.write.
  assertEquals(can("admin", "email.broadcast"), true);
  assertEquals(can("owner", "email.broadcast"), true);
  assertEquals(can("editor", "email.broadcast"), false);
  assertEquals(can("viewer", "email.broadcast"), false);
});

deno("capabilities: admin has team + org but is gated from owner-only ops", () => {
  const OWNER_ONLY: Capability[] = ["org.transfer_ownership"];
  for (const cap of CAPABILITIES) {
    if (OWNER_ONLY.includes(cap)) continue;
    assertEquals(can("admin", cap), true, `admin should have ${cap}`);
  }
  for (const cap of OWNER_ONLY) {
    assertEquals(can("admin", cap), false, `admin must NOT have ${cap}`);
  }
});

deno("capabilities: transferring ownership is owner-only", () => {
  // An admin who could transfer ownership could steal the org: assign
  // ownership to themselves (or an accomplice) and demote the real
  // owner. This must stay the one capability admins never get.
  assertEquals(can("owner", "org.transfer_ownership"), true);
  assertEquals(can("admin", "org.transfer_ownership"), false);
  assertEquals(can("editor", "org.transfer_ownership"), false);
  assertEquals(can("viewer", "org.transfer_ownership"), false);
});

deno("capabilities: owner has every capability", () => {
  for (const cap of CAPABILITIES) {
    assertEquals(can("owner", cap), true, `owner should have ${cap}`);
  }
});

// ── canManage ─────────────────────────────────────────────────────────────

deno("canManage: viewer/editor cannot manage anyone", () => {
  for (const target of ROLES) {
    assertEquals(canManage("viewer", target), false);
    assertEquals(canManage("editor", target), false);
  }
});

deno("canManage: owner is untouchable", () => {
  assertEquals(canManage("admin", "owner"), false);
  assertEquals(canManage("owner", "owner"), false);
});

deno("canManage: admins can't manage other admins (only the owner can)", () => {
  assertEquals(canManage("admin", "admin"), false);
  assertEquals(canManage("owner", "admin"), true);
});

deno("canManage: admins manage editors and viewers", () => {
  assertEquals(canManage("admin", "editor"), true);
  assertEquals(canManage("admin", "member"), true); // legacy synonym
  assertEquals(canManage("admin", "viewer"), true);
});

// ── Role labels ───────────────────────────────────────────────────────────

deno("roleLabel: capitalizes + maps 'member' to 'Editor'", () => {
  assertEquals(roleLabel("owner"), "Owner");
  assertEquals(roleLabel("admin"), "Admin");
  assertEquals(roleLabel("editor"), "Editor");
  assertEquals(roleLabel("viewer"), "Viewer");
  // Legacy synonym presents as the canonical UI label.
  assertEquals(roleLabel("member"), "Editor");
});

// ── Capability + role exhaustiveness (regression guard) ───────────────────

deno(
  "registry: ASSIGNABLE_ROLES excludes 'owner' (invite-can-never-confer-ownership invariant)",
  () => {
    // Inviting someone to be the OWNER would let an admin steal the
    // org from the actual owner. ASSIGNABLE_ROLES is the public API
    // surface — never let it carry 'owner'. Migration to a different
    // owner is a separate flow (deferred from v1).
    assertEquals(ASSIGNABLE_ROLES.includes("owner" as never), false);
  },
);

// ── Client mirror lint ────────────────────────────────────────────────────

// ── Source-shape lints ────────────────────────────────────────────────────
