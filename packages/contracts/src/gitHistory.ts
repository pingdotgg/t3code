import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import { EnvironmentAuthorizationError } from "./auth.ts";

const Text = Schema.String.check(Schema.isMaxLength(4096));
const Sha = Schema.String.check(Schema.isPattern(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/));
const Revision = Schema.String.check(Schema.isPattern(/^[a-fA-F0-9]{7,64}$/));
const StashRef = Schema.String.check(Schema.isPattern(/^stash@\{\d+\}$/));
const RefToken = Text.check(
  Schema.makeFilter(
    (value) =>
      value.trim().length > 0 &&
      !value.includes("\0") &&
      !value.startsWith("-") &&
      !value.includes(".."),
  ),
);
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000_000 }));
const Timestamp = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 253402300799 }));
const RelativePath = Text.check(
  Schema.makeFilter(
    (path) =>
      path.length > 0 &&
      !path.includes("\0") &&
      !path.startsWith("/") &&
      !/^[A-Za-z]:/.test(path) &&
      !path.replaceAll("\\", "/").split("/").includes(".."),
  ),
);

export const GitHistoryTarget = Schema.Struct({
  cwd: Schema.NonEmptyString.check(Schema.isMaxLength(4096)),
});
export type GitHistoryTarget = typeof GitHistoryTarget.Type;

export const GitHistoryRef = Schema.Struct({
  name: Text,
  sha: Sha,
  kind: Schema.Literals(["local", "remote", "tag"]),
  upstream: Schema.optional(Schema.NullOr(Text)),
});
export type GitHistoryRef = typeof GitHistoryRef.Type;

export const GitHistoryRepository = Schema.Struct({
  root: Text,
  head: Schema.NullOr(Sha),
  branch: Schema.NullOr(Text),
  shallow: Schema.Boolean,
  refs: Schema.Array(GitHistoryRef).check(Schema.isMaxLength(2000)),
  remotes: Schema.Array(Text).check(Schema.isMaxLength(100)),
  truncated: Schema.Boolean,
  userName: Schema.optional(Schema.NullOr(Text)),
  userEmail: Schema.optional(Schema.NullOr(Text)),
});
export type GitHistoryRepository = typeof GitHistoryRepository.Type;

export const GitHistoryLogInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  tips: Schema.Array(Sha).check(Schema.isMaxLength(2001)),
  offset: Count,
  query: Schema.optional(Text),
  author: Schema.optional(Text),
  since: Schema.optional(Timestamp),
  until: Schema.optional(Timestamp),
  path: Schema.optional(RelativePath),
}).check(
  Schema.makeFilter(
    (input) => input.since === undefined || input.until === undefined || input.since <= input.until,
  ),
);
export type GitHistoryLogInput = typeof GitHistoryLogInput.Type;

export const GitHistoryCommit = Schema.Struct({
  sha: Sha,
  parents: Schema.Array(Sha),
  author: Text,
  authorEmail: Text,
  authoredAt: Text,
  committer: Text,
  committerEmail: Text,
  committedAt: Text,
  subject: Schema.String,
});
export type GitHistoryCommit = typeof GitHistoryCommit.Type;

export const GitHistoryLog = Schema.Struct({
  commits: Schema.Array(GitHistoryCommit).check(Schema.isMaxLength(100)),
  nextOffset: Schema.NullOr(Count),
});
export type GitHistoryLog = typeof GitHistoryLog.Type;

export const GitHistoryDetailInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  revision: Revision,
  parent: Schema.optional(Sha),
});
export type GitHistoryDetailInput = typeof GitHistoryDetailInput.Type;

export const GitHistoryFile = Schema.Struct({
  path: Text,
  oldPath: Schema.NullOr(Text),
  status: Text,
});
export type GitHistoryFile = typeof GitHistoryFile.Type;

export const GitHistoryDetail = Schema.Struct({
  commit: GitHistoryCommit,
  message: Schema.String,
  parent: Schema.NullOr(Sha),
  comparisonUnavailable: Schema.Boolean,
  files: Schema.Array(GitHistoryFile).check(Schema.isMaxLength(5000)),
  truncated: Schema.Boolean,
});
export type GitHistoryDetail = typeof GitHistoryDetail.Type;

