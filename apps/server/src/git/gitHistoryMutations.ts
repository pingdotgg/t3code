import {
  GitHistoryError,
  type GitConsoleEntry,
  type GitHistoryMutationAction,
  type GitHistoryMutationInput,
  type GitHistoryMutationResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { withGitCheckoutLease } from "../workspace/workspaceLease.ts";
import { generateHistoryCommitMessage, runCommitMutation } from "./gitHistoryCommitOps.ts";
import { isWithinRoot, readGitHistory, readHistoryWorkingTree } from "./gitHistoryReads.ts";
import {
  runDeleteRemoteRef,
  runLoggedGit,
  runPullStep,
  runPushStep,
  summarizeFailure,
} from "./gitHistoryRemoteOps.ts";

export { generateHistoryCommitMessage };

const runSimpleGitMutation = (
  root: string,
  args: readonly string[],
  entries: GitConsoleEntry[],
  successMessage: string,
  failMessage: string,
) =>
  runLoggedGit(root, args).pipe(
    Effect.map(({ ok, entry }) => {
      entries.push(entry);
      return {
        status: ok ? ("ok" as const) : ("failed" as const),
        message: ok ? successMessage : summarizeFailure(entry, failMessage),
        consoleEntries: entries,
      };
    }),
  );

const removeUntrackedPath = Effect.fn("GitHistory.removeUntrackedPath")(function* (
  root: string,
  realRoot: string,
  relPath: string,
  entries: GitConsoleEntry[],
) {
  const fs = yield* FileSystem.FileSystem;
  const pathSvc = yield* Path.Path;
  const candidate = pathSvc.resolve(root, relPath);
  if (!isWithinRoot(pathSvc, root, candidate)) {
    return yield* new GitHistoryError({ reason: "invalidPath" });
  }
  const realTargetOpt = yield* fs.realPath(candidate).pipe(
    Effect.map((resolved) => resolved as string | null),
    Effect.catchTags({
      PlatformError: (cause) =>
        cause.reason._tag === "NotFound"
          ? Effect.succeed(null)
          : Effect.fail(GitHistoryError.fromCause("git", cause)),
    }),
  );
  if (realTargetOpt === null) return;
  if (!isWithinRoot(pathSvc, realRoot, realTargetOpt)) {
    return yield* new GitHistoryError({ reason: "invalidPath" });
  }
  const relReal = pathSvc.relative(realRoot, realTargetOpt);
  if (relReal === ".git" || relReal.startsWith(`.git${pathSvc.sep}`)) {
    return yield* new GitHistoryError({ reason: "invalidPath" });
  }
  const started = yield* Clock.currentTimeMillis;
  const timestamp = DateTime.formatIso(yield* DateTime.now);
  yield* fs
    .remove(realTargetOpt, { recursive: true, force: true })
    .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
  const ended = yield* Clock.currentTimeMillis;
  entries.push({
    timestamp,
    command: ["rm", "--", relPath],
    cwd: root,
    durationMs: Math.max(0, ended - started),
    exitCode: 0,
    stdout: "",
    stderr: "",
  });
});

const runRollback = Effect.fn("GitHistory.runRollback")(function* (
  root: string,
  paths: readonly string[],
  entries: GitConsoleEntry[],
) {
  const fs = yield* FileSystem.FileSystem;
  const realRoot = yield* fs
    .realPath(root)
    .pipe(Effect.mapError((cause) => GitHistoryError.fromCause("git", cause)));
  const headExists = (yield* runLoggedGit(root, ["rev-parse", "--verify", "--quiet", "HEAD"])).ok;
  const trackedRaw = yield* readGitHistory(root, ["ls-files", "-z", "--", ...paths]);
  const trackedSet = new Set(trackedRaw.split("\0").filter(Boolean));
  const inHead: string[] = [];
  const inIndexOnly: string[] = [];
  const untracked: string[] = [];

  for (const relPath of paths) {
    if (
      headExists &&
      (yield* runLoggedGit(root, ["cat-file", "-e", "--end-of-options", `HEAD:${relPath}`])).ok
    ) {
      inHead.push(relPath);
    } else if (trackedSet.has(relPath)) {
      inIndexOnly.push(relPath);
    } else {
      untracked.push(relPath);
    }
  }
  if (inHead.length > 0) {
    const res = yield* runLoggedGit(root, ["checkout", "HEAD", "--", ...inHead]);
    entries.push(res.entry);
    if (!res.ok) {
      return {
        status: "failed" as const,
        message: summarizeFailure(res.entry, "Rollback failed."),
        consoleEntries: entries,
      };
    }
  }
  if (inIndexOnly.length > 0) {
    const res = yield* runLoggedGit(root, ["rm", "-f", "--", ...inIndexOnly]);
    entries.push(res.entry);
    if (!res.ok) {
      return {
        status: "failed" as const,
        message: summarizeFailure(res.entry, "Rollback failed."),
        consoleEntries: entries,
      };
    }
  }
  for (const relPath of untracked) {
    yield* removeUntrackedPath(root, realRoot, relPath, entries);
  }
  return { status: "ok" as const, message: "Changes rolled back.", consoleEntries: entries };
});

const runDeleteRef = Effect.fn("GitHistory.runDeleteRef")(function* (
  root: string,
  action: Extract<GitHistoryMutationAction, { kind: "deleteRef" }>,
  entries: GitConsoleEntry[],
) {
  if (action.refKind === "remote") {
    return yield* runDeleteRemoteRef(root, action, entries);
  }
  if (action.refKind === "tag") {
    return yield* runSimpleGitMutation(
      root,
      ["tag", "-d", "--", action.name],
      entries,
      `Deleted tag ${action.name}.`,
      "Could not delete tag.",
    );
  }
  if (!action.force) {
    const countRes = yield* runLoggedGit(root, [
      "rev-list",
      "--count",
      `HEAD..refs/heads/${action.name}`,
    ]);
    const unmerged = countRes.ok ? Number(countRes.stdout.trim()) : 0;
    if (unmerged > 0) {
      return {
        status: "unmerged_branch_warning" as const,
        message: `Branch ${action.name} has ${unmerged} unmerged commit(s).`,
        unmergedCount: unmerged,
        consoleEntries: entries,
      };
    }
  }
  return yield* runSimpleGitMutation(
    root,
    ["branch", action.force ? "-D" : "-d", "--", action.name],
    entries,
    `Deleted branch ${action.name}.`,
    "Could not delete branch.",
  );
});

const runConflictResolve = Effect.fn("GitHistory.runConflictResolve")(function* (
  root: string,
  action: Extract<GitHistoryMutationAction, { kind: "conflictResolve" }>,
  entries: GitConsoleEntry[],
) {
  if (action.operation === "accept-ours" || action.operation === "accept-theirs") {
    if (!action.path) return yield* new GitHistoryError({ reason: "invalidPath" });
    const flag = action.operation === "accept-ours" ? "--ours" : "--theirs";
    const co = yield* runLoggedGit(root, ["checkout", flag, "--", action.path]);
    entries.push(co.entry);
    if (!co.ok) {
      return {
        status: "failed" as const,
        message: summarizeFailure(co.entry, "Could not resolve conflict."),
        consoleEntries: entries,
      };
    }
    return yield* runSimpleGitMutation(
      root,
      ["add", "--", action.path],
      entries,
      `Resolved ${action.path}.`,
      "Could not stage resolved file.",
    );
  }
  const wt = yield* readHistoryWorkingTree({ cwd: root });
  const op = wt.conflict?.operation ?? "merge";
  return yield* runSimpleGitMutation(
    root,
    action.operation === "abort" ? [op, "--abort"] : ["-c", "core.editor=true", op, "--continue"],
    entries,
    `${op} ${action.operation} completed.`,
    `Could not ${action.operation} ${op}.`,
  );
});

const executeMutationAction = Effect.fn("GitHistory.executeMutationAction")(function* (
  root: string,
  action: GitHistoryMutationAction,
): Effect.fn.Return<
  GitHistoryMutationResult,
  GitHistoryError,
  FileSystem.FileSystem | Path.Path | GitVcsDriver.GitVcsDriver
> {
  const entries: GitConsoleEntry[] = [];
  const simple = (args: readonly string[], okMsg: string, failMsg: string) =>
    runSimpleGitMutation(root, args, entries, okMsg, failMsg);

  switch (action.kind) {
    case "checkout":
      return yield* simple(
        action.detached
          ? ["checkout", "--detach", action.ref]
          : action.createTrackingFrom
            ? ["checkout", "-b", action.ref, "--track", action.createTrackingFrom]
            : ["checkout", action.ref],
        `Checked out ${action.ref}.`,
        "Checkout failed.",
      );
    case "createBranch":
      return yield* simple(
        action.checkout === false
          ? ["branch", "--", action.name, action.startPoint]
          : ["checkout", "-b", action.name, action.startPoint],
        `Created branch ${action.name}.`,
        "Could not create branch.",
      );
    case "createTag":
      return yield* simple(
        action.message?.trim()
          ? ["tag", "-a", action.name, action.revision, "-m", action.message.trim()]
          : ["tag", "--", action.name, action.revision],
        `Created tag ${action.name}.`,
        "Could not create tag.",
      );
    case "merge":
      return yield* simple(["merge", "--", action.ref], `Merged ${action.ref}.`, "Merge failed.");
    case "rebase":
      return yield* simple(
        ["rebase", "--", action.ref],
        `Rebased onto ${action.ref}.`,
        "Rebase failed.",
      );
    case "pull":
      return yield* runPullStep(root, action, entries);
    case "push":
      return yield* runPushStep(root, action, entries);
    case "renameBranch":
      return yield* simple(
        ["branch", "-m", "--", action.oldName, action.newName],
        `Renamed ${action.oldName} to ${action.newName}.`,
        "Could not rename branch.",
      );
    case "deleteRef":
      return yield* runDeleteRef(root, action, entries);
    case "cherryPick":
      return yield* simple(
        ["cherry-pick", action.revision],
        `Cherry-picked ${action.revision.slice(0, 8)}.`,
        "Cherry-pick failed.",
      );
    case "revert":
      return yield* simple(
        ["revert", "--no-edit", action.revision],
        `Reverted ${action.revision.slice(0, 8)}.`,
        "Revert failed.",
      );
    case "reset":
      return yield* simple(
        ["reset", `--${action.mode}`, action.revision],
        `Reset current branch (${action.mode}) to ${action.revision.slice(0, 8)}.`,
        "Reset failed.",
      );
    case "rollback":
      return yield* runRollback(root, action.paths, entries);
    case "commit":
      return yield* runCommitMutation(root, action, entries);
    case "stashSave":
      return yield* simple(
        [
          "stash",
          "push",
          ...(action.includeUntracked ? ["--include-untracked"] : []),
          ...(action.message?.trim() ? ["-m", action.message.trim()] : []),
        ],
        "Changes stashed.",
        "Could not stash changes.",
      );
    case "stashAction":
      return yield* simple(
        ["stash", action.operation, action.stashRef],
        `Stash ${action.operation} completed.`,
        `Stash ${action.operation} failed.`,
      );
    case "conflictResolve":
      return yield* runConflictResolve(root, action, entries);
  }
});

export const runHistoryMutation = Effect.fn("GitHistory.mutate")(function* (
  input: GitHistoryMutationInput,
  guardBeforeExecute?: (root: string) => Effect.Effect<string | null>,
) {
  const root = (yield* readGitHistory(input.cwd, ["rev-parse", "--show-toplevel"])).trim();
  return yield* withGitCheckoutLease(
    root,
    Effect.gen(function* () {
      if (guardBeforeExecute) {
        const failure = yield* guardBeforeExecute(root);
        if (failure !== null) {
          return {
            status: "failed" as const,
            message: failure,
            consoleEntries: [],
          };
        }
      }
      return yield* executeMutationAction(root, input.action);
    }),
  );
});
