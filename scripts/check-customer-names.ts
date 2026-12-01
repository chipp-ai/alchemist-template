#!/usr/bin/env -S deno run --no-config --no-lock --allow-read=. --allow-run=git
/**
 * Customer-name guard for this public template (client confidentiality).
 *
 * WHY. This repository is public and is the starting point of every Chipp
 * project, so everything in it (code, comments, docs, agent rules) is read
 * by the public and by every customer's coding agent. A review on
 * 2026-12-01 found comments here naming a real Chipp customer, the paths of
 * that customer's private repository and its ticket keys. They were
 * replaced with "a customer app" / "a customer repo". This check keeps
 * them, and any other customer's name, from coming back.
 *
 * HOW. Every tracked text file is split into lowercase alphanumeric words,
 * and every run of one to three adjacent words is hashed and compared with
 * DENYLIST below. The denylist holds hashes, not names, because a list of
 * customer names in a public repository would itself disclose who Chipp's
 * customers are. The hash is not a secret: it only keeps the names out of a
 * casual read.
 *
 * WHERE IT RUNS. .github/workflows/customer-names.yml, on every push and
 * pull request to this repository only (a project made from the template
 * may of course name its own company, so the job is skipped there).
 * Locally: deno run --no-config --no-lock --allow-read=. --allow-run=git scripts/check-customer-names.ts
 *
 * HOW TO ADD A NAME. Print its hash and add the hash to DENYLIST with no
 * comment naming the customer:
 *   deno run --no-config --no-lock --allow-read=. --allow-run=git scripts/check-customer-names.ts --hash "Company Name"
 * Up to three words; punctuation and case do not matter ("acme.com" is the
 * two words "acme com"). Add the email or web domain's first label and any
 * internal identifier too (a ticket key prefix, a project nickname). The
 * plaintext list lives in the private chipp-deno repo, in
 * src/__tests__/lint/no_customer_names_in_agent_surfaces_lint_test.ts; add a
 * new name there as well.
 *
 * When a hit is a genuine generic word, reword the line: there is no
 * allowlist, on purpose.
 */

/** 64-bit FNV-1a + djb2 over ASCII, the same hash chipp-deno's PII lints use. */
export function hash64(text: string): string {
  let a = 0x811c9dc5;
  let b = 5381;
  for (let i = 0; i < text.length; i++) {
    const byte = text.charCodeAt(i) & 0xff;
    a = Math.imul(a ^ byte, 0x01000193) >>> 0;
    b = (Math.imul(b, 33) ^ byte) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/** Lowercase alphanumeric words joined by one space: "Acme, Inc." -> "acme inc". */
export function normalize(text: string): string {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).join(" ");
}

const DENYLIST = new Set<string>([
  // 2026-12-01 review: the customers named in chipp-deno's plaintext list.
  "24db9e42d43487fe",
  "f0c1dca09fa997be",
  "693319557598c495",
  "c02d665c58c99f12",
  "54d3d84072238a32",
  "3e0cbcd86d9b1292",
  "1400506a5c1713e2",
  "3a053f67b40b646f",
  "28d79d207c703abc",
  "51b67c977c728857",
  "87ce2bc99e844fad",
  "398184c0733541e8",
  "4a5e8e9c3b34c40a",
  "7712259422a52796",
  "74d9a71a9e91c242",
  "4057f2da4890a8fa",
  "09a88e479d45b15d",
  "eeb7d8e88595b0a2",
  "0ffbab5722be9733",
  "f2cf5c39d60e0e57",
  "5ce029617c714b81",
  "334784415296cd11",
]);

const MAX_WORDS = 3;
const MAX_BYTES = 4 * 1024 * 1024;
const SKIP =
  /(^|\/)(deno\.lock|package-lock\.json)$|\.(png|jpe?g|gif|webp|ico|woff2?|ttf|otf|pdf|zip|gz|mp4|mp3)$/i;
const SELF = "scripts/check-customer-names.ts";

/** Pure: "line N" for every denylisted run of words in one file's text. */
export function findHits(text: string): number[] {
  const words: { w: string; index: number }[] = [];
  const re = /[A-Za-z0-9]+/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    words.push({ w: m[0].toLowerCase(), index: m.index });
  }
  const lines: number[] = [];
  for (let i = 0; i < words.length; i++) {
    let key = "";
    for (let n = 0; n < MAX_WORDS && i + n < words.length; n++) {
      key = n === 0 ? words[i].w : `${key} ${words[i + n].w}`;
      if (DENYLIST.has(hash64(key))) {
        lines.push(text.slice(0, words[i].index).split("\n").length);
        break;
      }
    }
  }
  return lines;
}

if (import.meta.main) {
  const at = Deno.args.indexOf("--hash");
  if (at >= 0) {
    const name = normalize(Deno.args[at + 1] ?? "");
    if (!name || name.split(" ").length > MAX_WORDS) {
      console.error(`Pass a name of one to ${MAX_WORDS} words.`);
      Deno.exit(2);
    }
    console.log(`"${hash64(name)}", // added ${new Date().toISOString().slice(0, 10)}`);
    Deno.exit(0);
  }
  const out = await new Deno.Command("git", { args: ["ls-files", "-z"], stdout: "piped" }).output();
  const files = new TextDecoder().decode(out.stdout).split("\0").filter((f) =>
    f && f !== SELF && !SKIP.test(f)
  );
  const offenders: string[] = [];
  for (const f of files) {
    let bytes: Uint8Array;
    try {
      bytes = await Deno.readFile(f);
    } catch {
      continue; // deleted in the working tree, or a submodule path
    }
    if (bytes.length > MAX_BYTES || bytes.subarray(0, 8000).includes(0)) continue;
    for (const line of findHits(new TextDecoder().decode(bytes))) offenders.push(`${f}:${line}`);
  }
  if (offenders.length > 0) {
    console.error(
      "A real Chipp customer's name or identifier is in this public template. Replace it with a generic\n" +
        'phrase ("a customer app", "a customer repo") or a clearly fictional example (Acme Freight):\n' +
        offenders.join("\n"),
    );
    Deno.exit(1);
  }
  console.log(`check-customer-names: ${files.length} files clean.`);
}
