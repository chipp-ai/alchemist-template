/**
 * Type-check a Deno module graph with the native TypeScript 7 compiler
 * ("tsgo"), the default engine behind `scripts/check-project.ts`.
 *
 * WHY
 * ---
 * `deno check` runs the JavaScript TypeScript compiler inside V8. On this
 * repo's `main.ts` graph (~3,700 local files) that took 112s and 6.3GB.
 * The Go port of the compiler checks the same graph in ~6-7s with the SAME
 * diagnostics (measured 2026-10-08: two planted errors produced 854
 * file:line:code diagnostics from each engine, identical sets).
 *
 * Deno 2.9.7 parses `--unstable-tsgo` but ignores it: the tsgo fork was
 * removed upstream (denoland/deno#33133) and the stock-tsc tsconfig
 * generator (`cli/tools/installer/npm_compat.rs`) is unwired. So this file
 * does what that generator would: it turns `deno info --json` into a plain
 * tsconfig that stock TypeScript understands.
 *
 * HOW
 * ---
 * 1. `deno info --json <entry>` gives every module, every written import
 *    specifier with what it resolved to, and every npm package with its
 *    unpacked path in Deno's npm cache.
 * 2. npm packages become a pnpm-style tree of SYMLINKS into that cache
 *    (`npm/<id>/node_modules/<name>`, siblings = its dependencies), read
 *    with `preserveSymlinks` so bare imports inside a package resolve to
 *    the version Deno resolved. Nothing is downloaded.
 * 3. Remote modules (jsr:, https:) are copied to `remote/<host>/<path>` with
 *    `// @ts-nocheck`, because Deno does not report errors in remote code.
 * 4. Every non-relative written specifier gets an exact `paths` entry that
 *    points at the file Deno resolved it to.
 * 5. Diagnostics Deno suppresses (`DENO_IGNORED_DIAGNOSTIC_CODES`) and
 *    diagnostics outside the repo are dropped, as Deno does.
 *
 * KNOWN GAP: Deno's TypeScript fork drops the `@types/node` copies of
 * globals Deno already declares (`TYPES_NODE_IGNORABLE_NAMES` in
 * cli/tsc/mod.rs). Stock TypeScript merges them instead. No diagnostic
 * differed on this repo, and nightly CI runs BOTH engines so a divergence
 * shows up as one engine failing while the other passes.
 */

/** Pinned native compiler. Bump together with a parity run of both engines
 * (`CHECK_ENGINE=tsgo` and `CHECK_ENGINE=deno` on `main.ts`). */
export const TS_NATIVE_VERSION = "7.0.2";
/** `@types/node` loaded for `node:` imports (Deno bundles its own copy). */
export const TYPES_NODE_VERSION = "22.20.5";

/** Diagnostic codes Deno never reports. Copied from
 * `IGNORED_DIAGNOSTIC_CODES` in denoland/deno `cli/tsc/mod.rs` at v2.9.7;
 * see that file for the reason behind each code. */
export const DENO_IGNORED_DIAGNOSTIC_CODES: ReadonlySet<number> = new Set([
  1452,
  1471,
  1479,
  1543,
  2306,
  2688,
  2792,
  2307,
  2834,
  2835,
  2882,
  5009,
  5055,
  5070,
  6200,
  7016,
  18060,
]);

// ---------------------------------------------------------------------------
// `deno info --json` shape (only the fields read here)
// ---------------------------------------------------------------------------

export interface InfoResolution {
  specifier?: string;
}

export interface InfoDependency {
  specifier: string;
  code?: InfoResolution;
  type?: InfoResolution;
}

export interface InfoModule {
  specifier: string;
  kind?: string;
  local?: string;
  mediaType?: string;
  npmPackage?: string;
  dependencies?: InfoDependency[];
  typesDependency?: { specifier?: string; dependency?: InfoResolution };
  /** Set (with no `local`) when Deno could not load the module. */
  error?: string;
}

export interface InfoNpmPackage {
  name: string;
  version: string;
  dependencies?: string[];
  localPath?: string;
}

export interface DenoInfo {
  modules?: InfoModule[];
  redirects?: Record<string, string>;
  npmPackages?: Record<string, InfoNpmPackage>;
}

/** Union several `deno info` documents (one per entry point). */
export function mergeInfos(infos: DenoInfo[]): DenoInfo {
  const modules = new Map<string, InfoModule>();
  const redirects: Record<string, string> = {};
  const npmPackages: Record<string, InfoNpmPackage> = {};
  for (const info of infos) {
    for (const m of info.modules ?? []) if (!modules.has(m.specifier)) modules.set(m.specifier, m);
    Object.assign(redirects, info.redirects ?? {});
    Object.assign(npmPackages, info.npmPackages ?? {});
  }
  return { modules: [...modules.values()], redirects, npmPackages };
}

// ---------------------------------------------------------------------------
// npm package entry resolution (package.json "exports" / "types")
// ---------------------------------------------------------------------------

const EXPORT_CONDITIONS = ["types", "deno", "import", "module", "default", "node", "require"];

/** Every target a conditional export offers, in condition priority order. */
function allExportTargets(target: unknown, out: string[] = []): string[] {
  if (typeof target === "string") {
    if (!out.includes(target)) out.push(target);
  } else if (Array.isArray(target)) {
    for (const t of target) allExportTargets(t, out);
  } else if (target && typeof target === "object") {
    const obj = target as Record<string, unknown>;
    for (const c of EXPORT_CONDITIONS) if (c in obj) allExportTargets(obj[c], out);
  }
  return out;
}

/**
 * All candidate paths (relative to the package dir) for `subpath`, best
 * first. The caller takes the first one that resolves to a real file: a
 * `types` pattern such as `"./*": { "types": "./dist/esm/*.d.ts" }` applied
 * to `server/mcp.js` names `mcp.js.d.ts`, which does not exist, and
 * TypeScript then falls through to the `import` target (2026-10-08,
 * @modelcontextprotocol/sdk in alchemist-template).
 */
export function resolvePackageEntryCandidates(
  pkgJson: Record<string, unknown>,
  subpath: string,
): string[] {
  const key = subpath ? `./${subpath}` : ".";
  const out: string[] = [];
  let exp = pkgJson.exports;
  if (exp !== undefined && exp !== null) {
    if (
      typeof exp === "string" || Array.isArray(exp) ||
      (typeof exp === "object" && !Object.keys(exp as object).some((k) => k.startsWith(".")))
    ) {
      exp = { ".": exp };
    }
    const map = exp as Record<string, unknown>;
    if (key in map) allExportTargets(map[key], out);
    for (const [pattern, target] of Object.entries(map)) {
      const star = pattern.indexOf("*");
      if (star < 0) continue;
      const pre = pattern.slice(0, star);
      const post = pattern.slice(star + 1);
      if (key.startsWith(pre) && key.endsWith(post) && key.length >= pre.length + post.length) {
        const matched = key.slice(pre.length, key.length - post.length);
        for (const t of allExportTargets(target)) {
          const r = t.replaceAll("*", matched);
          if (!out.includes(r)) out.push(r);
        }
      }
    }
  }
  if (!subpath) {
    const t = pkgJson.types ?? pkgJson.typings;
    if (typeof t === "string" && !out.includes(t)) out.push(t);
  }
  return out;
}

/** The best candidate from {@link resolvePackageEntryCandidates}, or null
 * when the package does not say (the caller falls back to the subpath). */
