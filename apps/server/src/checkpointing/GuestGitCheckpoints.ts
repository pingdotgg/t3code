import { VcsProcessExitError, VcsProcessOutputReadError } from "@t3tools/contracts/vcs";
import * as Effect from "effect/Effect";

import { makeGitCheckpointQueries } from "../vcs/GitCheckpointQueries.ts";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import { PATCH_RENDER_PREFIX_ARGS } from "../vcs/GitVcsDriverCore.ts";
import type { GuestGitRequest, GuestWorkspace } from "../workspace/ManagedGuestWorkspace.ts";

const identity = String.raw`
export GIT_AUTHOR_NAME='T3 Code' GIT_AUTHOR_EMAIL=t3code@users.noreply.github.com
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
durable_git() { git -c core.fsync=objects,reference -c core.fsyncMethod=fsync -c commit.gpgSign=false "$@"; }
`;

const temporaryIndex = String.raw`
index=$(git rev-parse --path-format=absolute --git-path index)
scratch=$(mktemp -d /tmp/t3-checkpoint.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
if [ -f "$index" ]; then
  cp -p -- "$index" "$scratch/index"
fi
export GIT_INDEX_FILE="$scratch/index"
index_git() {
  git -c core.splitIndex=false -c splitIndex.sharedIndexExpire=never -c core.ignoreStat=false "$@"
}
`;

const captureScript =
  String.raw`
set -eu
ref=$1
shift
` +
  identity +
  temporaryIndex +
  String.raw`
head=$(git rev-parse --verify --quiet HEAD^{commit}) || head=
if [ -f "$GIT_INDEX_FILE" ] && [ "$(git config --bool core.sparseCheckout)" != true ]; then
  # Stage entries omit the index flags that would hide worktree edits from git add.
  root=$(git rev-parse --show-toplevel)
  index_git -C "$root" ls-files --stage -z > "$scratch/entries"
  rm -- "$GIT_INDEX_FILE"
  index_git -C "$root" update-index -z --index-info < "$scratch/entries"
fi
index_git -c core.fsync=objects,reference -c core.fsyncMethod=fsync add -A -- . "$@"
tree=$(index_git -c core.fsync=objects,reference -c core.fsyncMethod=fsync write-tree)
if [ -n "$head" ]; then
  commit=$(durable_git commit-tree "$tree" -p "$head" -m "t3 checkpoint ref=$ref")
else
  commit=$(durable_git commit-tree "$tree" -m "t3 checkpoint ref=$ref")
fi
durable_git update-ref "$ref" "$commit"
printf '%s\n' "$commit"
`;

const restoreScript =
  String.raw`
set -eu
commit=$1
shift
` +
  temporaryIndex +
  String.raw`
index_git ls-files --cached --with-tree="$commit" -z -- . "$@" > "$scratch/tracked"
if [ -s "$scratch/tracked" ]; then
  if [ "$(git config --bool core.sparseCheckout)" != true ]; then
    index_git restore --source="$commit" --staged --worktree --ignore-skip-worktree-bits -- . "$@"
  else
    index_git restore --source="$commit" --staged --worktree -- . "$@"
  fi
fi
# Removing an untracked ignore file can expose files that were ignored on the first pass.
for pass in 1 2 3 4; do
  index_git clean -fd -- . "$@" > "$scratch/cleaned"
  if [ ! -s "$scratch/cleaned" ]; then
    exit 0
  fi
done
index_git clean -dn -- . "$@" > "$scratch/cleaned"
if [ -s "$scratch/cleaned" ]; then
  exit 1
fi
`;

const captureHeadScript =
  String.raw`
set -eu
ref=$1
head=$2
seen_at=$3
` +
  identity +
  String.raw`
if [ -n "$seen_at" ]; then
  export GIT_COMMITTER_DATE="@$seen_at +0000"
fi
commit=$(durable_git commit-tree "$head^{tree}" -p "$head" -m "t3 checkpoint ref=$ref")
durable_git update-ref "$ref" "$commit"
`;

const exclusions = (paths?: ReadonlyArray<string>) =>
  (paths ?? []).map((path) => `:(exclude,literal)${path}`);

const objectId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export const GUEST_CHECKPOINT_RESTORE_OPERATION = "GuestGitCheckpoints.restoreCheckpoint";

