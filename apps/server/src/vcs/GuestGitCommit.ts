import { GitCommandError } from "@t3tools/contracts/git";
import * as Effect from "effect/Effect";

import type { GuestWorkspace } from "../workspace/ManagedGuestWorkspace.ts";
import { guestGit } from "./GuestGitActions.ts";

const GUEST_COMMIT_SCRIPT = `set -eu
cd /workspace
mode=$1
expected_head=$2
expected_tree=$3
expected_branch=$4
shift 4
index=$(git rev-parse --path-format=absolute --git-path index)
lock="$index.lock"
if ! (set -C; : > "$lock") 2>/dev/null; then
  printf '%s\\n' index-busy
  exit 0
fi
remove_lock=1
scratch=
trap '[ "$remove_lock" -eq 0 ] || rm -f -- "$lock"; [ -z "$scratch" ] || rm -rf -- "$scratch"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply sequencer SQUASH_MSG
do
  if [ -e "$(git rev-parse --git-path "$state")" ]; then
    printf '%s\\n' operation-in-progress
    exit 0
  fi
done
unmerged=$(git ls-files --unmerged)
if [ -n "$unmerged" ]; then
  printf '%s\\n' operation-in-progress
  exit 0
fi
if [ -f "$index" ]; then
  cp -p -- "$index" "$lock"
else
  scratch=$(mktemp -d "$lock.init.XXXXXXXX")
  GIT_INDEX_FILE="$scratch/index" git read-tree --empty
  mv -f -- "$scratch/index" "$lock"
fi
if [ "$mode" != commit ]; then
  if [ -z "$scratch" ]; then
    scratch=$(mktemp -d "$lock.prepare.XXXXXXXX")
  fi
  objects=$(git rev-parse --path-format=absolute --git-path objects)
  mkdir "$scratch/objects"
  export GIT_OBJECT_DIRECTORY="$scratch/objects"
  export GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"
fi
export GIT_INDEX_FILE="$lock"
git -c core.splitIndex=false -c splitIndex.sharedIndexExpire=never update-index --no-split-index >/dev/null
git -c core.splitIndex=false --literal-pathspecs add -A -- "$@" >/dev/null
if git --literal-pathspecs diff --cached --quiet --no-ext-diff --no-textconv -- "$@"; then
  printf '%s\\n' no-changes
  exit 0
else
  status=$?
  [ "$status" -eq 1 ] || exit "$status"
fi
if [ "$mode" != commit ] || [ -n "$expected_tree" ]; then
  head=$(git rev-parse --verify --quiet HEAD) || head=unborn
  tree=$(git write-tree)
  branch=$(git branch --show-current)
  if [ "$mode" != commit ]; then
    printf '%s\\0' prepared "$head" "$tree" "$branch"
    if [ "$mode" = prepare ]; then
      git --literal-pathspecs diff --cached --no-color --no-ext-diff --no-textconv \\
        --stat=200,140,24 --patch --minimal -- "$@"
    fi
    exit 0
  fi
  if [ "$head" != "$expected_head" ] || [ "$tree" != "$expected_tree" ] ||
     [ "$branch" != "$expected_branch" ]; then
    printf '%s\\n' snapshot-changed
    exit 0
  fi
fi
if ! git var GIT_AUTHOR_IDENT >/dev/null 2>&1 ||
   ! git var GIT_COMMITTER_IDENT >/dev/null 2>&1; then
  printf '%s\\n' identity-unavailable
  exit 0
fi
if [ "$#" -eq 0 ]; then
  git -c core.splitIndex=false commit --quiet --cleanup=verbatim --file=- >/dev/null
else
  git -c core.splitIndex=false --literal-pathspecs commit --quiet --cleanup=verbatim --file=- --only -- "$@" >/dev/null
fi
remove_lock=0
commit=$(git rev-parse --verify HEAD) || commit=
if ! mv -f -- "$lock" "$index"; then
  printf '%s\\n' index-install-failed
  exit 0
fi
printf '%s\\n' "$commit"
`;

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_PATH_ARGUMENT_BYTES = 64 * 1024;
const COMMIT_CONTEXT_MAX_OUTPUT_BYTES = 64 * 1024;

interface GuestCommitSnapshot {
  readonly head: string;
  readonly tree: string;
  readonly branch: string;
}