export function resolvePackageEntry(
  pkgJson: Record<string, unknown>,
  subpath: string,
): string | null {
  return resolvePackageEntryCandidates(pkgJson, subpath)[0] ?? null;
}

// ---------------------------------------------------------------------------
// Diagnostics
// ---------------------------------------------------------------------------

export interface TscDiagnostic {
  /** Path exactly as tsc printed it (relative to tsc's cwd), or null for a
   * global diagnostic (config errors). */
  file: string | null;
  line: number;
  column: number;
  code: number;
  /** The full diagnostic text including continuation lines. */
  text: string;
}

const DIAG_RE = /^(.+?)\((\d+),(\d+)\): error TS(\d+): /;
const GLOBAL_DIAG_RE = /^error TS(\d+): /;

/** Parse `tsc --pretty false` output. Continuation lines (indented) are
 * appended to the diagnostic above them. */
export function parseTscDiagnostics(output: string): TscDiagnostic[] {
  const diags: TscDiagnostic[] = [];
  for (const line of output.split("\n")) {
    const m = DIAG_RE.exec(line);
    if (m) {
      diags.push({ file: m[1], line: +m[2], column: +m[3], code: +m[4], text: line });
      continue;
    }
    const g = GLOBAL_DIAG_RE.exec(line);
    if (g) {
      diags.push({ file: null, line: 0, column: 0, code: +g[1], text: line });
      continue;
    }
    if (diags.length > 0 && /^\s+\S/.test(line)) diags[diags.length - 1].text += `\n${line}`;
  }
  return diags;
}

/** Keep the diagnostics Deno would report: not an ignored code, and (for
 * file diagnostics) inside the repo but outside the generated project. */
export function filterLikeDeno(
  diags: TscDiagnostic[],
  opts: { repoRoot: string; generatedRoot: string; resolve: (file: string) => string },
): TscDiagnostic[] {
  return diags.filter((d) => {
    if (DENO_IGNORED_DIAGNOSTIC_CODES.has(d.code)) return false;
    if (d.file === null) return true;
    const abs = opts.resolve(d.file);
    if (abs.startsWith(opts.generatedRoot + "/")) return false;
    return abs.startsWith(opts.repoRoot + "/");
  });
}

// ---------------------------------------------------------------------------
// Memory plan
// ---------------------------------------------------------------------------

export type TsgoMemoryPlan =
  | { kind: "parallel"; estimateMb: number }
  | { kind: "single-threaded"; estimateMb: number }
  | { kind: "insufficient"; estimateMb: number };

/**
 * Peak RSS measured on the 3,709-file `main.ts` graph (2026-10-08): 5.6GB
 * with the default 4 checkers, 4.6GB `--singleThreaded`. `GOMEMLIMIT` does
 * not lower it (the live heap is that big). These linear fits reproduce
 * both readings; small graphs are dominated by the fixed term.
 */
export function estimateTsgoPeakMb(localFiles: number, singleThreaded: boolean): number {
  return singleThreaded ? 1000 + localFiles : 1500 + Math.round(localFiles * 1.1);
}

/**
 * Parallel mode only when the reading clears its estimate by this factor.
 * The parallel estimate is a linear fit and its real peak swings with the
 * graph's shape; single-threaded peaks lower and steadier. Ticket CI run
 * 43634409467 (2026-11-14) planned parallel for 4,784 files at ~6762MB
 * estimated against 6823MB available (99%); five minutes in, the runner
 * received a shutdown signal (exit 143) and the step gave no verdict. With
 * this margin that batch runs single-threaded (~5784MB, 85%), the mode the
 * 5,458-file main.ts check already used on the same runner. The check is
 * the same; only its parallelism drops when memory is tight.
 */
export const TSGO_PARALLEL_HEADROOM = 1.15;

/**
 * After the memory wait, the tsgo engine still runs single-threaded when the
 * reading is at least this fraction of the single-threaded estimate
 * (`runTsgoCheck`). The estimate is a linear fit (1000MB + 1MB per file) made
 * to be conservative; the alternative is the `deno` engine, which cannot
 * finish main.ts at this size inside the CI step (it OOMs at every batch
 * size, bisects and times out: a certain red with no verdict). Misses seen so
 * far were tiny: nightly 45550226239 (2026-11-25) needed ~6914MB for 5,914
 * files and read 6888MB after the 14 min wait (0.4% short); land CI
 * 45281635666 (2026-11-23) was 30MB short, while the baseline on the same
 * graph with 6896MB available finished with tsgo in 118s. A run that really
 * runs out is killed by a signal, which `runTsgoCheck` already turns into the
 * same fallback as today, so this can only replace a certain timeout with a
 * chance at a verdict.
 */
export const TSGO_SINGLE_STRETCH_FRACTION = 0.95;

/**
 * The stretch `runTsgoCheck` itself allows, once the memory wait is over.
 * Lower than TSGO_SINGLE_STRETCH_FRACTION (which still decides when the wait
 * may stop early) because after the wait the only alternative is the deno
 * engine, a certain timeout. Nightly 48690126383 (2026-12-11, sha 38486621):
 * main.ts reached 6,321 local files, so the estimate (~7,321MB) needed
 * ~6,955MB at 0.95. The step ran about 28 of its 30 minutes and left no
 * verdict: the 14 min wait, then (by every sign; the log was not readable
 * from alchemist-chipp) the deno engine fallback to the step timeout. Two files earlier (0d88dd45, 6,319
 * files, ~6,953MB needed) the same runner passed single-threaded at about
 * that reading, so the real peak sits below the reading; the estimate is the
 * conservative linear fit, and 0.90 keeps one more file from flipping a
 * green run into a timeout. A run that truly runs out is killed by a signal,
 * which `runTsgoCheck` turns into the same fallback as before.
 */
export const TSGO_AFTER_WAIT_STRETCH_FRACTION = 0.90;

export function planTsgoMemory(
  localFiles: number,
  availableMb: number,
  opts: { singleThreaded?: boolean } = {},
): TsgoMemoryPlan {
  if (opts.singleThreaded) {
    const single = estimateTsgoPeakMb(localFiles, true);
    return { kind: availableMb >= single ? "single-threaded" : "insufficient", estimateMb: single };
  }
  const parallel = estimateTsgoPeakMb(localFiles, false);
  if (availableMb >= parallel * TSGO_PARALLEL_HEADROOM) {
    return { kind: "parallel", estimateMb: parallel };
  }
  const single = estimateTsgoPeakMb(localFiles, true);
  if (availableMb >= single) return { kind: "single-threaded", estimateMb: single };
  return { kind: "insufficient", estimateMb: single };
}

