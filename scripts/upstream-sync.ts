#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- A read-only planner for upstream syncs.
// Reads scripts/upstream-sync-rules.json and reports which upstream commits to sync, skip, or take
// only partially. It never merges, cherry-picks, or writes to the repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export type SyncKind = "sync" | "skip" | "optional" | "partial";

export interface UpstreamSyncRules {
  readonly upstreamRemote: string;
  readonly upstreamBranch: string;
  readonly localBase: string;
  readonly keepLocales: ReadonlyArray<string>;
  readonly paths: {
    readonly skip: ReadonlyArray<string>;
    readonly optional: ReadonlyArray<string>;
  };
  readonly skipCommits: Readonly<Record<string, string>>;
  readonly optionalCommits: Readonly<Record<string, string>>;
  readonly partialCommits: Readonly<
    Record<string, { readonly reason: string; readonly keepPaths: ReadonlyArray<string> }>
  >;
}

export interface CommitClassification {
  readonly kind: SyncKind;
  readonly reason: string;
  readonly kept: ReadonlyArray<string>;
  readonly excluded: ReadonlyArray<string>;
}

const LOCALE_FILE = /(?:^|\/)i18n\/translations\/([^/]+)\.json$/u;
const MARKETING_LOCALE_FILE = /^apps\/marketing\/src\/i18n\/([a-z]{2}(?:-[A-Za-z0-9]+)*)\.ts$/u;

const startsWithAny = (path: string, prefixes: ReadonlyArray<string>) =>
  prefixes.some((prefix) => (prefix.endsWith("/") ? path.startsWith(prefix) : path === prefix));

/** Rules store short hashes; git hands out full ones. */
const ruleFor = <T>(record: Readonly<Record<string, T>>, hash: string): T | undefined => {
  const key = Object.keys(record).find((candidate) => hash.startsWith(candidate));
  return key === undefined ? undefined : record[key];
};

export function localeOf(path: string): string | undefined {
  return LOCALE_FILE.exec(path)?.[1] ?? MARKETING_LOCALE_FILE.exec(path)?.[1];
}

/**
 * Classifies one upstream commit. `files` are the repository-relative paths the commit touches.
 * Explicit rules win; otherwise a commit is skipped when nothing in it is kept, partial when it
 * mixes kept and excluded files, optional when it only touches optional paths, and synced otherwise.
 */
export function classifyCommit(
  hash: string,
  files: ReadonlyArray<string>,
  rules: UpstreamSyncRules,
): CommitClassification {
  const partial = ruleFor(rules.partialCommits, hash);
  if (partial !== undefined) {
    const kept = files.filter((file) => startsWithAny(file, partial.keepPaths));
    return {
      kind: "partial",
      reason: partial.reason,
      kept,
      excluded: files.filter((file) => !kept.includes(file)),
    };
  }
  const skipReason = ruleFor(rules.skipCommits, hash);
  if (skipReason !== undefined)
    return { kind: "skip", reason: skipReason, kept: [], excluded: files };
  const optionalReason = ruleFor(rules.optionalCommits, hash);
  if (optionalReason !== undefined)
    return { kind: "optional", reason: optionalReason, kept: [], excluded: files };

  const excluded = files.filter(
    (file) =>
      startsWithAny(file, rules.paths.skip) ||
      (localeOf(file) !== undefined && !rules.keepLocales.includes(localeOf(file)!)),
  );
  const kept = files.filter((file) => !excluded.includes(file));
  if (
    files.length > 0 &&
    excluded.length === 0 &&
    files.every((file) => startsWithAny(file, rules.paths.optional))
  )
    return { kind: "optional", reason: "仅涉及可选路径", kept: [], excluded: files };
  if (kept.length === 0 && files.length > 0) {
    const skipPath = files.find((file) => startsWithAny(file, rules.paths.skip));
    if (skipPath !== undefined)
      return { kind: "skip", reason: `仅涉及未启用路径 ${skipPath}`, kept: [], excluded: files };
    const nonKeptLocale = files.find(
      (file) => localeOf(file) !== undefined && !rules.keepLocales.includes(localeOf(file)!),
    );
    if (nonKeptLocale !== undefined)
      return {
        kind: "skip",
        reason: `仅涉及未发行语言 ${localeOf(nonKeptLocale)}`,
        kept: [],
        excluded: files,
      };
  }
  if (excluded.length > 0)
    return { kind: "partial", reason: "混有排除路径或未发行语言", kept, excluded };
  return { kind: "sync", reason: "常规同步", kept: files, excluded: [] };
}

