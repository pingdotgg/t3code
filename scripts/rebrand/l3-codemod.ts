#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - a one-shot repo codemod; synchronous Node APIs keep it small.
// Renames T3 Code to L3 Code across tracked files: contents first, then paths with `git mv`.
// Usage: node scripts/rebrand/l3-codemod.ts [--check | --rekey-i18n [--base <rev>]] [--allow-domains] [--root <dir>]
//   --check       change nothing; exit 1 if a run would change anything.
//   --allow-domains  still leave T3 domains unchanged, but list them as warnings instead of
//                 failing; for pristine upstream trees, where the sync stack removes them.
//   --rekey-i18n  after `gt generate`, carry each locale's translation from the old English
//                 hash (catalogs at --base, default HEAD) to the hash of the renamed English.
// Exits 1 if a T3 domain appears on a line that allowlist.txt does not cover, unless --allow-domains.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface Rule {
  readonly id: number;
  readonly pattern: string;
  readonly replacement: string;
  readonly flags?: string;
}

export interface RulesFile {
  readonly boundary: string;
  readonly rules: ReadonlyArray<Rule>;
  readonly protect: ReadonlyArray<{ readonly name: string; readonly pattern: string }>;
  readonly upstreamLinkLine: string;
  readonly upstreamRepo: string;
  readonly hashRun: {
    readonly pattern: string;
    readonly minDigits: number;
    readonly minUpper: number;
    readonly minLower: number;
    readonly minSegment: number;
  };
  readonly domains: ReadonlyArray<string>;
  readonly skipPaths: ReadonlyArray<string>;
  readonly skipContents: ReadonlyArray<string>;
  readonly importPathsOnly: ReadonlyArray<string>;
  readonly addedLinesOnly: ReadonlyArray<string>;
}

export interface Codemod {
  readonly rewriteContent: (
    path: string,
    text: string,
  ) => { readonly text: string; readonly domainErrors: ReadonlyArray<string> };
  readonly rewritePath: (path: string) => string;
  readonly skipsPath: (path: string) => boolean;
  readonly skipsContent: (path: string) => boolean;
}

type Range = readonly [start: number, end: number];

const anyOf = (patterns: ReadonlyArray<string>) => patterns.map((source) => new RegExp(source));
const matchesAny = (patterns: ReadonlyArray<RegExp>, value: string) =>
  patterns.some((pattern) => pattern.test(value));

export const parseAllowlist = (text: string): ReadonlyArray<RegExp> =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => new RegExp(line));