export interface WaitForTsgoMemoryOptions {
  localFileCount: number;
  singleThreaded?: boolean;
  /** Ask for the estimate times this factor (an OOM retry wants more). */
  headroom?: number;
  /** Total time to wait. 0 reads memory once and returns. */
  waitMs: number;
  pollMs: number;
  readAvailableMb: () => number;
  log: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * Available memory once the tsgo plan for `localFileCount` files (times
 * `headroom`) fits, or the last reading when the wait runs out (the engine
 * then reports "insufficient" if memory is really short). A CI runner shares
 * its host with sibling jobs, so memory is often short for a few minutes and
 * then frees up.
 */
export async function waitForTsgoMemory(opts: WaitForTsgoMemoryOptions): Promise<number> {
  const headroom = opts.headroom ?? 1;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const plan = (availableMb: number) =>
    planTsgoMemory(opts.localFileCount, availableMb / headroom, {
      singleThreaded: opts.singleThreaded,
    });
  // Stop waiting once memory is within TSGO_SINGLE_STRETCH_FRACTION of the
  // single-threaded estimate: `runTsgoCheck` runs single-threaded at that
  // level anyway, so more waiting only adds time (2026-12-04,
  // docs/typecheck-cost-2026-12-04.md). Every nightly typecheck on
  // GitHub-hosted runners read 6,384 to 6,672MB against a ~7,120MB estimate
  // (6,100 files), waited the full 840 s, read ~6,950MB (no sibling job frees
  // memory on a dedicated 7.9GB runner), and then ran in 80 to 141 s:
  // 14 minutes of the typecheck job's ~16.5, and the longest path of the
  // whole nightly (runs 47189297478 to 47236513708, 2026-12-03/04).
  // Only for a first attempt: a retry that asks for headroom (> 1, after an
  // OOM kill) wants the full amount and keeps the strict rule.
  const fits = (availableMb: number) => {
    const p = plan(availableMb);
    if (p.kind !== "insufficient") return true;
    return headroom === 1 && availableMb >= p.estimateMb * TSGO_SINGLE_STRETCH_FRACTION;
  };
  // PLATEAU STOP (2026-12-11, release speed). Nightly 48696381479 (sha
  // 7c1c6e90, dedicated 7.9GB hosted runner): 6,469MB at the start, 6,945MB
  // after 60 s, then flat (6,946 to 6,957MB) for four more minutes until it
  // crossed the 0.95 line by 1MB at 300 s; tsgo then passed in 107 s. Five of
  // the job's 7.5 minutes were waiting for memory no sibling job would free.
  // So stop once the reading grew under PLATEAU_MB over the last minute AND
  // already clears TSGO_AFTER_WAIT_STRETCH_FRACTION of the single-threaded
  // estimate, which is exactly what `runTsgoCheck` accepts after a wait: the
  // run goes to tsgo, never to the deno-engine fallback (a certain red). On a
  // shared host where a sibling job is still freeing memory the reading is
  // still climbing, so the wait goes on. First attempt only, like `fits`.
  const PLATEAU_MB = 64;
  const plateaued = (availableMb: number, minuteAgoMb: number | null) => {
    if (headroom !== 1 || minuteAgoMb === null) return false;
    if (availableMb - minuteAgoMb >= PLATEAU_MB) return false;
    return availableMb >= plan(availableMb).estimateMb * TSGO_AFTER_WAIT_STRETCH_FRACTION;
  };
  const deadline = now() + Math.max(0, opts.waitMs);
  let available = opts.readAvailableMb();
  let announced = false;
  const startedAt = now();
  let lastReport = startedAt;
  // Readings with their time, to compare against the one a minute ago.
  const readings: { at: number; mb: number }[] = [{ at: startedAt, mb: available }];
  const minuteAgo = (): number | null => {
    const cutoff = now() - 60_000;
    let found: number | null = null;
    for (const r of readings) if (r.at <= cutoff) found = r.mb;
    return found;
  };
  while (!fits(available) && !plateaued(available, minuteAgo()) && now() < deadline) {
    if (!announced) {
      const need = Math.round(plan(available).estimateMb * headroom);
      opts.log(`waiting for memory (~${need}MB needed, ${Math.round(available)}MB available)`);
      announced = true;
    }
    await sleep(opts.pollMs);
    available = opts.readAvailableMb();
    readings.push({ at: now(), mb: available });
    // One reading a minute, so a CI log shows whether waiting ever helps.
    if (now() - lastReport >= 60_000) {
      lastReport = now();
      opts.log(
        `still waiting: ${Math.round(available)}MB available after ${
          Math.round((lastReport - startedAt) / 1000)
        }s`,
      );
    }
  }
  if (announced) {
    opts.log(
      `${Math.round(available)}MB available after the wait (${
        Math.round((now() - startedAt) / 1000)
      }s)`,
    );
  }
  return available;
}

// ---------------------------------------------------------------------------
// Project generation
// ---------------------------------------------------------------------------

const MEDIA_EXT: Record<string, string> = {
  Dts: ".d.ts",
  Dmts: ".d.mts",
  Dcts: ".d.cts",
  TypeScript: ".ts",
  Mts: ".mts",
  Cts: ".cts",
  Tsx: ".tsx",
  JavaScript: ".js",
  Mjs: ".mjs",
  Cjs: ".cjs",
  Jsx: ".jsx",
  Json: ".json",
};
const SCRIPT_MEDIA = new Set([
  "TypeScript",
  "Mts",
  "Cts",
  "Tsx",
  "JavaScript",
  "Mjs",
  "Cjs",
  "Jsx",
]);
const AMBIENT_MODULE_RE = /^\s*declare\s+module\s+['"]([^'"]+)['"]/m;
const TOP_LEVEL_MODULE_SYNTAX_RE = /^(export|import)\s/m;

/** Compiler options Deno reads from deno.json that must not pass through:
 * we supply the libs and type roots ourselves. */
const OWNED_COMPILER_OPTIONS = new Set(["lib", "types", "typeRoots"]);

export interface GenerateOptions {
  info: DenoInfo;
  repoRoot: string;
  outDir: string;
  /**
   * Where the npm symlink tree and the remote-module mirror go (default:
   * `outDir`). Projects that reference each other (scripts/check-packages.ts)
   * must share one: with `preserveSymlinks`, the same npm package under two
   * paths is two different packages to the checker, and a `postgres.Sql`
   * from one project is not assignable to the other's (TS2345, measured
   * 2026-12-04 before this option existed).
   */
  sharedDir?: string;
  /** `compilerOptions` from deno.json, passed through except `lib`/`types`. */
  denoCompilerOptions: Record<string, unknown>;
  /** Output of `deno types` (the Deno namespace + web globals). */
  denoTypes: string;
  /** npm package id of `@types/node` inside `info.npmPackages`. */
  typesNodeId: string | null;
}

export interface GeneratedProject {
  tsconfigPath: string;
  localFiles: string[];
  /** Remote modules (jsr:, https:) mirrored for this graph, absolute paths. */
  remoteFiles: string[];
  pathCount: number;
}

function exists(p: string): boolean {
  try {
    Deno.statSync(p);
    return true;
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return Deno.statSync(p).isFile;
  } catch {
    return false;
  }
}

function readJson(p: string): Record<string, unknown> {
  try {
    return JSON.parse(Deno.readTextFileSync(p));
  } catch {
    return {};
  }
}

function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

function join(...parts: string[]): string {
  return parts.join("/").replace(/\/+/g, "/").replace(/\/\.\//g, "/");
}

/** 32-bit FNV-1a, hex. Only needs to be stable and spread, not secure. */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/**
 * A directory name for an npm package id. Ids carry their resolved peer
 * dependencies (`@electric-sql/pglite-socket@0.2.8_@electric-sql+pglite@...`)
 * and can exceed the 255-byte filename limit (2026-10-08, a customer repo),
 * so a long id keeps its leading `name@version` plus a hash of the whole id.
 */
export function escapeId(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, "+");
  if (safe.length <= 100) return safe;
  return `${safe.slice(0, 80)}+${fnv1a(id)}`;
}

/** Map a JS file or package dir to the declaration TypeScript would load. */
function declarationFor(p: string): string | null {
  try {
    if (Deno.statSync(p).isDirectory) {
      const pj = readJson(join(p, "package.json"));
      for (const k of ["types", "typings"]) {
        if (typeof pj[k] === "string") return declarationFor(join(p, pj[k] as string));
      }
      if (exists(join(p, "index.d.ts"))) return join(p, "index.d.ts");
      if (typeof pj.main === "string") return declarationFor(join(p, pj.main));
      return null;
    }
  } catch {
    // not a dir; fall through to file handling
  }
  if (/\.(d\.)?[mc]?tsx?$/.test(p) && isFile(p)) return p;
  for (
    const [js, dts] of [[".mjs", ".d.mts"], [".cjs", ".d.cts"], [".jsx", ".d.ts"], [".js", ".d.ts"]]
  ) {
    if (p.endsWith(js)) {
      const base = p.slice(0, -js.length);
      if (isFile(base + dts)) return base + dts;
      if (isFile(base + ".d.ts")) return base + ".d.ts";
      return null;
    }
  }
  for (const ext of [".d.ts", ".ts", "/index.d.ts"]) if (isFile(p + ext)) return p + ext;
  return null;
}

/** A JS file TypeScript can treat as an untyped module (implicitly `any`;
 * Deno drops the TS7016 that goes with it). */
function javascriptFor(p: string): string | null {
  if (isFile(p)) return p;
  const pj = readJson(join(p, "package.json"));
  for (const c of [pj.main, "index.js"]) {
    if (typeof c !== "string") continue;
    for (const ext of ["", ".js"]) if (isFile(join(p, c) + ext)) return join(p, c) + ext;
  }
  return null;
}

export function generateTsgoProject(opts: GenerateOptions): GeneratedProject {
  const { info, repoRoot, outDir } = opts;
  const treeDir = opts.sharedDir ?? outDir;
  const modules = new Map((info.modules ?? []).map((m) => [m.specifier, m]));
  const redirects = info.redirects ?? {};
  const npm = info.npmPackages ?? {};
  Deno.mkdirSync(outDir, { recursive: true });

  const follow = (s: string) => {
    for (let i = 0; i < 20 && s in redirects; i++) s = redirects[s];
    return s;
  };

  // npm: pnpm-style symlink tree into Deno's npm cache.
  const pkgDir = (id: string) => join(treeDir, "npm", escapeId(id), "node_modules", npm[id].name);
  const link = (target: string, at: string) => {
    if (exists(at)) return;
    Deno.mkdirSync(dirname(at), { recursive: true });
    try {
      Deno.symlinkSync(target, at);
    } catch (err) {
      if (!(err instanceof Deno.errors.AlreadyExists)) throw err;
    }
  };
  for (const [id, pkg] of Object.entries(npm)) {
    if (!pkg.localPath) continue;
    link(pkg.localPath, pkgDir(id));
    for (const dep of pkg.dependencies ?? []) {
      const d = npm[dep];
      if (!d?.localPath) continue;
      link(d.localPath, join(treeDir, "npm", escapeId(id), "node_modules", d.name));
    }
  }

  // Remote modules: mirror with their path, add an extension if the URL has none.
  const mirrorPath = (url: string): string => {
    const u = new URL(url);
    let p = u.pathname.replace(/^\/+/, "") || "index";
    const ext = MEDIA_EXT[modules.get(url)?.mediaType ?? ""] ?? "";
    if (ext && !p.endsWith(ext)) p += ext;
    return join(treeDir, "remote", u.hostname, p);
  };
  const remoteFiles: string[] = [];
  for (const m of modules.values()) {
    if (!m.specifier.startsWith("http") || !m.local) continue;
    const dst = mirrorPath(m.specifier);
    remoteFiles.push(dst);
    Deno.mkdirSync(dirname(dst), { recursive: true });
    const body = Deno.readFileSync(m.local);
    if (SCRIPT_MEDIA.has(m.mediaType ?? "")) {
      const header = new TextEncoder().encode("// @ts-nocheck\n");
      const out = new Uint8Array(header.length + body.length);
      out.set(header);
      out.set(body, header.length);
      Deno.writeFileSync(dst, out);
    } else {
      Deno.writeFileSync(dst, body);
    }
  }

  const extraFiles: string[] = [];
  let shimCount = 0;
  const writeShim = (text: string) => {
    const p = join(outDir, "shims", `s${++shimCount}.d.ts`);
    Deno.mkdirSync(dirname(p), { recursive: true });
    Deno.writeTextFileSync(p, text);
    return p;
  };

  const UNTYPED = Symbol("untyped");
  const npmCache = new Map<string, string | typeof UNTYPED | null>();
  const npmTarget = (spec: string): string | typeof UNTYPED | null => {
    if (npmCache.has(spec)) return npmCache.get(spec)!;
    let result: string | typeof UNTYPED | null = null;
    const id = modules.get(spec)?.npmPackage;
    const pkg = id ? npm[id] : undefined;
    if (id && pkg?.localPath) {
      // spec = "npm:/<name>@<version>[/<sub>]"
      const afterName = spec.slice("npm:/".length + pkg.name.length);
      const slash = afterName.indexOf("/");
      const sub = slash >= 0 ? afterName.slice(slash + 1) : "";
      const entries = resolvePackageEntryCandidates(
        readJson(join(pkg.localPath, "package.json")),
        sub,
      )
        .map((e) => join(pkgDir(id), e));
      entries.push(sub ? join(pkgDir(id), sub) : pkgDir(id));
      let dts: string | null = null;
      for (const e of entries) {
        dts = declarationFor(e);
        if (dts) break;
      }
      const candidate = entries.find((e) => exists(e)) ?? entries[0];
      if (dts === null) {
        result = javascriptFor(candidate) ?? UNTYPED;
      } else {
        const src = Deno.readTextFileSync(dts);
        const ambient = AMBIENT_MODULE_RE.exec(src);
        if (ambient && !TOP_LEVEL_MODULE_SYNTAX_RE.test(src)) {
          // e.g. stripe: `declare module 'stripe' { ... }` with no top-level
          // export. Load the declaration globally and re-export the module.
          extraFiles.push(dts);
          const name = ambient[1];
          result = writeShim(
            `export * from "${name}";\nimport d from "${name}";\nexport default d;\n`,
          );
        } else {
          result = dts;
        }
      }
    }
    npmCache.set(spec, result);
    return result;
  };

  const targetOf = (resolved: string): string | typeof UNTYPED | null => {
    resolved = follow(resolved);
    if (resolved.startsWith("file://")) return decodeURIComponent(resolved.slice("file://".length));
    if (resolved.startsWith("http")) {
      const types = modules.get(resolved)?.typesDependency?.dependency?.specifier;
      return mirrorPath(types ? follow(types) : resolved);
    }
    if (resolved.startsWith("npm:")) return npmTarget(resolved);
    return null;
  };

  const paths: Record<string, string[]> = {};
  const untyped = new Set<string>();
  const localFiles: string[] = [];
  const repoPrefix = `file://${repoRoot}/`;
  for (const m of modules.values()) {
    if (m.specifier.startsWith(repoPrefix)) {
      localFiles.push(decodeURIComponent(m.specifier.slice("file://".length)));
    }
    for (const dep of m.dependencies ?? []) {
      const written = dep.specifier;
      if (written.startsWith(".") || written.startsWith("/") || written.startsWith("node:")) {
        continue;
      }
      const resolved = dep.type?.specifier ?? dep.code?.specifier;
      if (!resolved) continue;
      const target = targetOf(resolved);
      if (target === null) continue;
      if (target === UNTYPED) {
        untyped.add(written);
        continue;
      }
      // First mapping wins. A written specifier that resolves differently in
      // two modules (scoped import maps) only happens inside remote code,
      // which is @ts-nocheck.
      paths[written] ??= [target];
    }
  }
  if (untyped.size > 0) {
    extraFiles.push(writeShim([...untyped].sort().map((w) => `declare module "${w}";\n`).join("")));
  }

  const denoTypesPath = join(outDir, "deno.d.ts");
  Deno.writeTextFileSync(denoTypesPath, opts.denoTypes);
  const typesNode = opts.typesNodeId && npm[opts.typesNodeId]
    ? join(pkgDir(opts.typesNodeId), "index.d.ts")
    : null;

  const passthrough = Object.fromEntries(
    Object.entries(opts.denoCompilerOptions).filter(([k]) => !OWNED_COMPILER_OPTIONS.has(k)),
  );
  const tsconfig = {
    compilerOptions: {
      // Deno's defaults (deno.json can override any of these below).
      target: "esnext",
      jsx: "react",
      strict: true,
      useDefineForClassFields: true,
      esModuleInterop: true,
      isolatedModules: true,
      ...passthrough,
      // Owned by this generator: how modules are found and what is emitted.
      module: "preserve",
      moduleResolution: "bundler",
      moduleDetection: "force",
      lib: ["esnext", "esnext.disposable"],
      types: [],
      typeRoots: [],
      allowImportingTsExtensions: true,
      allowJs: true,
      checkJs: false,
      maxNodeModuleJsDepth: 0,
      resolveJsonModule: true,
      noEmit: true,
      skipLibCheck: true,
      preserveSymlinks: true,
      paths,
    },
    files: [
      denoTypesPath,
      ...(typesNode ? [typesNode] : []),
      ...[...new Set(extraFiles)].sort(),
      ...localFiles.sort(),
    ],
  };
  const tsconfigPath = join(outDir, "tsconfig.json");
  Deno.writeTextFileSync(tsconfigPath, JSON.stringify(tsconfig, null, 1));
  return {
    tsconfigPath,
    localFiles,
    remoteFiles: remoteFiles.sort(),
    pathCount: Object.keys(paths).length,
  };
}

// ---------------------------------------------------------------------------
// Incomplete graphs: modules `deno info` could not load
// ---------------------------------------------------------------------------
//
// `deno info --json` exits 0 even when a module fails to load (a remote
// download error, a missing --allow-import host, a missing local file). It
// records the module as `{ specifier, error }` with no `local` file. The
// generator then has nothing to mirror, the import resolves to nothing, and
// TS2307 ("cannot find module") is a code Deno suppresses. The imported
// names silently become `any`: the check reports spurious errors in the
// importing file, or worse, passes. Found in a customer repo (2026-10-11):
// one deno.land/x/redis file failed to download on CI, 234 of 238
// specifiers were mapped, and an unchanged src/lib/redis.ts reported 4 type
// errors. Removing that module's `local` from a good graph reproduced the
// same 4 errors. So a graph with module errors gets no verdict.

export interface InfoModuleError {
  specifier: string;
  error: string;
}

/** Every module in `infos` that Deno could not load. */
export function infoModuleErrors(infos: DenoInfo | DenoInfo[]): InfoModuleError[] {
  const out: InfoModuleError[] = [];
  const seen = new Set<string>();
  for (const info of Array.isArray(infos) ? infos : [infos]) {
    for (const m of info.modules ?? []) {
      if (m.error === undefined || m.error === null || seen.has(m.specifier)) continue;
      seen.add(m.specifier);
      out.push({ specifier: m.specifier, error: String(m.error) });
    }
  }
  return out;
}

/** One line per failed module, for an error message. */
export function formatInfoModuleErrors(errors: InfoModuleError[]): string {
  return errors.map((e) => `  ${e.specifier}: ${e.error}`).join("\n");
}

export type DenoInfoGraphResult =
  | { kind: "ok"; info: DenoInfo; attempts: number }
  /** `deno info` itself exited non-zero on every attempt. */
  | { kind: "command-failed"; code: number; stderr: string; attempts: number }
  /** stdout was not a JSON document. */
  | { kind: "parse-failed"; message: string; stderr: string; attempts: number }
  /** The graph is incomplete. `localOnly`: every failed module is a local
   * file, which is a real error in the code (a retry cannot fix it).
   * Otherwise a remote module could not be fetched: the checker could not
   * run, which is not a type error. */
  | {
    kind: "module-errors";
    errors: InfoModuleError[];
    localOnly: boolean;
    attempts: number;
  };

export interface DenoInfoGraphOptions {
  /** Total tries for a failed command or a remote module error. Default 3. */
  attempts?: number;
  /** Injected for tests. Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Base backoff; attempt N waits N * this. Default 2000ms. */
  backoffMs?: number;
  log?: (message: string) => void;
}

/**
 * Run `deno <args>` (an `info --json ...` command) until it gives a complete
 * graph. A failed command or a remote module error is retried, since Deno
 * keeps what it already fetched. Callers MUST treat anything but `ok` as
 * "no verdict": never type-check the graph, never pass.
 */
export async function denoInfoGraph(
  run: CommandRunner,
  args: string[],
  opts: DenoInfoGraphOptions = {},
): Promise<DenoInfoGraphResult> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const backoffMs = opts.backoffMs ?? 2000;
  const log = opts.log ?? (() => {});
  const label = `deno ${args.join(" ")}`;
  for (let attempt = 1;; attempt++) {
    const result = await run("deno", args);
    let retryReason: string;
    if (result.code !== 0) {
      if (attempt >= attempts) {
        return {
          kind: "command-failed",
          code: result.code,
          stderr: result.stderr,
          attempts: attempt,
        };
      }
      retryReason = `exited ${result.code}`;
    } else {
      let info: DenoInfo;
      try {
        // stdout ONLY: Deno can write non-JSON warnings to stderr on success.
        info = JSON.parse(result.stdout) as DenoInfo;
      } catch (err) {
        return {
          kind: "parse-failed",
          message: err instanceof Error ? err.message : String(err),
          stderr: result.stderr,
          attempts: attempt,
        };
      }
      const errors = infoModuleErrors(info);
      if (errors.length === 0) return { kind: "ok", info, attempts: attempt };
      const localOnly = errors.every((e) => e.specifier.startsWith("file:"));
      if (localOnly || attempt >= attempts) {
        return { kind: "module-errors", errors, localOnly, attempts: attempt };
      }
      retryReason = `${errors.length} module(s) could not be loaded:\n${
        formatInfoModuleErrors(errors)
      }`;
    }
    log(`\`${label}\` attempt ${attempt}/${attempts}: ${retryReason} -- retrying`);
    await sleep(backoffMs * attempt);
  }
}