export const GitHistoryDiffInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  revision: Schema.optional(Revision),
  parent: Schema.optional(Sha),
  workingTree: Schema.optional(Schema.Boolean),
  stashRef: Schema.optional(StashRef),
  ignoreWhitespace: Schema.optional(Schema.Boolean),
  path: RelativePath,
}).check(
  Schema.makeFilter(
    (input) =>
      input.revision !== undefined || input.workingTree === true || input.stashRef !== undefined,
  ),
);
export type GitHistoryDiffInput = typeof GitHistoryDiffInput.Type;

export const GitHistoryDiff = Schema.Struct({ patch: Schema.String, truncated: Schema.Boolean });
export type GitHistoryDiff = typeof GitHistoryDiff.Type;

export const GitHistoryFileContentsInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  revision: Schema.optional(Revision),
  parent: Schema.optional(Sha),
  workingTree: Schema.optional(Schema.Boolean),
  stashRef: Schema.optional(StashRef),
  path: RelativePath,
  oldPath: Schema.optional(Schema.NullOr(RelativePath)),
  status: Schema.optional(Text),
}).check(
  Schema.makeFilter(
    (input) =>
      input.revision !== undefined || input.workingTree === true || input.stashRef !== undefined,
  ),
);
export type GitHistoryFileContentsInput = typeof GitHistoryFileContentsInput.Type;

export const GitHistoryFileContents = Schema.Struct({
  oldContents: Schema.String,
  newContents: Schema.String,
  isBinary: Schema.Boolean,
  truncated: Schema.Boolean,
});
export type GitHistoryFileContents = typeof GitHistoryFileContents.Type;

export const GitWorkingTreeFileStatus = Schema.Literals(["M", "A", "D", "R", "C", "U", "?"]);
export type GitWorkingTreeFileStatus = typeof GitWorkingTreeFileStatus.Type;

export const GitWorkingTreeFile = Schema.Struct({
  path: Text,
  oldPath: Schema.NullOr(Text),
  status: GitWorkingTreeFileStatus,
  staged: Schema.Boolean,
  unstaged: Schema.Boolean,
});
export type GitWorkingTreeFile = typeof GitWorkingTreeFile.Type;

export const GitConflictOperation = Schema.Literals(["merge", "rebase", "cherry-pick"]);
export type GitConflictOperation = typeof GitConflictOperation.Type;

export const GitStashEntry = Schema.Struct({
  ref: StashRef,
  index: Count,
  branch: Text,
  message: Schema.String,
  createdAt: Text,
});
export type GitStashEntry = typeof GitStashEntry.Type;

export const GitHistoryWorkingTreeInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  compareRevision: Schema.optional(Revision),
});
export type GitHistoryWorkingTreeInput = typeof GitHistoryWorkingTreeInput.Type;

export const GitHistoryWorkingTree = Schema.Struct({
  changes: Schema.Array(GitWorkingTreeFile).check(Schema.isMaxLength(5000)),
  unversioned: Schema.Array(GitWorkingTreeFile).check(Schema.isMaxLength(5000)),
  conflict: Schema.NullOr(
    Schema.Struct({
      operation: GitConflictOperation,
      files: Schema.Array(Text).check(Schema.isMaxLength(5000)),
    }),
  ),
  stashes: Schema.Array(GitStashEntry).check(Schema.isMaxLength(200)),
  headMessage: Schema.NullOr(Schema.String),
  truncated: Schema.Boolean,
});
export type GitHistoryWorkingTree = typeof GitHistoryWorkingTree.Type;

export const GitHistoryStashFilesInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  stashRef: StashRef,
});
export type GitHistoryStashFilesInput = typeof GitHistoryStashFilesInput.Type;

export const GitHistoryStashFiles = Schema.Struct({
  files: Schema.Array(GitHistoryFile).check(Schema.isMaxLength(5000)),
  patch: Schema.String,
  truncated: Schema.Boolean,
});
export type GitHistoryStashFiles = typeof GitHistoryStashFiles.Type;

export const GitHistoryFetchInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  remote: Schema.optional(Text),
});
export type GitHistoryFetchInput = typeof GitHistoryFetchInput.Type;

