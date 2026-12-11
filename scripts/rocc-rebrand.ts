#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - Dependency-free so the fork sync can run it before pnpm install.
/**
 * rocc fork: regenerates the rebrand from scripts/rocc-rebrand.json. Run from the repo root with Node 26:
 * `--apply` rewrites the tree (idempotent; exit 2 and no writes if an anchor moved), `--check` lists
 * file:line for every upstream brand string left (exit 1). See docs/rocc-fork.md.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";

type Lines = string | ReadonlyArray<string>;

interface Replacement {
  readonly id: string;
  readonly why?: string;
  /** Repo-relative paths or globs. A rule on exact paths needs its anchor in every one of them. */
  readonly files: ReadonlyArray<string>;
  readonly exclude?: ReadonlyArray<string>;
  /** Literal text to find (an array is joined with newlines). */
  readonly from?: Lines;
  /** Regular expression source to find instead of `from`. */
  readonly regex?: string;
  readonly flags?: string;
  readonly to: Lines;
  /** Exact number of matches expected per file. Default: at least one per exact path. */
  readonly count?: number;
  /** A sweep over globs: no anchor is required, zero matches is fine. */
  readonly optional?: boolean;
  /** Text that is present once the rule has been applied (needed when `to` cannot say so). */
  readonly applied?: Lines;
  /** Like `applied`, as a regular expression source (for regex rules, whose `to` has `$1`). */
  readonly appliedRegex?: string;
  /** Rules in a group can be switched off with --skip-group=<name> (used to verify on an older base). */
  readonly group?: string;
}

interface JsonField {
  readonly file: string;
  readonly path: ReadonlyArray<string>;
  /** New string value at `path`. */
  readonly value?: string;
  /** Renames the key at `path` (the last element) instead: `{ "t3": ... }` -> `{ "rocc": ... }`. */
  readonly renameTo?: string;
}

interface AssetCopy {
  /** Path under the branding directory. */
  readonly from: string;
  readonly to: ReadonlyArray<string>;
}

interface CheckRule {
  readonly id: string;
  readonly why?: string;
  readonly files: ReadonlyArray<string>;
  readonly exclude?: ReadonlyArray<string>;
  readonly regex: string;
  readonly flags?: string;
  /** Lines matching this are known upstream references that stay (attribution, upstream-only hosts). */
  readonly allow?: string;
}

interface Mapping {
  readonly vars: Readonly<Record<string, string>>;
  readonly jsonFields: ReadonlyArray<JsonField>;
  readonly replacements: ReadonlyArray<Replacement>;
  readonly assets: {
    readonly dir: string;
    readonly copies: ReadonlyArray<AssetCopy>;
    readonly icons: ReadonlyArray<AssetCopy>;
    readonly deletes: ReadonlyArray<string>;
  };
  readonly check: {
    readonly ignore: ReadonlyArray<string>;
    readonly rules: ReadonlyArray<CheckRule>;
  };
}

const repoRoot = NodePath.resolve(import.meta.dirname, "..");
const mappingPath = NodePath.join(import.meta.dirname, "rocc-rebrand.json");

const joinLines = (value: Lines): string => (typeof value === "string" ? value : value.join("\n"));

function loadMapping(): Mapping {
  return JSON.parse(NodeFS.readFileSync(mappingPath, "utf8")) as Mapping;
}

function substituteVars(text: string, vars: Mapping["vars"], where: string): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const value = vars[name];
    if (value === undefined) throw new Error(`${where}: unknown variable {{${name}}}`);
    return value;
  });
}

const trackedFilesCache: { files?: ReadonlyArray<string> } = {};

/** Tracked and untracked-but-not-ignored files, so a rule also sees files an earlier step created. */
function repoFiles(): ReadonlyArray<string> {
  if (trackedFilesCache.files === undefined) {
    const out = NodeChildProcess.execFileSync(
      "git",
      ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
      { cwd: repoRoot, maxBuffer: 256 * 1024 * 1024 },
    ).toString("utf8");
    trackedFilesCache.files = out.split("\0").filter((file) => file.length > 0);
  }
  return trackedFilesCache.files;
}

