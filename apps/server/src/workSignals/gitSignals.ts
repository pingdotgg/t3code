/**
 * Work signals from git: the user's recent and unpushed commits, the branch and its upstream,
 * uncommitted files and worktrees for one checkout. Every command only reads.
 *
 * @module workSignals/gitSignals
 */
import type { WorkSignalCommit, WorkSignalsGit } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  LOG_FORMAT,
  adoRefsIn,
  countPorcelain,
  parseLeftRightCount,
  parseLog,
  parseWorktrees,
  workingDaysBack,
  type LogRecord,
} from "./gitSignals.logic.ts";

const WINDOW_WORKING_DAYS = 2;
const MAX_COMMITS = 100;

export const readGitSignals = Effect.fn("readGitSignals")(function* (repo: string) {
  const vcs = yield* VcsProcess.VcsProcess;
  const now = yield* Clock.currentTimeMillis;
  // A failed read is a missing fact, not a failed request: no upstream is normal.
  const git = (operation: string, args: ReadonlyArray<string>) =>
    vcs
      .run({
        operation: `WorkSignals.${operation}`,
        command: "git",
        args,
        cwd: repo,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 1_000_000,
      })
      .pipe(
        Effect.map((output) => (output.exitCode === 0 ? output.stdout : null)),
        Effect.orElseSucceed(() => null),
      );

  const since = workingDaysBack(now, WINDOW_WORKING_DAYS).toISOString();
  const empty: WorkSignalsGit = {
    repo,
    available: false,
    note: "Not a git checkout, or git could not be read.",
    branch: null,
    upstream: null,
    ahead: null,
    behind: null,
    since,
    author: null,
    recentCommits: [],
    unpushedCommits: [],
    uncommittedFiles: 0,
    worktrees: [],
    adoRefs: [],
  };
  if ((yield* git("isInsideWorkTree", ["rev-parse", "--is-inside-work-tree"]))?.trim() !== "true") {
    return empty;
  }

  const [branch, upstream, counts, author, status, worktrees, unpushed] = yield* Effect.all(
    [
      git("branch", ["rev-parse", "--abbrev-ref", "HEAD"]),
      git("upstream", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
      git("aheadBehind", ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"]),
      git("author", ["config", "user.email"]),
      git("status", ["status", "--porcelain=v1", "--untracked-files=normal"]),
      git("worktrees", ["worktree", "list", "--porcelain"]),
      // Commits on a local branch that no remote has.
      git("unpushed", [
        "log",
        "--branches",
        "--not",
        "--remotes",
        `--max-count=${MAX_COMMITS}`,
        `--format=${LOG_FORMAT}`,
      ]),
    ],
    { concurrency: 4 },
  );
  const authorEmail = author?.trim() || null;
  const recent =
    authorEmail === null
      ? null
      : yield* git("recent", [
          "log",
          "--branches",
          `--since=${since}`,
          `--author=${authorEmail}`,
          `--max-count=${MAX_COMMITS}`,
          `--format=${LOG_FORMAT}`,
        ]);

  const unpushedRecords = parseLog(unpushed ?? "");
  const unpushedShas = new Set(unpushedRecords.map((record) => record.sha));
  const toCommit = (record: LogRecord): WorkSignalCommit => ({
    sha: record.sha,
    subject: record.subject,
    authoredAt: record.authoredAt,
    pushed: !unpushedShas.has(record.sha),
    adoRefs: adoRefsIn(`${record.subject}\n${record.body}`),
  });
  const recentCommits = parseLog(recent ?? "").map(toCommit);
  const unpushedCommits = unpushedRecords.map(toCommit);
  const aheadBehind = counts === null ? null : parseLeftRightCount(counts);
  const adoRefs = [
    ...new Set([...recentCommits, ...unpushedCommits].flatMap((commit) => commit.adoRefs)),
  ].toSorted((left, right) => Number(left) - Number(right));

  return {
    ...empty,
    available: true,
    note: authorEmail === null ? "git user.email is not set, so recent commits are unknown." : null,
    branch: branch?.trim() || null,
    upstream: upstream?.trim() || null,
    ahead: aheadBehind?.ahead ?? null,
    behind: aheadBehind?.behind ?? null,
    author: authorEmail,
    recentCommits,
    unpushedCommits,
    uncommittedFiles: countPorcelain(status ?? ""),
    worktrees: parseWorktrees(worktrees ?? ""),
    adoRefs,
  } satisfies WorkSignalsGit;
});