export function makeGuestGitCheckpoints(workspace: GuestWorkspace, cwd: string) {
  const commandError = (operation: string, detail: string, cause?: unknown) =>
    new VcsProcessOutputReadError({
      operation,
      command: "git",
      cwd,
      stream: "stdout",
      cause: cause ?? new Error(detail),
    });

  const run = Effect.fnUntraced(function* (
    operation: string,
    args: ReadonlyArray<string>,
    options: Omit<GuestGitRequest, "args"> & {
      readonly script?: string;
      readonly allowNonZeroExit?: boolean;
    } = {},
  ) {
    const { script, allowNonZeroExit, ...output } = options;
    const request = { maxOutputBytes: 4096, ...output, args };
    const process =
      script === undefined ? workspace.git(request) : workspace.gitScript?.({ ...request, script });
    if (process === undefined) {
      return yield* commandError(operation, "Guest checkpoint execution is unavailable.");
    }
    const result = yield* process.pipe(
      Effect.mapError((cause) => commandError(operation, cause.message, cause)),
    );
    if (!allowNonZeroExit && result.code !== 0) {
      return yield* new VcsProcessExitError({
        operation,
        command: "git",
        cwd,
        exitCode: result.code,
        detail: "Git could not complete the checkpoint operation in the managed guest.",
      });
    }
    if (result.stdoutInvalidUtf8) {
      return yield* commandError(operation, "Git returned an invalid checkpoint response.");
    }
    return result;
  });

  const { resolveTurnStart, listAuthoredPaths } = makeGitCheckpointQueries((input) =>
    run(input.operation, input.args, {
      ...(input.allowNonZeroExit === undefined ? {} : { allowNonZeroExit: input.allowNonZeroExit }),
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      stdin: input.stdin,
      maxOutputBytes: input.maxOutputBytes ?? VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
      outputMode: input.outputMode,
    }).pipe(Effect.map((result) => ({ ...result, exitCode: result.code }))),
  );

  const resolveCommit = Effect.fnUntraced(function* (operation: string, ref: string) {
    const result = yield* run(
      operation,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
      { allowNonZeroExit: true },
    );
    const commit = result.stdout.trim();
    if (result.code === 1 && commit === "") return null;
    if (result.code !== 0 || !objectId.test(commit)) {
      return yield* commandError(operation, "Git could not resolve the checkpoint ref.");
    }
    return commit;
  });

  const revisionInfo = Effect.fnUntraced(function* (operation: string, revision: string) {
    const result = yield* run(operation, [
      "-c",
      "log.showSignature=false",
      "show",
      "--no-patch",
      "--format=%T %ct %P",
      revision,
      "--",
    ]);
    const [tree = "", capturedAt = "", head = ""] = result.stdout.trim().split(" ");
    if (!objectId.test(tree) || !/^\d+$/.test(capturedAt)) {
      return yield* commandError(operation, "Git returned invalid checkpoint revision metadata.");
    }
    return { tree, capturedAt, head };
  });

  const isGitRepository = Effect.fn("GuestGitCheckpoints.isGitRepository")(function* () {
    const operation = "GuestGitCheckpoints.isGitRepository";
    const result = yield* run(operation, ["rev-parse", "--is-inside-work-tree"], {
      allowNonZeroExit: true,
    });
    if (result.code === 0) return result.stdout.trim() === "true";
    if (result.stderr.startsWith("fatal: not a git repository")) return false;
    return yield* commandError(operation, "Git could not inspect the managed guest checkout.");
  });

  const checkpoints: VcsDriver.VcsCheckpointOps = {
    captureCheckpoint: Effect.fn("GuestGitCheckpoints.captureCheckpoint")(function* (input) {
      const operation = "GuestGitCheckpoints.captureCheckpoint";
      const from =
        input.previousCheckpointRef === undefined ||
        input.previousCheckpointRef === input.checkpointRef
          ? null
          : yield* resolveCommit(operation, input.previousCheckpointRef);
      const capture = yield* run(
        operation,
        [input.checkpointRef, ...exclusions(input.excludePaths)],
        { script: captureScript },
      );
      const to = capture.stdout.trim();
      if (!objectId.test(to)) {
        return yield* commandError(operation, "Git did not report the captured checkpoint commit.");
      }
      if (from === null) return null;
      const [start, end] = yield* Effect.all([
        revisionInfo(operation, from),
        revisionInfo(operation, to),
      ]);
      return {
        from,
        to,
        fromCapturedAt: start.capturedAt,
        startHead: start.head,
        endHead: end.head,
        unchanged: start.tree === end.tree,
      };
    }),
    resolveCleanHead: Effect.fn("GuestGitCheckpoints.resolveCleanHead")(function* () {
      const operation = "GuestGitCheckpoints.resolveCleanHead";
      const status = yield* run(
        operation,
        ["--no-optional-locks", "status", "--porcelain=v2", "--branch", "--untracked-files=normal"],
        { outputMode: "truncate" },
      );
      if (status.stdoutTruncated) return null;
      const lines = status.stdout.trimEnd().split("\n");
      if (lines.some((line) => !line.startsWith("# "))) return null;
      const head = lines.find((line) => line.startsWith("# branch.oid "))?.slice(13);
      return head !== undefined && objectId.test(head) ? head : null;
    }),
    captureHeadCheckpoint: (input) =>
      run(
        "GuestGitCheckpoints.captureHeadCheckpoint",
        [input.checkpointRef, input.head, input.seenAt?.toString() ?? ""],
        { script: captureHeadScript },
      ).pipe(Effect.asVoid),
    hasCheckpointRef: (input) =>
      resolveCommit("GuestGitCheckpoints.hasCheckpointRef", input.checkpointRef).pipe(
        Effect.map((commit) => commit !== null),
      ),
    // Not implemented for guests: false makes each capture stage the checkout in full.
    copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
    copyCheckpointRef: Effect.fn("GuestGitCheckpoints.copyCheckpointRef")(function* (input) {
      const operation = "GuestGitCheckpoints.copyCheckpointRef";
      const source = yield* resolveCommit(operation, input.fromCheckpointRef);
      if (source === null) return false;
      const copied = yield* run(
        operation,
        ["-c", "core.fsync=reference", "update-ref", input.toCheckpointRef, source, ""],
        { allowNonZeroExit: true },
      );
      if (copied.code === 0 || (yield* resolveCommit(operation, input.toCheckpointRef)) !== null) {
        return true;
      }
      return yield* commandError(operation, "Git could not copy the checkpoint ref.");
    }),
    restoreCheckpoint: Effect.fn("GuestGitCheckpoints.restoreCheckpoint")(function* (input) {
      const operation = GUEST_CHECKPOINT_RESTORE_OPERATION;
      const commit =
        (yield* resolveCommit(operation, input.checkpointRef)) ??
        (input.fallbackToHead === true ? yield* resolveCommit(operation, "HEAD") : null);
      if (commit === null) return false;
      yield* run(operation, [commit, ...exclusions(input.excludePaths)], {
        script: restoreScript,
      }).pipe(Effect.uninterruptible);
      return true;
    }),
    diffCheckpoints: Effect.fn("GuestGitCheckpoints.diffCheckpoints")(function* (input) {
      const operation = "GuestGitCheckpoints.diffCheckpoints";
      if (input.filePaths?.length === 0) return "";
      const from =
        input.range?.from ??
        (yield* resolveCommit(operation, yield* resolveTurnStart(input))) ??
        (input.fallbackFromToHead === true ? yield* resolveCommit(operation, "HEAD") : null);
      const to = input.range?.to ?? (yield* resolveCommit(operation, input.toCheckpointRef));
      if (from === null || to === null) {
        return yield* commandError(operation, "A checkpoint ref is unavailable for the diff.");
      }
      const excluded = exclusions(input.excludePaths);
      const paths = input.filePaths?.map((file) => `:(top,literal)${file}`);
      const diff = yield* run(
        operation,
        [
          "-c",
          "diff.relative=false",
          "-c",
          "diff.suppressBlankEmpty=false",
          "diff",
          ...(input.format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--submodule=short",
          ...PATCH_RENDER_PREFIX_ARGS,
          ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
          from,
          to,
          "--",
          ...(paths ?? (excluded.length > 0 ? ["."] : [])),
          ...excluded,
        ],
        {
          maxOutputBytes: input.maxOutputBytes ?? VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: input.format === "numstat" ? "error" : "truncate",
        },
      );
      return diff.stdout;
    }),
    listAuthoredPaths,
    // Guest capture and restore run on a temporary index, so the real one never needs saving.
    saveIndex: () => Effect.succeed(Effect.void),
    deleteCheckpointRefs: Effect.fn("GuestGitCheckpoints.deleteCheckpointRefs")(function* (input) {
      if (input.checkpointRefs.length === 0) return;
      yield* run(
        "GuestGitCheckpoints.deleteCheckpointRefs",
        ["-c", "core.fsync=reference", "update-ref", "--stdin"],
        {
          stdin: input.checkpointRefs.map((ref) => `delete ${ref}\n`).join(""),
        },
      );
    }),
  };
  return { isGitRepository, checkpoints };
}