/** Glob to RegExp: `**` crosses directories, `*` and `?` do not, `{a,b}` alternates. */
function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else if (ch === "{") {
      const end = glob.indexOf("}", i);
      const options = glob.slice(i + 1, end).split(",");
      source += `(?:${options.map((option) => option.replace(/[.+^$()|[\]\\]/g, "\\$&")).join("|")})`;
      i = end;
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      source += `\\${ch}`;
    } else {
      source += ch;
    }
  }
  return new RegExp(`^${source}$`);
}

const isGlob = (pattern: string) => /[*?{]/.test(pattern);

function expandFiles(
  patterns: ReadonlyArray<string>,
  exclude: ReadonlyArray<string> = [],
): { readonly exact: ReadonlyArray<string>; readonly matched: ReadonlyArray<string> } {
  const excluded = exclude.map(globToRegExp);
  const exact: string[] = [];
  const matched = new Set<string>();
  const all = repoFiles();
  for (const pattern of patterns) {
    if (!isGlob(pattern)) {
      if (!excluded.some((re) => re.test(pattern))) exact.push(pattern);
      matched.add(pattern);
      continue;
    }
    const re = globToRegExp(pattern);
    for (const file of all) {
      if (re.test(file) && !excluded.some((other) => other.test(file))) matched.add(file);
    }
  }
  return { exact, matched: [...matched].sort() };
}

class FileStore {
  readonly #contents = new Map<string, string | null>();
  read(file: string): string | null {
    if (!this.#contents.has(file)) {
      const absolute = NodePath.join(repoRoot, file);
      this.#contents.set(
        file,
        NodeFS.existsSync(absolute) ? NodeFS.readFileSync(absolute, "utf8") : null,
      );
    }
    return this.#contents.get(file) ?? null;
  }
  write(file: string, text: string) {
    this.#contents.set(file, text);
  }
  changed(): ReadonlyArray<readonly [string, string]> {
    const out: Array<readonly [string, string]> = [];
    for (const [file, text] of this.#contents) {
      if (text === null) continue;
      const absolute = NodePath.join(repoRoot, file);
      if (!NodeFS.existsSync(absolute) || NodeFS.readFileSync(absolute, "utf8") !== text) {
        out.push([file, text]);
      }
    }
    return out;
  }
}

function countOccurrences(text: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
    count++;
  }
  return count;
}

/**
 * Upstream deletes and rewrites tests wholesale, so a listed test that is gone or has lost its anchor
 * is not a problem: nothing is left to rebrand there, and `--check` still reports any brand string that is.
 */
const isTestFile = (file: string) => /\.test\.[cm]?[jt]sx?$/.test(file);

function applyReplacement(
  rule: Replacement,
  mapping: Mapping,
  store: FileStore,
  problems: string[],
): void {
  const where = `replacement "${rule.id}"`;
  const { exact, matched } = expandFiles(rule.files, rule.exclude);
  const exactSet = new Set(exact);
  let totalMatches = 0;
  let alreadyApplied = 0;
  const resolve = (value: Lines) => substituteVars(joinLines(value), mapping.vars, where);
  const to = resolve(rule.to);
  const from = rule.from === undefined ? undefined : resolve(rule.from);
  const regex =
    rule.regex === undefined
      ? undefined
      : new RegExp(resolve(rule.regex), (rule.flags ?? "g").replace(/g?$/, "g"));
  if (from === undefined && regex === undefined) {
    problems.push(`${where}: needs "from" or "regex"`);
    return;
  }
  const appliedMarker = rule.applied === undefined ? undefined : resolve(rule.applied);
  const appliedRegex =
    rule.appliedRegex === undefined ? undefined : new RegExp(resolve(rule.appliedRegex));

  for (const file of matched) {
    const original = store.read(file);
    if (original === null) {
      if (exactSet.has(file) && !isTestFile(file))
        problems.push(`${where}: ${file} does not exist`);
      continue;
    }
    let text = original;
    let matches = 0;
    if (from !== undefined) {
      // `to` may contain `from` ("T3 Code" -> "rocc (an unofficial fork of T3 Code)"); hide the
      // already-rewritten copies so a second run does not rewrite them again.
      const hidden = to.includes(from);
      const placeholder = "\u0000rocc-rebrand-applied\u0000";
      if (hidden) text = text.split(to).join(placeholder);
      matches = countOccurrences(text, from);
      if (matches > 0) text = text.split(from).join(to);
      if (hidden) text = text.split(placeholder).join(to);
    } else if (regex !== undefined) {
      matches = [...original.matchAll(regex)].length;
      text = original.replace(regex, to);
    }
    const done =
      appliedRegex !== undefined
        ? appliedRegex.test(original)
        : appliedMarker !== undefined
          ? original.includes(appliedMarker)
          : from !== undefined && original.includes(to);
    if (matches === 0 && done) alreadyApplied++;
    if (rule.count !== undefined && matches > 0 && matches !== rule.count) {
      problems.push(`${where}: ${file} has ${matches} matches, expected ${rule.count}`);
      continue;
    }
    totalMatches += matches;
    if (matches > 0) store.write(file, text);
    else if (exactSet.has(file) && !isTestFile(file) && !done && !rule.optional) {
      problems.push(
        `${where}: anchor missing in ${file}: ${JSON.stringify((from ?? rule.regex ?? "").slice(0, 100))}`,
      );
    }
  }
  if (!rule.optional && exact.length === 0 && totalMatches === 0 && alreadyApplied === 0) {
    problems.push(`${where}: no match in any of ${JSON.stringify(rule.files)}`);
  }
}

