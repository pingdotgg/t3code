import {
  GitHistoryError,
  GitHistoryStashFiles,
  GitHistoryWorkingTree,
  type GitConflictOperation,
  type GitHistoryFile,
  type GitHistoryStashFilesInput,
  type GitHistoryWorkingTreeInput,
  type GitWorkingTreeFile,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import {
  parseHistoryFiles,
  parsePorcelainV2WorkingTree,
  parseStashList,
} from "./gitHistoryParsing.ts";
import {
  PATCH_OPTIONS,
  readGitHistory,
  resolveCommitSha,
  runGitHistory,
} from "./gitHistoryReads.ts";

const invalidOutput = (cause?: unknown) => GitHistoryError.fromCause("invalidOutput", cause);
const decodeWorkingTree = Schema.decodeUnknownEffect(GitHistoryWorkingTree);
const decodeStashFiles = Schema.decodeUnknownEffect(GitHistoryStashFiles);

const detectConflictOperation = Effect.fn("GitHistory.detectConflictOperation")(function* (
  cwd: string,
  root: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const pathSvc = yield* Path.Path;
  const checkGitPath = (name: string) =>
    runGitHistory(cwd, ["rev-parse", "--git-path", name], true).pipe(
      Effect.flatMap((res) =>
        res.exitCode === 0
          ? fs
              .exists(pathSvc.resolve(root, res.stdout.trim()))
              .pipe(Effect.orElseSucceed(() => false))
          : Effect.succeed(false),
      ),
    );
  if (
    (yield* checkGitPath("rebase-merge")) ||
    (yield* checkGitPath("rebase-apply")) ||
    (yield* checkGitPath("REBASE_HEAD"))
  ) {
    return "rebase" as GitConflictOperation;
  }
  if (yield* checkGitPath("CHERRY_PICK_HEAD")) return "cherry-pick" as GitConflictOperation;
  if (yield* checkGitPath("MERGE_HEAD")) return "merge" as GitConflictOperation;
  return null;
});

function mapHistoryFileToWorkingTree(file: GitHistoryFile): GitWorkingTreeFile {
  const first = file.status[0];
  const status =
    first === "A" || first === "D" || first === "R" || first === "C" || first === "U" ? first : "M";
  return {
    path: file.path,
    oldPath: file.oldPath,
    status,
    staged: false,
    unstaged: true,
  };
}

export const readHistoryWorkingTree = Effect.fn("GitHistory.workingTree")(function* (
  input: GitHistoryWorkingTreeInput,
) {
  const root = (yield* readGitHistory(input.cwd, ["rev-parse", "--show-toplevel"])).trim();
  const statusRes = yield* runGitHistory(input.cwd, [
    "status",
    "--porcelain=v2",
    "-z",
    "--untracked-files=all",
  ]);
  const parsed = parsePorcelainV2WorkingTree(statusRes.stdout, statusRes.stdoutTruncated);

  let trackedChanges = parsed.changes;
  let truncated = statusRes.stdoutTruncated;
  if (input.compareRevision !== undefined) {
    const baseSha = yield* resolveCommitSha(input.cwd, input.compareRevision);
    const cmpRes = yield* runGitHistory(input.cwd, [
      "diff",
      ...PATCH_OPTIONS,
      "--name-status",
      "-z",
      baseSha,
      "--",
    ]);
    const cmpFiles = yield* Effect.try({
      try: () => parseHistoryFiles(cmpRes.stdout, cmpRes.stdoutTruncated),
      catch: invalidOutput,
    });
    trackedChanges = cmpFiles.slice(0, 5000).map(mapHistoryFileToWorkingTree);
    truncated = truncated || cmpRes.stdoutTruncated || cmpFiles.length > 5000;
  }

  const conflictOp = yield* detectConflictOperation(input.cwd, root);
  const conflict =
    conflictOp !== null || parsed.conflictPaths.length > 0
      ? {
          operation: conflictOp ?? ("merge" as const),
          files: [...new Set(parsed.conflictPaths)].slice(0, 5000),
        }
      : null;

  const stashRes = yield* runGitHistory(
    input.cwd,
    ["stash", "list", "--max-count=200", "-z", "--format=%gd%x00%gs%x00%cI"],
    true,
  );
  const stashes = stashRes.exitCode === 0 ? parseStashList(stashRes.stdout) : [];

  const headMsgRes = yield* runGitHistory(
    input.cwd,
    ["log", "-1", "--no-show-signature", "--encoding=UTF-8", "--format=%B", "HEAD", "--"],
    true,
  );
  const headMessage = headMsgRes.exitCode === 0 ? headMsgRes.stdout.trimEnd() : null;

  return yield* decodeWorkingTree({
    changes: trackedChanges.slice(0, 5000),
    unversioned: parsed.unversioned.slice(0, 5000),
    conflict,
    stashes: stashes.slice(0, 200),
    headMessage,
    truncated: truncated || trackedChanges.length > 5000 || parsed.unversioned.length > 5000,
  }).pipe(Effect.mapError(invalidOutput));
});

export const readHistoryStashFiles = Effect.fn("GitHistory.stashFiles")(function* (
  input: GitHistoryStashFilesInput,
) {
  const namesRes = yield* runGitHistory(input.cwd, [
    "stash",
    "show",
    "--include-untracked",
    "--name-status",
    "-z",
    input.stashRef,
  ]);
  const files = yield* Effect.try({
    try: () => parseHistoryFiles(namesRes.stdout, namesRes.stdoutTruncated),
    catch: invalidOutput,
  });
  const patchRes = yield* runGitHistory(input.cwd, [
    "stash",
    "show",
    "-p",
    "--include-untracked",
    ...PATCH_OPTIONS,
    input.stashRef,
  ]);
  return yield* decodeStashFiles({
    files: files.slice(0, 5000),
    patch: patchRes.stdout,
    truncated: namesRes.stdoutTruncated || patchRes.stdoutTruncated || files.length > 5000,
  }).pipe(Effect.mapError(invalidOutput));
});