export const GitHistoryFetchResult = Schema.Array(
  Schema.Struct({ remote: Text, error: Schema.NullOr(Text) }),
);
export type GitHistoryFetchResult = typeof GitHistoryFetchResult.Type;

export const GitConsoleEntry = Schema.Struct({
  timestamp: Text,
  command: Schema.Array(Text),
  cwd: Text,
  durationMs: Count,
  exitCode: Schema.Int,
  stdout: Schema.String,
  stderr: Schema.String,
});
export type GitConsoleEntry = typeof GitConsoleEntry.Type;

export const GitResetMode = Schema.Literals(["soft", "mixed", "hard", "keep"]);
export type GitResetMode = typeof GitResetMode.Type;

export const GitHistoryMutationAction = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("checkout"),
    ref: RefToken,
    detached: Schema.optional(Schema.Boolean),
    createTrackingFrom: Schema.optional(RefToken),
  }),
  Schema.Struct({
    kind: Schema.Literal("createBranch"),
    name: RefToken,
    startPoint: RefToken,
    checkout: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("createTag"),
    name: RefToken,
    revision: Revision,
    message: Schema.optional(Text),
  }),
  Schema.Struct({
    kind: Schema.Literal("merge"),
    ref: RefToken,
  }),
  Schema.Struct({
    kind: Schema.Literal("rebase"),
    ref: RefToken,
  }),
  Schema.Struct({
    kind: Schema.Literal("pull"),
    remote: Schema.optional(RefToken),
    branch: Schema.optional(RefToken),
  }),
  Schema.Struct({
    kind: Schema.Literal("push"),
    remote: Schema.optional(RefToken),
    branch: Schema.optional(RefToken),
    forceWithLease: Schema.optional(Schema.Boolean),
    setUpstream: Schema.optional(Schema.Boolean),
    approvedPushHooksDigest: Schema.optional(Schema.NullOr(Text)),
  }),
  Schema.Struct({
    kind: Schema.Literal("renameBranch"),
    oldName: RefToken,
    newName: RefToken,
  }),
  Schema.Struct({
    kind: Schema.Literal("deleteRef"),
    refKind: Schema.Literals(["local", "remote", "tag"]),
    name: RefToken,
    remote: Schema.optional(RefToken),
    force: Schema.optional(Schema.Boolean),
    approvedPushHooksDigest: Schema.optional(Schema.NullOr(Text)),
  }),
  Schema.Struct({
    kind: Schema.Literal("cherryPick"),
    revision: Revision,
  }),
  Schema.Struct({
    kind: Schema.Literal("revert"),
    revision: Revision,
  }),
  Schema.Struct({
    kind: Schema.Literal("reset"),
    revision: Revision,
    mode: GitResetMode,
  }),
  Schema.Struct({
    kind: Schema.Literal("rollback"),
    paths: Schema.Array(RelativePath).check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  }),
  Schema.Struct({
    kind: Schema.Literal("commit"),
    message: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000)),
    paths: Schema.Array(RelativePath).check(Schema.isMaxLength(5000)),
    amend: Schema.optional(Schema.Boolean),
  }).check(Schema.makeFilter((action) => action.amend === true || action.paths.length > 0)),
  Schema.Struct({
    kind: Schema.Literal("stashSave"),
    message: Schema.optional(Text),
    includeUntracked: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("stashAction"),
    operation: Schema.Literals(["apply", "pop", "drop"]),
    stashRef: StashRef,
  }),
  Schema.Struct({
    kind: Schema.Literal("conflictResolve"),
    operation: Schema.Literals(["accept-ours", "accept-theirs", "abort", "continue"]),
    path: Schema.optional(RelativePath),
  }),
]);
export type GitHistoryMutationAction = typeof GitHistoryMutationAction.Type;

export const GitHistoryMutationInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  action: GitHistoryMutationAction,
});
export type GitHistoryMutationInput = typeof GitHistoryMutationInput.Type;

export const GitUnapprovedPushHooks = Schema.Struct({
  files: Schema.Array(Text),
  commands: Schema.Array(Schema.Struct({ name: Text, command: Text })),
  digest: Text,
});
export type GitUnapprovedPushHooks = typeof GitUnapprovedPushHooks.Type;