export const createCodemod = (config: RulesFile, allowlist: ReadonlyArray<RegExp>): Codemod => {
  const rules = config.rules.map((rule) => ({
    ...rule,
    regex: new RegExp(rule.pattern.replaceAll("{B}", config.boundary), `g${rule.flags ?? ""}`),
    casePreserving: rule.flags?.includes("i") === true,
  }));
  const protect = config.protect.map((entry) => new RegExp(entry.pattern, "g"));
  const domains = config.domains.map((source) => new RegExp(source, "g"));
  const upstreamLinkLine = new RegExp(config.upstreamLinkLine);
  const upstreamRepo = new RegExp(config.upstreamRepo.replaceAll("/", "\\/"), "gi");
  const hashRun = new RegExp(config.hashRun.pattern, "g");
  const skipPaths = anyOf(config.skipPaths);
  const skipContents = anyOf(config.skipContents);
  const importPathsOnly = anyOf(config.importPathsOnly);
  const addedLinesOnly = anyOf(config.addedLinesOnly);

  const count = (value: string, pattern: RegExp) => value.match(pattern)?.length ?? 0;
  const isHashLike = (run: string) =>
    run
      .split("/")
      .some(
        (segment) =>
          segment.length >= config.hashRun.minSegment &&
          count(segment, /[0-9]/g) >= config.hashRun.minDigits &&
          count(segment, /[A-Z]/g) >= config.hashRun.minUpper &&
          count(segment, /[a-z]/g) >= config.hashRun.minLower,
      );
  const copyCase = (from: string, to: string) =>
    Array.from(to, (char, index) =>
      from[index] === from[index]!.toUpperCase() ? char.toUpperCase() : char.toLowerCase(),
    ).join("");

  const rangesOf = (text: string, pattern: RegExp, offset = 0): Array<Range> =>
    Array.from(text.matchAll(pattern), (match) => [
      offset + match.index,
      offset + match.index + match[0].length,
    ]);

  // Everything outside the returned ranges is left alone.
  const editableRanges = (path: string, text: string): ReadonlyArray<Range> => {
    if (matchesAny(importPathsOnly, path)) {
      return rangesOf(text, /(?<=\bfrom\s*|\bimport\s*\(\s*|^import\s+)(["'])[^"'\n]*\1/gm);
    }
    if (matchesAny(addedLinesOnly, path)) {
      const ranges: Array<Range> = [];
      let offset = 0;
      for (const line of text.split("\n")) {
        if (line.startsWith("+") && !line.startsWith("+++")) {
          ranges.push([offset, offset + line.length]);
        }
        offset += line.length + 1;
      }
      return ranges;
    }
    return [[0, text.length]];
  };

  const lineStartOffsets = (text: string) => {
    const starts = [0];
    for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
      starts.push(index + 1);
    }
    return starts;
  };

  const protectedRanges = (path: string, text: string, domainErrors: Array<string>) => {
    const ranges: Array<Range> = [];
    for (const pattern of protect) ranges.push(...rangesOf(text, pattern));
    for (const match of text.matchAll(hashRun)) {
      if (isHashLike(match[0])) ranges.push([match.index, match.index + match[0].length]);
    }
    const starts = lineStartOffsets(text);
    starts.forEach((start, index) => {
      const end = index + 1 < starts.length ? starts[index + 1]! - 1 : text.length;
      const line = text.slice(start, end);
      // Upstream PR, issue and commit links keep pointing at the upstream repo.
      if (upstreamLinkLine.test(line)) ranges.push(...rangesOf(line, upstreamRepo, start));
      for (const pattern of domains) {
        const hits = rangesOf(line, pattern, start);
        if (hits.length === 0) continue;
        ranges.push(...hits);
        const grepLine = `${path}:${index + 1}:${line}`;
        if (!matchesAny(allowlist, grepLine)) domainErrors.push(grepLine);
      }
    });
    return ranges;
  };

  const overlaps = (ranges: ReadonlyArray<Range>, start: number, end: number) =>
    ranges.some(([from, to]) => start < to && end > from);
  const inside = (ranges: ReadonlyArray<Range>, start: number, end: number) =>
    ranges.some(([from, to]) => start >= from && end <= to);

  const applyRules = (
    text: string,
    editable: ReadonlyArray<Range>,
    blocked: ReadonlyArray<Range>,
  ) => {
    let result = text;
    for (const rule of rules) {
      result = result.replace(rule.regex, (match: string, ...rest: Array<unknown>) => {
        const offset = rest.find((value) => typeof value === "number") as number;
        const end = offset + match.length;
        if (!inside(editable, offset, end) || overlaps(blocked, offset, end)) return match;
        const groups = rest.slice(0, rest.indexOf(offset)) as Array<string | undefined>;
        const substituted = rule.replacement.replace(/\$(\d)/g, (_, digit: string) =>
          String(groups[Number(digit) - 1] ?? ""),
        );
        const replaced = rule.casePreserving ? copyCase(match, substituted) : substituted;
        if (replaced.length !== match.length) {
          throw new Error(`rule ${rule.id} changed the length of "${match}"`);
        }
        return replaced;
      });
    }
    return result;
  };

  return {
    skipsPath: (path) => matchesAny(skipPaths, path),
    skipsContent: (path) => matchesAny(skipPaths, path) || matchesAny(skipContents, path),
    rewriteContent: (path, text) => {
      const domainErrors: Array<string> = [];
      const blocked = protectedRanges(path, text, domainErrors);
      return { text: applyRules(text, editableRanges(path, text), blocked), domainErrors };
    },
    rewritePath: (path) => {
      if (matchesAny(skipPaths, path)) return path;
      return applyRules(path, [[0, path.length]], protectedRanges(path, path, []));
    },
  };
};

const changedLineCount = (before: string, after: string) => {
  const left = before.split("\n");
  const right = after.split("\n");
  return left.filter((line, index) => line !== right[index]).length;
};

export const loadCodemod = (root: string) => {
  const here = NodePath.join(root, "scripts/rebrand");
  const config = JSON.parse(NodeFS.readFileSync(NodePath.join(here, "rules.json"), "utf8"));
  const allowlist = parseAllowlist(
    NodeFS.readFileSync(NodePath.join(here, "allowlist.txt"), "utf8"),
  );
  return createCodemod(config, allowlist);
};

type Catalog = Record<string, unknown>;

const I18N_CATALOG_DIRECTORIES = [
  "apps/web/src/i18n/translations",
  "apps/mobile/src/i18n/translations",
  "apps/desktop/src/i18n/translations",
];

/**
 * GT keys catalogs by a hash of the English text, so renaming the English orphans every
 * translation. Pairs old and new keys whose English matches once renamed, then moves the
 * old translation (renamed too) to the new key.
 */
export const rekeyCatalog = (input: {
  readonly oldEnglish: Catalog;
  readonly newEnglish: Catalog;
  readonly oldLocale: Catalog;
  readonly newLocale: Catalog;
  readonly rename: (text: string) => string;
}) => {
  const removed = new Map<string, Array<string>>();
  for (const [key, value] of Object.entries(input.oldEnglish)) {
    if (Object.hasOwn(input.newEnglish, key)) continue;
    const renamed = input.rename(JSON.stringify(value));
    removed.set(renamed, [...(removed.get(renamed) ?? []), key]);
  }
  const locale: Catalog = { ...input.newLocale };
  let carried = 0;
  const unmatched: Array<string> = [];
  for (const [key, value] of Object.entries(input.newEnglish)) {
    if (Object.hasOwn(input.oldEnglish, key)) continue;
    const oldKey = removed.get(JSON.stringify(value))?.shift();
    if (oldKey === undefined || !Object.hasOwn(input.oldLocale, oldKey)) {
      unmatched.push(key);
      continue;
    }
    locale[key] = JSON.parse(input.rename(JSON.stringify(input.oldLocale[oldKey])));
    carried += 1;
  }
  return { locale, carried, unmatched };
};

const rekeyI18n = (root: string, codemod: Codemod, base: string) => {
  const show = (path: string) =>
    JSON.parse(
      NodeChildProcess.execFileSync("git", ["show", `${base}:${path}`], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      }),
    ) as Catalog;
  const read = (path: string) =>
    JSON.parse(NodeFS.readFileSync(NodePath.join(root, path), "utf8")) as Catalog;
  let failed = false;
  for (const directory of I18N_CATALOG_DIRECTORIES) {
    const english = `${directory}/en.json`;
    const oldEnglish = show(english);
    const newEnglish = read(english);
    const locales = NodeFS.readdirSync(NodePath.join(root, directory)).filter(
      (name) => name.endsWith(".json") && name !== "en.json",
    );
    for (const name of locales) {
      const path = `${directory}/${name}`;
      const result = rekeyCatalog({
        oldEnglish,
        newEnglish,
        oldLocale: show(path),
        newLocale: read(path),
        rename: (text) => codemod.rewriteContent(path, text).text,
      });
      NodeFS.writeFileSync(
        NodePath.join(root, path),
        `${JSON.stringify(result.locale, null, 2)}\n`,
      );
      console.log(`${path}: ${result.carried} translations re-keyed`);
      if (result.unmatched.length > 0) {
        failed = true;
        console.error(`  no old translation for: ${result.unmatched.join(", ")}`);
      }
    }
  }
  if (failed) process.exit(1);
};

const main = () => {
  const args = process.argv.slice(2);
  const check = args.includes("--check");
  const rootIndex = args.indexOf("--root");
  const root = NodePath.resolve(rootIndex === -1 ? process.cwd() : args[rootIndex + 1]!);
  const codemod = loadCodemod(root);
  if (args.includes("--rekey-i18n")) {
    const baseIndex = args.indexOf("--base");
    return rekeyI18n(root, codemod, baseIndex === -1 ? "HEAD" : args[baseIndex + 1]!);
  }
  const git = (...gitArgs: Array<string>) =>
    NodeChildProcess.execFileSync("git", gitArgs, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    });

  const files = git("ls-files", "-z").split("\0").filter(Boolean);
  const writes: Array<{ path: string; text: string }> = [];
  const domainErrors: Array<string> = [];
  let changedLines = 0;
  for (const path of files) {
    if (codemod.skipsContent(path)) continue;
    const absolute = NodePath.join(root, path);
    const stat = NodeFS.lstatSync(absolute, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    const buffer = NodeFS.readFileSync(absolute);
    if (buffer.subarray(0, 8000).includes(0)) continue;
    const before = buffer.toString("utf8");
    const result = codemod.rewriteContent(path, before);
    domainErrors.push(...result.domainErrors);
    if (result.text !== before) {
      writes.push({ path, text: result.text });
      changedLines += changedLineCount(before, result.text);
    }
  }
  const moves = files
    .map((path) => ({ from: path, to: codemod.rewritePath(path) }))
    .filter((move) => move.from !== move.to);

  if (domainErrors.length > 0) {
    const allowDomains = args.includes("--allow-domains");
    console.error(`T3 domains outside allowlist.txt${allowDomains ? " (left unchanged)" : ""}:`);
    for (const line of domainErrors) console.error(`  ${line.slice(0, 240)}`);
    if (!allowDomains) process.exit(1);
  }
  console.log(
    `${writes.length} files, ${changedLines} lines rewritten; ${moves.length} paths moved.`,
  );
  if (check) {
    if (writes.length > 0 || moves.length > 0) {
      for (const write of writes.slice(0, 50)) console.log(`  content: ${write.path}`);
      for (const move of moves.slice(0, 50)) console.log(`  path: ${move.from} -> ${move.to}`);
      process.exit(1);
    }
    return;
  }
  for (const write of writes) NodeFS.writeFileSync(NodePath.join(root, write.path), write.text);
  const oldDirectories = new Set<string>();
  for (const move of moves) {
    NodeFS.mkdirSync(NodePath.join(root, NodePath.dirname(move.to)), { recursive: true });
    git("mv", "--", move.from, move.to);
    oldDirectories.add(NodePath.dirname(move.from));
  }
  // Drop source directories the moves left empty, deepest first.
  const byDepth = [...oldDirectories].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const directory of byDepth) {
    for (let current = directory; current !== "."; current = NodePath.dirname(current)) {
      const absolute = NodePath.join(root, current);
      if (!NodeFS.existsSync(absolute) || NodeFS.readdirSync(absolute).length > 0) break;
      NodeFS.rmdirSync(absolute);
    }
  }
};

if (import.meta.main) main();
