#!/usr/bin/env -S deno run --no-check --no-lock --allow-read --allow-run=git
/**
 * Fast added-line strict-type guard for new non-test TypeScript and Svelte code.
 *
 * Checks only lines added in the diff (`--base <ref> --head <ref>`, defaulting
 * to `HEAD~1..HEAD`), so existing template code never blocks a push.
 *
 * Rules:
 *   - no-explicit-any: reject explicit `any` annotations, casts, and common
 *     generic containers (`Record<string, any>`, `Promise<any>`, etc.).
 *   - no-bracket-string-write: reject stringly-typed mutations like
 *     `data["name"] = value` on non-map/header objects.
 *
 * Escape hatch: add `// lint-allow <rule-id>: <reason>` on the same line or
 * the line directly above.
 *
 * Usage:
 *   deno run --no-check --no-lock --allow-read --allow-run=git \
 *     scripts/check-strict-types.ts [--base <ref>] [--head <ref>]
 *   deno run --no-check --no-lock --allow-read --allow-run=git \
 *     scripts/check-strict-types.ts --self-test
 */

interface Rule {
  id: string;
  violates: (line: string) => boolean;
  message: string;
  bad: string[];
  good: string[];
}

const ALLOW_RE = /lint-allow ([a-z0-9-]+(?:\s*,\s*[a-z0-9-]+)*)\s*:\s*\S{2,}/;

function isTestPath(path: string): boolean {
  return /(_test|\.test|\.spec)\.(ts|tsx|mts|js)$/.test(path) || path.includes("/__tests__/");
}

function appliesTo(path: string): boolean {
  return /^(?:src\/|web\/src\/|app\.ts$|main\.ts$)/.test(path) &&
    /\.(ts|tsx|mts|svelte)$/.test(path) &&
    !isTestPath(path) &&
    !/\.d\.ts$|\.generated\./.test(path);
}

function isCommentLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith("//") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("<!--");
}

function stripStringsAndLineComments(line: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

function allowedHere(ruleId: string, lines: string[], index: number): boolean {
  for (const i of [index, index - 1]) {
    const m = i >= 0 ? ALLOW_RE.exec(lines[i] ?? "") : null;
    if (m && m[1].split(",").map((s) => s.trim()).includes(ruleId)) return true;
  }
  return false;
}

const RULES: Rule[] = [
  {
    id: "no-explicit-any",
    violates: (line) => {
      const code = stripStringsAndLineComments(line);
      return (
        /\bas\s+any\b/.test(code) ||
        /:\s*any(?:\[\])?(?=\s*[,;)=\]|&?]|$)/.test(code) ||
        /\b(?:Record|Array|ReadonlyArray|Promise|Map|Set|Kysely|Transaction)<[^>\n]*\bany\b/.test(code)
      );
    },
    message:
      "Avoid explicit `any` in new non-test code. Use `unknown` with narrowing, a typed interface, or a Zod schema. " +
      "If an untyped external API forces it, add `// lint-allow no-explicit-any: <reason>`.",
    bad: [
      "const data = raw as any;",
      "export function handle(input: any): void {",
      "const bag: Record<string, any> = {};",
    ],
    good: [
      "const data: unknown = JSON.parse(raw);",
      'const msg = "as any string literal";',
      "const company: string = 'chipp';",
    ],
  },
  {
    id: "no-bracket-string-write",
    violates: (line) => {
      const code = line.replace(/\/\/.*$/, "");
      const m = /\b([a-zA-Z_$][\w$]*)\[["']([a-zA-Z_$][\w$]*)["']\]\s*=(?!=)/.exec(code);
      if (!m) return false;
      const obj = m[1];
      if (/^(?:env|headers|dataset|style|globalThis|window|localStorage|sessionStorage|params|searchParams)$/i.test(obj)) {
        return false;
      }
      return true;
    },
    message:
      "Avoid stringly-typed bracket writes like `data[\"name\"] = value`. Define a typed interface and use dot access (`data.name = value`) or a `Map`. " +
      "Use `// lint-allow no-bracket-string-write: <reason>` if dynamic key mutation is intentional.",
    bad: [
      'data["name"] = value;',
      "payload['status'] = 'ok';",
    ],
    good: [
      "data.name = value;",
      'headers["x-custom"] = "1";',
      'if (data["name"] === "ok") {}',
    ],
  },
];

interface Finding {
  rule: string;
  path: string;
  line: number;
  text: string;
}

function lintText(path: string, text: string, added: Set<number> | null): Finding[] {
  if (!appliesTo(path)) return [];
  const lines = text.split("\n");
  const out: Finding[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (added && !added.has(i + 1)) continue;
    const line = lines[i];
    if (isCommentLine(line)) continue;
    for (const rule of RULES) {
      if (!rule.violates(line)) continue;
      if (allowedHere(rule.id, lines, i)) continue;
      out.push({ rule: rule.id, path, line: i + 1, text: line.trim().slice(0, 160) });
    }
  }
  return out;
}

async function git(args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const out = await new Deno.Command("git", { args, stdout: "piped", stderr: "piped" }).output();
  return {
    ok: out.success,
    stdout: new TextDecoder().decode(out.stdout),
    stderr: new TextDecoder().decode(out.stderr),
  };
}

function parseAddedLines(diff: string): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  let currentPath: string | null = null;
  let lineNo = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/")) {
      currentPath = line.slice("+++ b/".length);
      continue;
    }
    if (line.startsWith("+++ /dev/null")) {
      currentPath = null;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      lineNo = Number(hunk[1]);
      continue;
    }
    if (!currentPath) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      let set = map.get(currentPath);
      if (!set) {
        set = new Set<number>();
        map.set(currentPath, set);
      }
      set.add(lineNo);
      lineNo++;
    } else if (!line.startsWith("-") && !line.startsWith("\\")) {
      lineNo++;
    }
  }
  return map;
}