const runGuestCommitScript = Effect.fn("runGuestCommitScript")(function* (
  workspace: GuestWorkspace,
  input:
    | { readonly mode: "prepare" | "snapshot" }
    | {
        readonly mode: "commit";
        readonly message: string;
        readonly snapshot?: GuestCommitSnapshot;
      },
  filePaths: ReadonlyArray<string>,
) {
  const operation = input.mode === "commit" ? "commitGuestGit" : "prepareGuestGitCommit";
  const failure = (detail: string) =>
    new GitCommandError({
      operation,
      command: "git commit",
      cwd: workspace.workspaceRoot,
      detail,
    });
  if (
    filePaths.some(
      (file) =>
        file.startsWith("/") ||
        file.includes("\0") ||
        file.split("/").some((part) => part === ".."),
    ) ||
    filePaths.reduce((bytes, file) => bytes + Buffer.byteLength(file) + 1, 0) >
      MAX_PATH_ARGUMENT_BYTES
  ) {
    return yield* failure("Select a smaller set of repository-relative files, then retry.");
  }
  if (input.mode === "commit" && input.message.includes("\0")) {
    return yield* failure("Remove the NUL character from the commit message, then retry.");
  }
  const result = yield* guestGit(workspace, operation, {
    args: [
      input.mode,
      input.mode === "commit" ? (input.snapshot?.head ?? "") : "",
      input.mode === "commit" ? (input.snapshot?.tree ?? "") : "",
      input.mode === "commit" ? (input.snapshot?.branch ?? "") : "",
      ...filePaths,
    ],
    script: GUEST_COMMIT_SCRIPT,
    ...(input.mode === "commit"
      ? { stdin: input.message + "\n" }
      : { maxOutputBytes: COMMIT_CONTEXT_MAX_OUTPUT_BYTES, outputMode: "truncate" }),
    timeoutMs: 120_000,
  });
  switch (result.stdout.trim()) {
    case "no-changes":
      return null;
    case "index-busy":
      return yield* failure("Wait for the other guest Git operation to finish, then retry.");
    case "operation-in-progress":
      return yield* failure(
        "Finish or abort the current Git operation in the guest terminal before committing.",
      );
    case "snapshot-changed":
      return yield* failure(
        "The staged guest changes moved while generating the message. Review them and retry.",
      );
    case "identity-unavailable":
      return yield* failure(
        "Configure Git user.name and user.email inside the guest before committing.",
      );
    case "index-install-failed":
      return yield* failure(
        "The commit succeeded. Recover the staged index from Git's index lock before continuing.",
      );
    default:
      return result;
  }
});

export const commitGuestGit = Effect.fn("commitGuestGit")(function* (
  workspace: GuestWorkspace,
  message: string,
  filePaths: ReadonlyArray<string> = [],
  snapshot?: GuestCommitSnapshot,
) {
  const result = yield* runGuestCommitScript(
    workspace,
    { mode: "commit", message, ...(snapshot === undefined ? {} : { snapshot }) },
    filePaths,
  );
  if (result === null) return null;
  const commitSha = result.stdout.trim();
  if (COMMIT_ID.test(commitSha)) return commitSha;
  return yield* new GitCommandError({
    operation: "commitGuestGit",
    command: "git commit",
    cwd: workspace.workspaceRoot,
    detail: "Git did not return a commit SHA. Inspect the guest Git status before retrying.",
  });
});

export const prepareGuestGitCommit = Effect.fn("prepareGuestGitCommit")(function* (
  workspace: GuestWorkspace,
  filePaths: ReadonlyArray<string> = [],
  options?: { readonly includePatch: boolean },
) {
  const result = yield* runGuestCommitScript(
    workspace,
    { mode: options?.includePatch === false ? "snapshot" : "prepare" },
    filePaths,
  );
  if (result === null) return null;
  const framed = /^prepared\0([^\0]+)\0([^\0]+)\0([^\0]*)\0([\s\S]*)$/.exec(result.stdout);
  const [, head, tree, branch, diff] = framed ?? [];
  if (
    head === undefined ||
    (head !== "unborn" && !COMMIT_ID.test(head)) ||
    tree === undefined ||
    !COMMIT_ID.test(tree) ||
    branch === undefined ||
    diff === undefined
  ) {
    return yield* new GitCommandError({
      operation: "prepareGuestGitCommit",
      command: "git diff --cached",
      cwd: workspace.workspaceRoot,
      detail: "Git did not return a staged guest diff.",
    });
  }
  const patchStart = diff.search(/^diff --git /m);
  const summary = patchStart === -1 ? diff : diff.slice(0, patchStart);
  const patch = patchStart === -1 ? "" : diff.slice(patchStart);
  return {
    branch: branch || null,
    stagedSummary: summary.trim(),
    stagedPatch: result.stdoutTruncated ? patch + "\n\n[truncated]" : patch,
    snapshot: { head, tree, branch },
  };
});