// ---------------------------------------------------------------------------
// Runner: toolchain, generation, compile, verdict. Shared by chipp-deno's
// scripts/check-project.ts and alchemist-template's scripts/check-types.ts.
// ---------------------------------------------------------------------------

export interface CommandResult {
  code: number;
  signal: string | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (program: string, args: string[]) => Promise<CommandResult>;

export type TsgoVerdict =
  | { kind: "ok"; localFiles: number; seconds: number }
  | { kind: "type-errors"; diagnostics: TscDiagnostic[]; files: string[]; seconds: number }
  /**
   * No verdict: the caller must fall back to `deno check`. `signal` is set
   * when the compiler itself was killed (the OOM killer sends SIGKILL), so a
   * caller can tell "ran out of memory mid-check" from a broken toolchain.
   * `insufficientMemory` is set when the graph is too big for the memory the
   * host has even single-threaded, so a caller that can check fewer roots
   * per run (smaller graph) may split the work and try again.
   */
  | { kind: "fallback"; reason: string; signal?: string; insufficientMemory?: true };

/** npm package that carries the native compiler for this platform. */
export function nativeTscPackage(os: string, arch: string): string {
  const platform = os === "windows" ? "win32" : os;
  const cpu = arch === "x86_64" ? "x64" : arch === "aarch64" ? "arm64" : arch;
  return `@typescript/typescript-${platform}-${cpu}`;
}

/** `compilerOptions` from deno.json / deno.jsonc in `dir`, or `{}`. */
export function readDenoCompilerOptions(dir = "."): Record<string, unknown> {
  for (const name of ["deno.json", "deno.jsonc"]) {
    let text: string;
    try {
      text = Deno.readTextFileSync(`${dir}/${name}`);
    } catch {
      continue;
    }
    try {
      return (JSON.parse(text).compilerOptions ?? {}) as Record<string, unknown>;
    } catch {
      // JSONC: drop comments and trailing commas, outside strings only.
      const stripped = text.replace(
        /("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
        (_m, str) => str ?? "",
      ).replace(/,(\s*[}\]])/g, "$1");
      return (JSON.parse(stripped).compilerOptions ?? {}) as Record<string, unknown>;
    }
  }
  return {};
}

