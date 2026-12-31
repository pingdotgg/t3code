import * as Schema from "effect/Schema";
import {
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const SakubanRunScope = Schema.Literals(["slice", "chain"]);
export type SakubanRunScope = typeof SakubanRunScope.Type;

export const ThreadSpecOrigin = Schema.Struct({
  sectionRef: TrimmedNonEmptyString,
  sectionTitle: Schema.optional(TrimmedNonEmptyString),
  scope: SakubanRunScope,
  revision: TrimmedNonEmptyString,
  baseCommit: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
});
export type ThreadSpecOrigin = typeof ThreadSpecOrigin.Type;

export const SakubanSpecFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  content: Schema.String,
  hash: TrimmedNonEmptyString,
  mtimeMs: Schema.Number,
});
export type SakubanSpecFile = typeof SakubanSpecFile.Type;

export const SakubanGitState = Schema.Struct({
  branch: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  dirtySpecFiles: Schema.Array(Schema.String),
});
export type SakubanGitState = typeof SakubanGitState.Type;

export const SakubanContextRole = Schema.Literals([
  "pinned",
  "preamble",
  "lineage",
  "reference",
  "target",
]);
export type SakubanContextRole = typeof SakubanContextRole.Type;

export const SakubanContextPart = Schema.Struct({
  role: SakubanContextRole,
  ref: Schema.String,
  title: Schema.String,
  chars: NonNegativeInt,
  hash: Schema.String,
});
export type SakubanContextPart = typeof SakubanContextPart.Type;

export const SakubanCommit = Schema.Struct({
  sha: TrimmedNonEmptyString,
  shortSha: TrimmedNonEmptyString,
  author: Schema.String,
  date: Schema.String,
  subject: Schema.String,
});
export type SakubanCommit = typeof SakubanCommit.Type;

export const SakubanSectionVersion = Schema.Struct({
  commit: Schema.NullOr(SakubanCommit),
  title: Schema.String,
  source: Schema.String,
});
export type SakubanSectionVersion = typeof SakubanSectionVersion.Type;

export const SakubanProposalFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  baseContent: Schema.NullOr(Schema.String),
  proposedContent: Schema.NullOr(Schema.String),
  currentContent: Schema.NullOr(Schema.String),
});
export type SakubanProposalFile = typeof SakubanProposalFile.Type;

export const SakubanGetWorkspaceInput = Schema.Struct({
  projectId: ProjectId,
});
export type SakubanGetWorkspaceInput = typeof SakubanGetWorkspaceInput.Type;

export const SakubanWorkspaceSnapshot = Schema.Struct({
  projectId: ProjectId,
  specDir: TrimmedNonEmptyString,
  hasGit: Schema.Boolean,
  git: Schema.NullOr(SakubanGitState),
  files: Schema.Array(SakubanSpecFile),
});
export type SakubanWorkspaceSnapshot = typeof SakubanWorkspaceSnapshot.Type;

export const SakubanWriteChapterInput = Schema.Struct({
  projectId: ProjectId,
  path: TrimmedNonEmptyString,
  content: Schema.String,
  baseHash: Schema.NullOr(TrimmedNonEmptyString),
});
export type SakubanWriteChapterInput = typeof SakubanWriteChapterInput.Type;

export const SakubanWriteChapterResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
    file: SakubanSpecFile,
  }),
  Schema.Struct({
    status: Schema.Literal("conflict"),
    current: Schema.NullOr(SakubanSpecFile),
  }),
]);
export type SakubanWriteChapterResult = typeof SakubanWriteChapterResult.Type;

export const SakubanDeleteChapterInput = Schema.Struct({
  projectId: ProjectId,
  path: TrimmedNonEmptyString,
  baseHash: TrimmedNonEmptyString,
});
export type SakubanDeleteChapterInput = typeof SakubanDeleteChapterInput.Type;

export const SakubanDeleteChapterResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ok"),
  }),
  Schema.Struct({
    status: Schema.Literal("conflict"),
    current: Schema.NullOr(SakubanSpecFile),
  }),
]);
export type SakubanDeleteChapterResult = typeof SakubanDeleteChapterResult.Type;

export const SakubanRenameChapterInput = Schema.Struct({
  projectId: ProjectId,
  fromPath: TrimmedNonEmptyString,
  toPath: TrimmedNonEmptyString,
});
export type SakubanRenameChapterInput = typeof SakubanRenameChapterInput.Type;

export const SakubanRenameChapterResult = Schema.Struct({
  files: Schema.Array(SakubanSpecFile),
  rewrittenPaths: Schema.Array(Schema.String),
});
export type SakubanRenameChapterResult = typeof SakubanRenameChapterResult.Type;

export const SakubanCompileContextInput = Schema.Struct({
  projectId: ProjectId,
  sectionRef: TrimmedNonEmptyString,
  scope: SakubanRunScope,
});
export type SakubanCompileContextInput = typeof SakubanCompileContextInput.Type;

export const SakubanCompileContextResult = Schema.Struct({
  targetRef: TrimmedNonEmptyString,
  sectionTitle: Schema.String,
  scope: SakubanRunScope,
  revision: TrimmedNonEmptyString,
  text: Schema.String,
  chars: NonNegativeInt,
  parts: Schema.Array(SakubanContextPart),
  includedRefs: Schema.Array(Schema.String),
  coveredRefs: Schema.Array(Schema.String),
});
export type SakubanCompileContextResult = typeof SakubanCompileContextResult.Type;