function selfTest(): number {
  let failures = 0;
  for (const rule of RULES) {
    for (const bad of rule.bad) {
      const f = lintText("src/services/sample.ts", bad, null);
      if (!f.some((x) => x.rule === rule.id)) {
        console.error(`[check-strict-types] FAIL: ${rule.id} missed bad sample: ${bad}`);
        failures++;
      }
      const allowed = lintText("src/services/sample.ts", `// lint-allow ${rule.id}: test\n${bad}`, null);
      if (allowed.some((x) => x.rule === rule.id)) {
        console.error(`[check-strict-types] FAIL: ${rule.id} ignored lint-allow on: ${bad}`);
        failures++;
      }
    }
    for (const good of rule.good) {
      const f = lintText("src/services/sample.ts", good, null);
      if (f.some((x) => x.rule === rule.id)) {
        console.error(`[check-strict-types] FAIL: ${rule.id} false-positive on: ${good}`);
        failures++;
      }
    }
  }
  if (failures > 0) return 1;
  console.log(`[check-strict-types] self-test ok (${RULES.length} rules).`);
  return 0;
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<number> {
  if (Deno.args.includes("--self-test")) return selfTest();

  const head = flag(Deno.args, "--head") ?? "HEAD";
  const baseArg = flag(Deno.args, "--base");
  const base = baseArg && !/^0+$/.test(baseArg) ? baseArg : `${head}~1`;

  const verify = await git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (!verify.ok) {
    console.log(`[check-strict-types] base ${base} not present in history; skipping diff lint.`);
    return 0;
  }

  // Prefer three-dot diff when merge-base exists; fall back to two-dot on shallow clones.
  const mb = await git(["merge-base", base, head]);
  const range = mb.ok ? `${base}...${head}` : `${base}..${head}`;
  const diff = await git(["diff", "--no-color", "-U0", "--diff-filter=AM", range]);
  if (!diff.ok) {
    console.error(`[check-strict-types] git diff ${range} failed:\n${diff.stderr}`);
    return 0;
  }

  const addedByPath = parseAddedLines(diff.stdout);
  const findings: Finding[] = [];
  for (const [path, added] of addedByPath) {
    if (!appliesTo(path)) continue;
    let text: string;
    try {
      text = await Deno.readTextFile(path);
    } catch {
      continue;
    }
    findings.push(...lintText(path, text, added));
  }

  if (findings.length === 0) {
    console.log("[check-strict-types] no problems found.");
    return 0;
  }

  const byRule = new Map<string, Finding[]>();
  for (const f of findings) {
    const list = byRule.get(f.rule) ?? [];
    list.push(f);
    byRule.set(f.rule, list);
  }
  for (const [ruleId, list] of byRule) {
    const rule = RULES.find((r) => r.id === ruleId);
    console.error(`\n[${ruleId}] ${rule?.message ?? ""}`);
    for (const f of list) {
      console.error(`  ${f.path}:${f.line}  ${f.text}`);
    }
  }
  console.error(`\n[check-strict-types] ${findings.length} finding(s).`);
  return 1;
}

if (import.meta.main) Deno.exit(await main());