async function denoInfoNpm(run: CommandRunner, spec: string): Promise<DenoInfo | null> {
  // --no-config/--no-lock: fetching the toolchain must never touch the
  // project's deno.lock or import map.
  const args = ["info", "--json", "--no-config", "--no-lock", spec];
  let result = await run("deno", args);
  if (result.code !== 0) result = await run("deno", args);
  if (result.code !== 0) return null;
  try {
    return JSON.parse(result.stdout) as DenoInfo;
  } catch {
    return null;
  }
}

export interface RunTsgoCheckOptions {
  /** `deno info --json` documents, one per entry point. */
  infos: DenoInfo[];
  /** Local files in the graph (sizes the memory plan). */
  localFileCount: number;
  availableMb: number;
  /** Force `--singleThreaded` (lower peak memory), e.g. on a retry after an OOM kill. */
  singleThreaded?: boolean;
  run: CommandRunner;
  log: (message: string) => void;
  /** Defaults to the current directory. */
  repoRoot?: string;
  /**
   * Keep the generated project in this dir (created if missing, never
   * removed) and run `tsc --incremental` with its `.tsbuildinfo` there, so
   * the next check of the same program re-checks only what changed. The
   * diagnostics are the same as a cold check: tsc reports a file's cached
   * diagnostics when the file and everything it depends on is unchanged
   * (docs/typecheck-cost-2026-12-04.md, section 4: an unchanged main.ts
   * re-check, 198 s / 5.8GB cold, 8 s / 1.9GB warm). Unset: a temp dir,
   * removed after the check, no `.tsbuildinfo`.
   */
  incrementalDir?: string;
}