export const SakubanPrepareLaunchInput = Schema.Struct({
  projectId: ProjectId,
  sectionRef: TrimmedNonEmptyString,
  scope: SakubanRunScope,
  expectedRevision: Schema.optional(TrimmedNonEmptyString),
});
export type SakubanPrepareLaunchInput = typeof SakubanPrepareLaunchInput.Type;

export const SakubanPrepareLaunchResult = Schema.Struct({
  baseRef: Schema.NullOr(TrimmedNonEmptyString),
  baseCommit: Schema.NullOr(TrimmedNonEmptyString),
  snapshotRef: Schema.NullOr(TrimmedNonEmptyString),
  revision: TrimmedNonEmptyString,
  sectionRef: TrimmedNonEmptyString,
  sectionTitle: Schema.String,
  scope: SakubanRunScope,
  promptText: Schema.String,
  chars: NonNegativeInt,
  coveredRefs: Schema.Array(Schema.String),
});
export type SakubanPrepareLaunchResult = typeof SakubanPrepareLaunchResult.Type;

export const SakubanGetThreadProposalsInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
});
export type SakubanGetThreadProposalsInput = typeof SakubanGetThreadProposalsInput.Type;

export const SakubanThreadProposalsResult = Schema.Struct({
  threadId: ThreadId,
  specDir: TrimmedNonEmptyString,
  files: Schema.Array(SakubanProposalFile),
});
export type SakubanThreadProposalsResult = typeof SakubanThreadProposalsResult.Type;

export const SakubanSpecDiffKind = Schema.Literals(["modified", "added", "removed"]);
export type SakubanSpecDiffKind = typeof SakubanSpecDiffKind.Type;

export const SakubanSpecDiffChange = Schema.Struct({
  ref: Schema.String,
  title: Schema.String,
  role: SakubanContextRole,
  kind: SakubanSpecDiffKind,
  beforeText: Schema.NullOr(Schema.String),
  afterText: Schema.NullOr(Schema.String),
});
export type SakubanSpecDiffChange = typeof SakubanSpecDiffChange.Type;

export const SakubanGetThreadSpecDiffInput = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
});
export type SakubanGetThreadSpecDiffInput = typeof SakubanGetThreadSpecDiffInput.Type;

export const SakubanThreadSpecDiffResult = Schema.Struct({
  threadId: ThreadId,
  sectionRef: Schema.String,
  scope: SakubanRunScope,
  baselineAvailable: Schema.Boolean,
  targetMissing: Schema.Boolean,
  changes: Schema.Array(SakubanSpecDiffChange),
});
export type SakubanThreadSpecDiffResult = typeof SakubanThreadSpecDiffResult.Type;

export const SakubanThreadRunTelemetry = Schema.Struct({
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
  usageStatus: Schema.NullOr(Schema.Literals(["complete", "partial", "unavailable"])),
  inputTokens: Schema.NullOr(NonNegativeInt),
  outputTokens: Schema.NullOr(NonNegativeInt),
  cachedInputTokens: Schema.NullOr(NonNegativeInt),
  reasoningTokens: Schema.NullOr(NonNegativeInt),
  cpuCores: Schema.NullOr(Schema.Number),
  memoryBytes: Schema.NullOr(NonNegativeInt),
  latestAssistantPreview: Schema.NullOr(Schema.String),
});
export type SakubanThreadRunTelemetry = typeof SakubanThreadRunTelemetry.Type;

export const SakubanGetThreadTelemetryInput = Schema.Struct({
  projectId: ProjectId,
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(50)),
});
export type SakubanGetThreadTelemetryInput = typeof SakubanGetThreadTelemetryInput.Type;

export const SakubanThreadTelemetryResult = Schema.Struct({
  entries: Schema.Array(SakubanThreadRunTelemetry),
});
export type SakubanThreadTelemetryResult = typeof SakubanThreadTelemetryResult.Type;

export const SakubanGetSectionHistoryInput = Schema.Struct({
  projectId: ProjectId,
  sectionRef: TrimmedNonEmptyString,
});
export type SakubanGetSectionHistoryInput = typeof SakubanGetSectionHistoryInput.Type;

export const SakubanSectionHistoryResult = Schema.Struct({
  versions: Schema.Array(SakubanSectionVersion),
});
export type SakubanSectionHistoryResult = typeof SakubanSectionHistoryResult.Type;

export const SakubanCheckpointInput = Schema.Struct({
  projectId: ProjectId,
  message: TrimmedNonEmptyString,
});
export type SakubanCheckpointInput = typeof SakubanCheckpointInput.Type;

export const SakubanCheckpointResult = Schema.Struct({
  sha: TrimmedNonEmptyString,
  subject: Schema.String,
});
export type SakubanCheckpointResult = typeof SakubanCheckpointResult.Type;

export class SakubanOperationError extends Schema.TaggedError<SakubanOperationError>()(
  "SakubanOperationError",
  {
    message: Schema.String,
    code: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}
