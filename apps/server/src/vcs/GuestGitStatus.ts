import { GitCommandError, type VcsStatusResult } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";

import type { GuestWorkspace } from "../workspace/ManagedGuestWorkspace.ts";
import { parseReviewNumstat, parseStatusPorcelain } from "./GitVcsDriverCore.ts";

export const readGuestGitStatus = Effect.fn("readGuestGitStatus")(function* (
  workspace: GuestWorkspace,
) {
  const errorContext = (command: string) => ({
    operation: "readGuestGitStatus",
    command: `git ${command}`,
    cwd: workspace.workspaceRoot,
  });
  const git = (args: readonly [string, ...string[]]) =>
    workspace.git({ args, maxOutputBytes: 1024 * 1024 }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            ...errorContext(args[0]),
            detail: "Could not read Git status in the managed guest.",
            cause,
          }),
      ),
      Effect.flatMap((result) =>
        result.code === 0 && !result.stdoutInvalidUtf8
          ? Effect.succeed(result.stdout)
          : Effect.fail(
              new GitCommandError({
                ...errorContext(args[0]),
                detail: "Git could not read the managed guest checkout.",
                exitCode: result.code,
                stdoutLength: result.stdout.length,
                stderrLength: result.stderr.length,
              }),
            ),
      ),
    );

  const porcelain = yield* git([
    "status",
    "--porcelain=2",
    "--branch",
    "-z",
    "--untracked-files=normal",
  ]);
  const state = parseStatusPorcelain(porcelain);
  const [numstat, remotes] = yield* Effect.all(
    [
      git([
        "diff",
        "--numstat",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        ...(state.isUnbornHead ? ["--cached"] : ["HEAD"]),
        "--",
      ]),
      git(["remote"]),
    ],
    { concurrency: "unbounded" },
  );
  const stats = new Map(
    parseReviewNumstat(numstat).map((entry) => [
      entry.path,
      { path: entry.path, insertions: entry.additions, deletions: entry.deletions },
    ]),
  );
  for (const path of state.changedFilesWithoutNumstat) {
    if (!stats.has(path)) stats.set(path, { path, insertions: 0, deletions: 0 });
  }
  const files = [...stats.values()].sort((left, right) => left.path.localeCompare(right.path));
  const counts = files.reduce(
    (total, file) => ({
      insertions: total.insertions + file.insertions,
      deletions: total.deletions + file.deletions,
    }),
    { insertions: 0, deletions: 0 },
  );
  return {
    isRepo: true,
    refName: state.refName,
    isDefaultRef: state.refName === "main" || state.refName === "master",
    hasPrimaryRemote:
      workspace.gitRelay?.fetch === true ||
      workspace.gitRelay?.push === true ||
      remotes.split("\n").includes("origin"),
    hasWorkingTreeChanges: state.hasWorkingTreeChanges,
    workingTree: { rootPath: workspace.workspaceRoot, files, ...counts },
    hasUpstream: state.upstreamRef !== null && (state.upstreamRefExists || state.isUnbornHead),
    aheadCount: state.aheadCount,
    behindCount: state.behindCount,
    pr: null,
  } satisfies VcsStatusResult;
});
