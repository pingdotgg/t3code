#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Read-only upstream provider watcher.
// Reads scripts/upstream-sync-rules.json and lists upstream commits that touch retained provider
// adapters/packages so maintainers can selectively port provider updates without full-repo syncs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export type ProviderSyncKind = "provider" | "mixed" | "ignore";

export interface UpstreamProviderSyncRules {
  readonly upstreamRemote: string;
  readonly upstreamBranch: string;
  readonly localBase: string;
  readonly providerPaths: ReadonlyArray<string>;
  readonly ignoredPaths: ReadonlyArray<string>;
  readonly skipCommits: Readonly<Record<string, string>>;
}

export interface CommitClassification {
  readonly kind: ProviderSyncKind;
  readonly reason: string;
  readonly providerFiles: ReadonlyArray<string>;
  readonly otherFiles: ReadonlyArray<string>;
}

export interface RawGitCommit {
  readonly hash: string;
  readonly subject: string;
  readonly files: ReadonlyArray<string>;
}

const LOG_RECORD_SEPARATOR = "\u001e";

const hasFileExtension = (value: string) => {
  const slash = value.lastIndexOf("/");
  return value.indexOf(".", slash + 1) !== -1;
};

const matchesPathRule = (file: string, rules: ReadonlyArray<string>) =>
  rules.some((rule) =>
    rule.endsWith("/") || !hasFileExtension(rule) ? file.startsWith(rule) : file === rule,
  );

/** Rules store short hashes; git hands out full ones. */
const ruleFor = <T>(record: Readonly<Record<string, T>>, hash: string): T | undefined => {
  const key = Object.keys(record).find(
    (candidate) => candidate.length > 0 && hash.startsWith(candidate),
  );
  return key === undefined ? undefined : record[key];
};

export function isTrackedProviderPath(
  file: string,
  rules: Pick<UpstreamProviderSyncRules, "providerPaths" | "ignoredPaths">,
): boolean {
  return matchesPathRule(file, rules.providerPaths) && !matchesPathRule(file, rules.ignoredPaths);
}

export function parseGitLog(output: string): ReadonlyArray<RawGitCommit> {
  const commits: Array<RawGitCommit> = [];
  for (const record of output.split(LOG_RECORD_SEPARATOR)) {
    const trimmed = record.trim();
    if (trimmed.length === 0) continue;
    const lines = trimmed.split("\n");
    const header = lines[0] ?? "";
    const nul = header.indexOf("\u0000");
    if (nul === -1) continue;
    const hash = header.slice(0, nul).trim();
    const subject = header.slice(nul + 1).trim();
    const files = lines
      .slice(1)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (hash.length > 0) commits.push({ hash, subject, files });
  }
  return commits;
}

/**
 * Classifies one upstream commit for provider-only tracking.
 * - `provider`: every changed file falls inside tracked provider paths.
 * - `mixed`: touches both tracked provider paths and non-provider files; review `providerFiles`.
 * - `ignore`: unrelated to retained providers or explicitly skipped.
 */
export function classifyCommit(
  hash: string,
  files: ReadonlyArray<string>,
  rules: UpstreamProviderSyncRules,
): CommitClassification {
  const skipReason = ruleFor(rules.skipCommits, hash);
  if (skipReason !== undefined) {
    return { kind: "ignore", reason: skipReason, providerFiles: [], otherFiles: files };
  }

  const providerFiles = files.filter((file) => isTrackedProviderPath(file, rules));
  const otherFiles = files.filter((file) => !isTrackedProviderPath(file, rules));

  if (providerFiles.length === 0) {
    return {
      kind: "ignore",
      reason: "不涉及保留的 Provider 适配路径",
      providerFiles: [],
      otherFiles: files,
    };
  }

  if (otherFiles.length === 0) {
    return {
      kind: "provider",
      reason: "纯 Provider 适配改动",
      providerFiles,
      otherFiles: [],
    };
  }

  return {
    kind: "mixed",
    reason: "包含 Provider 适配与其他路径改动，按需抽取 providerFiles",
    providerFiles,
    otherFiles,
  };
}

export function readRules(path: string): UpstreamProviderSyncRules {
  return JSON.parse(NodeFS.readFileSync(path, "utf8")) as UpstreamProviderSyncRules;
}

const git = (cwd: string, args: ReadonlyArray<string>): string => {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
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
    if (commit.kind !== "ignore") {
      for (const file of commit.providerFiles.slice(0, 8)) console.log(`         provider ${file}`);
      if (commit.providerFiles.length > 8) {
        console.log(`         provider … (${commit.providerFiles.length - 8} more)`);
      }
    }
    if (commit.kind === "mixed") {
      console.log(`         other    (${commit.otherFiles.length} non-provider files ignored)`);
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
  const since = option("since", rules.localBase);

  if (has("fetch")) git(root, ["fetch", upstream, "--prune"]);

  const rawLog = git(root, [
    "log",
    "--reverse",
    "--no-merges",
    "--name-only",
    `--format=${LOG_RECORD_SEPARATOR}%H%x00%s`,
    `${since}..${upstreamRef}`,
  ]);

  const commits: PlannedCommit[] = parseGitLog(rawLog).map(({ hash, subject, files }) => ({
    hash,
    subject,
    ...classifyCommit(hash, files, rules),
  }));

  const counts = commits.reduce<Record<string, number>>((all, commit) => {
    all[commit.kind] = (all[commit.kind] ?? 0) + 1;
    return all;
  }, {});

  if (has("json")) {
    console.log(
      JSON.stringify(
        { since, upstream: upstreamRef, total: commits.length, counts, commits },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`since ${since}  upstream ${upstreamRef}`);
  console.log(
    `total ${commits.length}  provider ${counts.provider ?? 0}  mixed ${counts.mixed ?? 0}  ` +
      `ignore ${counts.ignore ?? 0}\n`,
  );
  const only = option("only", "");
  const targets =
    only !== ""
      ? commits.filter((commit) => commit.kind === only)
      : has("all")
        ? commits
        : commits.filter((commit) => commit.kind !== "ignore");
  printTable(targets);
  if (only === "" && !has("all")) {
    console.log(
      `\n已忽略 ${counts.ignore ?? 0} 条非 Provider 提交。用 --all 查看全部，--json 输出机器可读结果，` +
        `--since <sha> 指定起始锚点，--only <provider|mixed|ignore> 过滤类别。`,
    );
  }
};

if (
  process.argv[1] !== undefined &&
  import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href
) {
  main();
}