export function readRules(path: string): UpstreamSyncRules {
  return JSON.parse(NodeFS.readFileSync(path, "utf8")) as UpstreamSyncRules;
}

const git = (cwd: string, args: ReadonlyArray<string>): string => {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
};

interface PlannedCommit extends CommitClassification {
  readonly hash: string;
  readonly subject: string;
}

const printTable = (commits: ReadonlyArray<PlannedCommit>) => {
  for (const commit of commits) {
    const subject =
      commit.subject.length > 90 ? `${commit.subject.slice(0, 87)}...` : commit.subject;
    console.log(`${commit.kind.padEnd(8)} ${commit.hash.slice(0, 10)}  ${subject}`);
    if (commit.kind === "optional") console.log(`         ${commit.reason}`);
    if (commit.kind === "partial") {
      console.log(`         ${commit.reason}`);
      for (const file of commit.kept.slice(0, 8)) console.log(`         keep ${file}`);
      if (commit.kept.length > 8) console.log(`         keep … (${commit.kept.length - 8} more)`);
      for (const file of commit.excluded.slice(0, 8)) console.log(`         drop ${file}`);
      if (commit.excluded.length > 8)
        console.log(`         drop … (${commit.excluded.length - 8} more)`);
    }
  }
};

const main = () => {
  const args = process.argv.slice(2);
  const option = (name: string, fallback: string) => {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? fallback : (args[index + 1] ?? fallback);
  };
  const has = (name: string) => args.includes(`--${name}`);

  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const rules = readRules(NodePath.join(root, "scripts/upstream-sync-rules.json"));
  const upstream = option("upstream", rules.upstreamRemote);
  const upstreamRef = `${upstream}/${option("branch", rules.upstreamBranch)}`;
  const base = option("base", rules.localBase);

  if (has("fetch")) git(root, ["fetch", upstream, "--prune"]);

  const mergeBase = git(root, ["merge-base", base, upstreamRef]).trim();
  const hashes = git(root, ["rev-list", "--reverse", `${base}..${upstreamRef}`])
    .trim()
    .split("\n")
    .filter(Boolean);

  const commits: PlannedCommit[] = hashes.map((hash) => {
    const subject = git(root, ["show", "-s", "--format=%s", hash]).trim();
    const files = git(root, ["show", "--name-only", "--format=", hash]).split("\n").filter(Boolean);
    return { hash, subject, ...classifyCommit(hash, files, rules) };
  });

  const counts = commits.reduce<Record<string, number>>((all, commit) => {
    all[commit.kind] = (all[commit.kind] ?? 0) + 1;
    return all;
  }, {});

  if (has("json")) {
    console.log(
      JSON.stringify(
        { base, upstream: upstreamRef, mergeBase, total: commits.length, counts, commits },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`base ${base}  upstream ${upstreamRef}  merge-base ${mergeBase.slice(0, 10)}`);
  console.log(
    `total ${commits.length}  sync ${counts.sync ?? 0}  partial ${counts.partial ?? 0}  ` +
      `optional ${counts.optional ?? 0}  skip ${counts.skip ?? 0}\n`,
  );
  const only = option("only", "");
  const targets =
    only !== ""
      ? commits.filter((commit) => commit.kind === only)
      : has("all")
        ? commits
        : commits.filter((commit) => commit.kind !== "sync");
  printTable(targets);
  if (only === "" && !has("all")) {
    console.log(
      `\n${counts.sync ?? 0} 条常规同步未逐条列出。用 --all 查看全部，--json 输出机器可读结果，` +
        `--only <kind> 只看一类。`,
    );
  }
};

if (
  process.argv[1] !== undefined &&
  import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href
) {
  main();
}