export const GitHistoryMutationResult = Schema.Struct({
  status: Schema.Literals(["ok", "failed", "unmerged_branch_warning", "push_hooks_unapproved"]),
  message: Schema.NullOr(Schema.String),
  commitSha: Schema.optional(Schema.NullOr(Sha)),
  unmergedCount: Schema.optional(Count),
  unapprovedPushHooks: Schema.optional(GitUnapprovedPushHooks),
  consoleEntries: Schema.Array(GitConsoleEntry),
});
export type GitHistoryMutationResult = typeof GitHistoryMutationResult.Type;

export const GitHistoryGenerateCommitMessageInput = Schema.Struct({
  ...GitHistoryTarget.fields,
  paths: Schema.Array(RelativePath).check(Schema.isMinLength(1), Schema.isMaxLength(5000)),
});
export type GitHistoryGenerateCommitMessageInput = typeof GitHistoryGenerateCommitMessageInput.Type;

export const GitHistoryGenerateCommitMessageResult = Schema.Struct({
  subject: Schema.String,
  body: Schema.String,
  message: Schema.String,
});
export type GitHistoryGenerateCommitMessageResult =
  typeof GitHistoryGenerateCommitMessageResult.Type;

export class GitHistoryError extends Schema.TaggedError<GitHistoryError>()("GitHistoryError", {
  reason: Schema.Literals([
    "git",
    "invalidRevision",
    "invalidParent",
    "invalidPath",
    "invalidRemote",
    "outputLimit",
    "invalidOutput",
    "textGenerationUnavailable",
  ]),
}) {
  static fromCause(reason: GitHistoryError["reason"], cause: unknown) {
    return Object.defineProperty(new GitHistoryError({ reason }), "cause", { value: cause });
  }
  override get message() {
    return {
      git: "Git could not read this repository. Check its path, permissions and connection, then retry.",
      invalidRevision: "The commit is missing or ambiguous. Refresh the history and try again.",
      invalidParent: "The comparison commit is not a parent of this commit.",
      invalidPath: "The file is not part of this commit's changes.",
      invalidRemote: "The selected remote no longer exists. Refresh the repository.",
      outputLimit: "The Git result exceeds the preview limit. Narrow the filters and retry.",
      invalidOutput: "Git returned an unreadable history result.",
      textGenerationUnavailable:
        "AI commit message generation is unavailable. Check provider settings and try again.",
    }[this.reason];
  }
}

export const GIT_HISTORY_METHODS = {
  repository: "git.history.repository",
  log: "git.history.log",
  detail: "git.history.detail",
  diff: "git.history.diff",
  fileContents: "git.history.fileContents",
  workingTree: "git.history.workingTree",
  stashFiles: "git.history.stashFiles",
  fetch: "git.history.fetch",
  mutate: "git.history.mutate",
  generateCommitMessage: "git.history.generateCommitMessage",
} as const;

const Error = Schema.Union([GitHistoryError, EnvironmentAuthorizationError]);
export const GitHistoryRpcGroup = RpcGroup.make(
  Rpc.make(GIT_HISTORY_METHODS.repository, {
    payload: GitHistoryTarget,
    success: GitHistoryRepository,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.log, {
    payload: GitHistoryLogInput,
    success: GitHistoryLog,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.detail, {
    payload: GitHistoryDetailInput,
    success: GitHistoryDetail,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.diff, {
    payload: GitHistoryDiffInput,
    success: GitHistoryDiff,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.fileContents, {
    payload: GitHistoryFileContentsInput,
    success: GitHistoryFileContents,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.workingTree, {
    payload: GitHistoryWorkingTreeInput,
    success: GitHistoryWorkingTree,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.stashFiles, {
    payload: GitHistoryStashFilesInput,
    success: GitHistoryStashFiles,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.fetch, {
    payload: GitHistoryFetchInput,
    success: GitHistoryFetchResult,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.mutate, {
    payload: GitHistoryMutationInput,
    success: GitHistoryMutationResult,
    error: Error,
  }),
  Rpc.make(GIT_HISTORY_METHODS.generateCommitMessage, {
    payload: GitHistoryGenerateCommitMessageInput,
    success: GitHistoryGenerateCommitMessageResult,
    error: Error,
  }),
);