/**
 * Checks that need no toolchain: a graph with module errors gets no verdict
 * (see `denoInfoGraph`), and the engine writes a generated tsconfig, so it
 * needs --allow-write. Returns a fallback verdict, or null to go on.
 */
function tsgoPreflight(infos: DenoInfo[]): TsgoVerdict | null {
  // Defense in depth: callers should already refuse an incomplete graph
  // (see `denoInfoGraph`). If one did not, do not check it here: `deno
  // check` fetches on its own, so it either loads the module or fails loudly.
  const moduleErrors = infoModuleErrors(infos);
  if (moduleErrors.length > 0) {
    return {
      kind: "fallback",
      reason:
        `deno info could not load ${moduleErrors.length} module(s), so the graph is incomplete:\n${
          formatInfoModuleErrors(moduleErrors)
        }`.slice(0, 2000),
    };
  }
  if (Deno.permissions.querySync({ name: "write" }).state !== "granted") {
    return {
      kind: "fallback",
      reason: "no --allow-write (the engine writes a generated tsconfig to a temp dir)",
    };
  }
  return null;
}

export interface PreparedTsgoProject {
  /** The native compiler binary (TSGO_BIN, or the pinned npm package). */
  tscBin: string;
  repoRoot: string;
  /** Dir holding the generated project: a new temp dir the caller removes,
   * or the stable `outDir` the caller passed in (kept between runs). */
  outDir: string;
  project: GeneratedProject;
}

/**
 * Fetch the toolchain (native compiler + @types/node through Deno's npm
 * cache, `deno types`) and write the generated tsconfig for `opts.infos`
 * into a new temp dir. Shared by the whole-program check (`runTsgoCheck`,
 * `tsc -p`) and the per-file check (`runTsgoFileCheck`, the compiler's API),
 * so both see the exact same program. On a fallback the temp dir is already
 * removed.
 */
export async function prepareTsgoProject(
  opts: {
    infos: DenoInfo[];
    run: CommandRunner;
    repoRoot?: string;
    /**
     * Write the project here instead of a new temp dir (created if missing,
     * never removed, not even on a fallback). For a package build
     * (scripts/check-packages.ts) whose `.tsbuildinfo` and declaration
     * output must keep the same paths from run to run. The whole-program
     * and per-file checks leave it unset.
     */
    outDir?: string;
    /** See `GenerateOptions.sharedDir`. Only with a stable `outDir`. */
    sharedDir?: string;
  },
): Promise<PreparedTsgoProject | Extract<TsgoVerdict, { kind: "fallback" }>> {
  // Toolchain: the platform binary and @types/node, through Deno's npm cache.
  let tscBin = Deno.env.get("TSGO_BIN") ?? "";
  if (!tscBin) {
    const pkg = nativeTscPackage(Deno.build.os, Deno.build.arch);
    const info = await denoInfoNpm(opts.run, `npm:${pkg}@${TS_NATIVE_VERSION}`);
    const local = Object.values(info?.npmPackages ?? {}).find((p) => p.name === pkg)?.localPath;
    if (!local) {
      return { kind: "fallback", reason: `could not fetch npm:${pkg}@${TS_NATIVE_VERSION}` };
    }
    tscBin = `${local}/lib/tsc${Deno.build.os === "windows" ? ".exe" : ""}`;
  }
  const typesNodeInfo = await denoInfoNpm(opts.run, `npm:@types/node@${TYPES_NODE_VERSION}`);
  if (!typesNodeInfo) {
    return { kind: "fallback", reason: `could not fetch npm:@types/node@${TYPES_NODE_VERSION}` };
  }
  const typesNodeId =
    Object.keys(typesNodeInfo.npmPackages ?? {}).find((id) => id.startsWith("@types/node@")) ??
      null;

  const denoTypes = await opts.run("deno", ["types"]);
  if (denoTypes.code !== 0) return { kind: "fallback", reason: "`deno types` failed" };

  const repoRoot = Deno.realPathSync(opts.repoRoot ?? Deno.cwd());
  const stableOutDir = opts.outDir !== undefined;
  if (stableOutDir) Deno.mkdirSync(opts.outDir!, { recursive: true });
  const outDir = Deno.realPathSync(
    stableOutDir ? opts.outDir! : await Deno.makeTempDir({ prefix: "check-tsgo-" }),
  );
  try {
    const project = generateTsgoProject({
      info: mergeInfos([...opts.infos, { npmPackages: typesNodeInfo.npmPackages }]),
      repoRoot,
      outDir,
      sharedDir: opts.sharedDir,
      denoCompilerOptions: readDenoCompilerOptions(repoRoot),
      denoTypes: denoTypes.stdout,
      typesNodeId,
    });
    return { tscBin, repoRoot, outDir, project };
  } catch (err) {
    if (!stableOutDir) await Deno.remove(outDir, { recursive: true }).catch(() => {});
    // A generator failure is this tool's problem, not a type error: give
    // no verdict and let the caller run `deno check`.
    return {
      kind: "fallback",
      reason: `could not generate the project: ${err instanceof Error ? err.message : String(err)}`
        .slice(0, 500),
    };
  }
}