/** Finds `"key": ` for the JSON path and returns the span of its string value, verified by parsing. */
function applyJsonField(field: JsonField, store: FileStore, problems: string[]): void {
  const where = `jsonField ${field.file} ${field.path.join(".")}`;
  const text = store.read(field.file);
  if (text === null) {
    problems.push(`${where}: file does not exist`);
    return;
  }
  let node: unknown = JSON.parse(text);
  const parents: unknown[] = [];
  for (const key of field.path) {
    parents.push(node);
    if (node === null || typeof node !== "object" || !(key in node)) {
      if (field.renameTo !== undefined) {
        // Already renamed?
        const parent = parents[parents.length - 1] as Record<string, unknown> | null;
        if (key === field.path.at(-1) && parent && field.renameTo in parent) return;
      }
      problems.push(`${where}: path not found`);
      return;
    }
    node = (node as Record<string, unknown>)[key];
  }
  const lastKey = field.path.at(-1)!;
  if (field.renameTo !== undefined) {
    const re = new RegExp(`"${lastKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"(\\s*:)`);
    if (!re.test(text)) {
      problems.push(`${where}: key text not found`);
      return;
    }
    store.write(field.file, text.replace(re, `"${field.renameTo}"$1`));
    return;
  }
  if (typeof node !== "string") {
    problems.push(`${where}: expected a string value`);
    return;
  }
  if (node === field.value) return;
  const oldText = JSON.stringify(node);
  const keyRe = new RegExp(
    `("${lastKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"\\s*:\\s*)${oldText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    "g",
  );
  const hits = text.match(keyRe)?.length ?? 0;
  if (hits !== 1) {
    problems.push(
      `${where}: expected exactly one "${lastKey}": ${oldText} in the file, found ${hits}`,
    );
    return;
  }
  store.write(field.file, text.replace(keyRe, `$1${JSON.stringify(field.value)}`));
}

type RebrandScope = "all" | "icons" | "android-icons";

function planAssets(mapping: Mapping, scope: RebrandScope, problems: string[]) {
  const assets =
    scope === "all" ? [...mapping.assets.copies, ...mapping.assets.icons] : mapping.assets.icons;
  const inScope = (file: string) =>
    scope !== "android-icons" ||
    file.includes("/android/") ||
    file.startsWith("apps/mobile/assets/android-");
  const copies: Array<{ contents: Buffer; target: string }> = [];
  for (const asset of assets) {
    const targets = asset.to.filter(inScope);
    if (targets.length === 0) continue;
    const source = NodePath.join(repoRoot, mapping.assets.dir, asset.from);
    if (!NodeFS.existsSync(source)) {
      problems.push(`asset ${asset.from}: missing from ${mapping.assets.dir}`);
      continue;
    }
    const contents = NodeFS.readFileSync(source);
    for (const target of targets) {
      const absolute = NodePath.join(repoRoot, target);
      if (!NodeFS.existsSync(absolute) || !NodeFS.readFileSync(absolute).equals(contents)) {
        copies.push({ contents, target });
      }
    }
  }
  const deletes = mapping.assets.deletes.filter(
    (file) => inScope(file) && NodeFS.existsSync(NodePath.join(repoRoot, file)),
  );
  return { copies, deletes };
}

function apply(scope: RebrandScope, checkOnly: boolean): number {
  const mapping = loadMapping();
  const problems: string[] = [];
  const store = new FileStore();
  if (scope === "all") {
    const skipped = new Set(
      process.argv.flatMap((arg) => (arg.startsWith("--skip-group=") ? [arg.slice(13)] : [])),
    );
    for (const rule of mapping.replacements) {
      if (rule.group !== undefined && skipped.has(rule.group)) continue;
      applyReplacement(rule, mapping, store, problems);
    }
    for (const field of mapping.jsonFields) applyJsonField(field, store, problems);
  }
  const { copies, deletes } = planAssets(mapping, scope, problems);
  if (problems.length > 0) {
    console.error(
      `rocc-rebrand: ${problems.length} problem(s); nothing was written. Upstream probably moved an anchor:`,
    );
    for (const problem of problems) console.error(`  ${problem}`);
    return 2;
  }
  if (checkOnly) {
    const stale = [...copies.map(({ target }) => target), ...deletes];
    if (stale.length > 0) {
      console.error("ROCC icon assets are stale:\n" + stale.join("\n"));
      return 1;
    }
    console.log("ROCC icon assets are current.");
    return 0;
  }
  const changes = store.changed();
  for (const [file, text] of changes) {
    NodeFS.writeFileSync(NodePath.join(repoRoot, file), text);
  }
  for (const { contents, target } of copies) {
    const absolute = NodePath.join(repoRoot, target);
    NodeFS.mkdirSync(NodePath.dirname(absolute), { recursive: true });
    NodeFS.writeFileSync(absolute, contents);
  }
  for (const file of deletes) NodeFS.rmSync(NodePath.join(repoRoot, file));
  console.log(
    `rocc-rebrand: applied (${changes.length + copies.length + deletes.length} file(s) written)`,
  );
  return 0;
}

function check(): number {
  const mapping = loadMapping();
  const ignored = mapping.check.ignore.map(globToRegExp);
  const hits: string[] = [];
  for (const rule of mapping.check.rules) {
    const { matched } = expandFiles(rule.files, rule.exclude);
    const re = new RegExp(substituteVars(rule.regex, mapping.vars, `check ${rule.id}`), rule.flags);
    const allow = rule.allow === undefined ? undefined : new RegExp(rule.allow);
    for (const file of matched) {
      if (ignored.some((pattern) => pattern.test(file))) continue;
      const absolute = NodePath.join(repoRoot, file);
      if (!NodeFS.existsSync(absolute)) continue;
      const lines = NodeFS.readFileSync(absolute, "utf8").split("\n");
      lines.forEach((line, index) => {
        if (line.length > 2000) line = line.slice(0, 2000);
        if (re.test(line) && !(allow !== undefined && allow.test(line))) {
          hits.push(`${file}:${index + 1}: [${rule.id}] ${line.trim().slice(0, 140)}`);
        }
      });
    }
  }
  if (hits.length > 0) {
    console.error(`rocc-rebrand --check: ${hits.length} upstream brand string(s) left:`);
    for (const hit of hits) console.error(`  ${hit}`);
    console.error(
      "Add a rule to scripts/rocc-rebrand.json (or an allow entry if the reference should stay), then run --apply.",
    );
    return 1;
  }
  console.log("rocc-rebrand --check: ok");
  return 0;
}

function main(): number {
  const flags = new Set(process.argv.slice(2).filter((arg) => !arg.startsWith("--skip-group=")));
  const checkOnly = flags.has("--check");
  if (flags.has("--apply") === checkOnly) {
    console.error(
      "usage: node scripts/rocc-rebrand.ts (--apply | --check) [--icons-only | --android-icons-only]",
    );
    return 64;
  }
  if (flags.has("--android-icons-only")) return apply("android-icons", checkOnly);
  if (flags.has("--icons-only")) return apply("icons", checkOnly);
  return checkOnly ? check() : apply("all", false);
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`rocc-rebrand: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