/**
 * Type-check a resolved graph with the native compiler. Env knobs:
 * `TSGO_BIN` (local compiler binary), `CHECK_TSGO_CHECKERS` (thread count),
 * `CHECK_TSGO_KEEP=1` (keep the generated project for debugging).
 * `CHECK_TSGO_AVAILABLE_MB` is read by `scripts/check-project.ts`, which
 * passes the result in as `availableMb`.
 */
export async function runTsgoCheck(opts: RunTsgoCheckOptions): Promise<TsgoVerdict> {
  const startedMs = Date.now();
  const pre = tsgoPreflight(opts.infos);
  if (pre) return pre;
  let plan = planTsgoMemory(opts.localFileCount, opts.availableMb, {
    singleThreaded: opts.singleThreaded,
  });
  // Within TSGO_AFTER_WAIT_STRETCH_FRACTION of the single-threaded estimate:
  // run single-threaded anyway (see the constants for why the fallback is worse).
  if (
    plan.kind === "insufficient" &&
    opts.availableMb >= plan.estimateMb * TSGO_AFTER_WAIT_STRETCH_FRACTION
  ) {
    opts.log(
      `tsgo engine: ${
        Math.round(opts.availableMb)
      }MB available is under the ~${plan.estimateMb}MB single-threaded estimate but within ${
        Math.round((1 - TSGO_AFTER_WAIT_STRETCH_FRACTION) * 100)
      }%; running single-threaded (the deno engine cannot finish this graph)`,
    );
    plan = { kind: "single-threaded", estimateMb: plan.estimateMb };
  }
  if (plan.kind === "insufficient") {
    return {
      kind: "fallback",
      reason: `~${plan.estimateMb}MB needed for ${opts.localFileCount} files, ${
        Math.round(opts.availableMb)
      }MB available`,
      insufficientMemory: true,
    };
  }

  const prepared = await prepareTsgoProject({ ...opts, outDir: opts.incrementalDir });
  if ("kind" in prepared) return prepared;
  const { tscBin, repoRoot, outDir, project } = prepared;
  const incremental = opts.incrementalDir !== undefined;
  const keep = Deno.env.get("CHECK_TSGO_KEEP") === "1";
  try {
    const threads = Deno.env.get("CHECK_TSGO_CHECKERS");
    const args = ["-p", project.tsconfigPath, "--pretty", "false"];
    if (incremental) {
      args.push("--incremental", "--tsBuildInfoFile", join(outDir, "check.tsbuildinfo"));
    }
    if (threads) args.push("--checkers", threads);
    else if (plan.kind === "single-threaded") args.push("--singleThreaded");
    opts.log(
      `tsgo engine: TypeScript ${TS_NATIVE_VERSION} over ${project.localFiles.length} local file(s), ${project.pathCount} mapped specifier(s), ${
        threads ? `${threads} checker(s)` : plan.kind
      } (~${plan.estimateMb}MB est., ${Math.round(opts.availableMb)}MB available)${
        incremental ? `, incremental in ${outDir}` : ""
      }`,
    );
    const result = await opts.run(tscBin, args);
    if (result.signal) {
      return {
        kind: "fallback",
        reason: `native tsc was killed by ${result.signal} (memory?)`,
        signal: result.signal,
      };
    }
    const all = parseTscDiagnostics(result.stdout + "\n" + result.stderr);
    const kept = filterLikeDeno(all, {
      repoRoot,
      generatedRoot: outDir,
      resolve: (f) => new URL(f, `file://${repoRoot}/`).pathname,
    });
    const globalDiags = kept.filter((d) => d.file === null);
    if (globalDiags.length > 0) {
      // A diagnostic with no file is a configuration problem in the generated
      // project, not the user's code: never a type-error verdict.
      return {
        kind: "fallback",
        reason: `generated project has config error(s): ${
          globalDiags.map((d) => d.text).join(" | ").slice(0, 500)
        }`,
      };
    }
    if (result.code !== 0 && all.length === 0) {
      return {
        kind: "fallback",
        reason: `native tsc exited ${result.code} with no diagnostics: ${
          (result.stdout + result.stderr).slice(0, 500)
        }`,
      };
    }
    const seconds = Math.round((Date.now() - startedMs) / 100) / 10;
    if (kept.length > 0) {
      const files = [...new Set(kept.map((d) => d.file!))].sort();
      return { kind: "type-errors", diagnostics: kept, files, seconds };
    }
    return { kind: "ok", localFiles: project.localFiles.length, seconds };
  } finally {
    // The incremental dir is never removed: the next run reuses it.
    if (!incremental) {
      if (keep) opts.log(`kept the generated project at ${outDir}`);
      else await Deno.remove(outDir, { recursive: true }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Per-file check (check:touched): the compiler's API, not `tsc -p`
// ---------------------------------------------------------------------------
//
// WHY (docs/typecheck-cost-2026-11-25.md, quick win 1a). `tsc -p` checks the
// body of every file in the program. Almost half the repo can reach one
// 2,247-file import cycle, so a one-file `check:touched` on any of those
// files checked ~5,179 file bodies: ~100 s and 5.3GB on the CI runner, 88%
// of the instantiations of the full main.ts check. An editor does something
// cheaper: it builds the program (parse + bind every file in the closure,
// which is seconds) and then asks the checker for the diagnostics of ONE
// file. The checker then resolves only the declarations that file reaches.
// Measured with the tsc 5.9 API: 0.1 to 2.4 s per file after the program
// build.
//
// HOW. TypeScript 7.0.2 ships an API client (`typescript/unstable/async`)
// that starts the native compiler as `tsc --api --async` and talks JSON-RPC
// over its stdio. `scripts/lib/tsgo-file-diagnostics.ts` uses it: open the
// generated project (the SAME tsconfig `runTsgoCheck` would pass to
// `tsc -p`), then request syntactic + semantic diagnostics file by file. It
// runs as its own `deno run --no-config --no-lock` process so the API
// package never enters this repo's deno.json import map or deno.lock, and
// its JSON lines come back on stdout.
//
// WHAT IT DOES NOT SEE. Only the requested files are checked. An error that
// a change causes in some OTHER file (a caller of a changed signature) is
// found only when that caller is requested too: the caller passes the
// direct importers of the touched files (capped). Anything beyond that is
// the nightly full check's job, which stays `tsc -p` over main.ts and is the
// source of truth.

/**
 * Memory the per-file check is planned at: the native compiler holding the
 * parsed + bound program (no full check, so few types), plus the types the
 * requested files create (at most 1 + MAX_TOUCHED_IMPORTERS files per run).
 *
 * Measured on the CI runner, typecheck-cost run 45681911698 (2026-11-25),
 * compiler peak RSS with 2 to 26 requested files:
 *   3,982 local files 1,370MB | 3,998 1,495MB | 4,036 1,584MB |
 *   4,162 1,527MB | 5,197 1,668MB
 * and on gcp-ops-1 (8 vCPU, more checker threads): 4,310 files 1,743MB.
 * The fit 1,000 + 0.2MB per local file is above every reading (1,796 to
 * 2,039MB for those sizes) and gives ~2,190MB for the whole 5,938-file graph.
 * The measured peak is printed on every run (`compiler peak RSS`), so a
 * drift shows up in any check:touched log.
 */
export function estimateTsgoProgramMb(localFiles: number): number {
  return 1000 + Math.round(localFiles * 0.2);
}

export interface RunTsgoFileCheckOptions {
  /** Graphs whose union is the program (touched files + importer closure). */
  infos: DenoInfo[];
  /** Repo-relative files to request diagnostics for, in order. */
  checkFiles: string[];
  /** Local files in the program (sizes the memory plan). */
  localFileCount: number;
  availableMb: number;
  run: CommandRunner;
  log: (message: string) => void;
  /** Defaults to the current directory. */
  repoRoot?: string;
}

/** One JSON line from `tsgo-file-diagnostics.ts`. */
export type FileDiagnosticsEvent =
  | { phase: "program"; ms: number; sourceFiles: number }
  | {
    phase: "file";
    file: string;
    ms: number;
    diagnostics: TscDiagnostic[];
    missing?: true;
  }
  | { phase: "program-diagnostics"; ms?: number; diagnostics: TscDiagnostic[] }
  | { phase: "done"; tsgoPeakRssMb: number | null; ms: number }
  | { phase: "error"; message: string };

/** Parse the subprocess stdout; non-JSON lines (warnings) are skipped. */
export function parseFileDiagnosticsEvents(stdout: string): FileDiagnosticsEvent[] {
  const out: FileDiagnosticsEvent[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try {
      const ev = JSON.parse(t);
      if (ev && typeof ev.phase === "string") out.push(ev as FileDiagnosticsEvent);
    } catch {
      // not one of ours
    }
  }
  return out;
}

/**
 * Type-check only `opts.checkFiles` inside the program built from
 * `opts.infos`. Same verdict shape and the same Deno-style filtering as
 * `runTsgoCheck`; a `fallback` means no verdict (the caller decides what to
 * run instead).
 */
export async function runTsgoFileCheck(opts: RunTsgoFileCheckOptions): Promise<TsgoVerdict> {
  const startedMs = Date.now();
  const pre = tsgoPreflight(opts.infos);
  if (pre) return pre;
  const estimateMb = estimateTsgoProgramMb(opts.localFileCount);
  if (opts.availableMb < estimateMb) {
    return {
      kind: "fallback",
      reason: `per-file check: ~${estimateMb}MB needed for a ${opts.localFileCount}-file program, ${
        Math.round(opts.availableMb)
      }MB available`,
      insufficientMemory: true,
    };
  }
  const prepared = await prepareTsgoProject(opts);
  if ("kind" in prepared) return prepared;
  const { tscBin, repoRoot, outDir, project } = prepared;
  const keep = Deno.env.get("CHECK_TSGO_KEEP") === "1";
  try {
    const request = {
      version: TS_NATIVE_VERSION,
      tscBin,
      tsconfigPath: project.tsconfigPath,
      repoRoot,
      files: opts.checkFiles.map((f) => f.startsWith("/") ? f : `${repoRoot}/${f}`),
    };
    const requestPath = `${outDir}/file-check-request.json`;
    Deno.writeTextFileSync(requestPath, JSON.stringify(request));
    const script = new URL("./tsgo-file-diagnostics.ts", import.meta.url).pathname;
    opts.log(
      `tsgo per-file: TypeScript ${TS_NATIVE_VERSION} API, program of ${project.localFiles.length} local file(s), diagnostics for ${opts.checkFiles.length} file(s) (~${estimateMb}MB est., ${
        Math.round(opts.availableMb)
      }MB available)`,
    );
    // --no-config/--no-lock: the API package is fetched through Deno's npm
    // cache like the compiler binary, never through this repo's lock file.
    const result = await opts.run("deno", [
      "run",
      "--no-config",
      "--no-lock",
      "--allow-read",
      "--allow-run",
      "--allow-env",
      "--allow-sys",
      script,
      requestPath,
    ]);
    if (result.signal) {
      return {
        kind: "fallback",
        reason: `the per-file checker was killed by ${result.signal} (memory?)`,
        signal: result.signal,
      };
    }
    const events = parseFileDiagnosticsEvents(result.stdout);
    const error = events.find((e) => e.phase === "error");
    const done = events.find((e) => e.phase === "done");
    if (error || !done || result.code !== 0) {
      return {
        kind: "fallback",
        reason: `per-file checker gave no verdict (exit ${result.code}): ${
          error?.phase === "error" ? error.message : (result.stderr || result.stdout).slice(-500)
        }`.slice(0, 800),
      };
    }
    const all: TscDiagnostic[] = [];
    for (const e of events) {
      if (e.phase === "file") {
        if (e.missing) {
          return {
            kind: "fallback",
            reason: `${e.file} is not in the generated program`,
          };
        }
        all.push(...e.diagnostics);
        opts.log(`  ${e.file}: ${e.ms}ms, ${e.diagnostics.length} diagnostic(s) before filtering`);
      } else if (e.phase === "program") {
        opts.log(`  program built in ${e.ms}ms (${e.sourceFiles} source files incl. npm/lib)`);
      } else if (e.phase === "program-diagnostics") {
        all.push(...e.diagnostics);
        if (e.ms !== undefined) opts.log(`  program diagnostics in ${e.ms}ms`);
      }
    }
    const kept = filterLikeDeno(all, {
      repoRoot,
      generatedRoot: outDir,
      resolve: (f) => new URL(f, `file://${repoRoot}/`).pathname,
    });
    const globalDiags = kept.filter((d) => d.file === null);
    if (globalDiags.length > 0) {
      // Same rule as runTsgoCheck: a diagnostic with no file is a problem in
      // the generated project, never a type-error verdict.
      return {
        kind: "fallback",
        reason: `generated project has config error(s): ${
          globalDiags.map((d) => d.text).join(" | ").slice(0, 500)
        }`,
      };
    }
    const seconds = Math.round((Date.now() - startedMs) / 100) / 10;
    if (done.phase === "done") {
      opts.log(
        `tsgo per-file: done in ${seconds}s, compiler peak RSS ${
          done.tsgoPeakRssMb === null ? "unknown (no /proc)" : `${done.tsgoPeakRssMb}MB`
        }`,
      );
    }
    if (kept.length > 0) {
      const files = [...new Set(kept.map((d) => d.file!))].sort();
      return { kind: "type-errors", diagnostics: kept, files, seconds };
    }
    return { kind: "ok", localFiles: opts.checkFiles.length, seconds };
  } finally {
    if (keep) opts.log(`kept the generated project at ${outDir}`);
    else await Deno.remove(outDir, { recursive: true }).catch(() => {});
  }
}
