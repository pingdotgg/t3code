import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  GitRefName,
  NonNegativeInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ThreadHandoff, ThreadGroup } from "./orchestrationV2.ts";
import {
  MAX_HANDOFF_SUBAGENT_BRANCHES,
  OrchestratorMcpImportedMessage,
  OrchestratorMcpPrompt,
} from "./orchestratorMcp.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const ThreadHandoffBranchConflictMode = Schema.Literals(["refuse", "fallback"]);
export type ThreadHandoffBranchConflictMode = typeof ThreadHandoffBranchConflictMode.Type;

export const ThreadHandoffExportInput = Schema.Struct({
  threadId: ThreadId,
  targetEnvironmentId: EnvironmentId,
  targetLabel: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  handoffId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
});
export type ThreadHandoffExportInput = typeof ThreadHandoffExportInput.Type;

export const ThreadHandoffExportBundle = Schema.Struct({
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  downloadRelativeUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
  sizeBytes: NonNegativeInt,
  branch: Schema.NullOr(GitRefName),
  tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type ThreadHandoffExportBundle = typeof ThreadHandoffExportBundle.Type;

export const ThreadHandoffSubagentBranch = Schema.Struct({
  branch: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  commit: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type ThreadHandoffSubagentBranch = typeof ThreadHandoffSubagentBranch.Type;

export const ThreadHandoffExportResult = Schema.Struct({
  handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  sourceEnvironmentId: EnvironmentId,
  threadId: ThreadId,
  title: TrimmedNonEmptyString,
  group: Schema.optionalKey(ThreadGroup),
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  messages: Schema.Array(OrchestratorMcpImportedMessage),
  lfsNotice: Schema.optionalKey(Schema.String),
  subagentBranches: Schema.optionalKey(
    Schema.Array(ThreadHandoffSubagentBranch).check(
      Schema.isMaxLength(MAX_HANDOFF_SUBAGENT_BRANCHES),
    ),
  ),
  bundle: Schema.optionalKey(ThreadHandoffExportBundle),
});
export type ThreadHandoffExportResult = typeof ThreadHandoffExportResult.Type;

export const ThreadHandoffImportInput = Schema.Struct({
  source: Schema.Struct({
    environmentId: EnvironmentId,
    threadId: ThreadId,
    handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  projectId: ProjectId,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(512)),
  group: Schema.optionalKey(ThreadGroup),
  modelSelection: ModelSelection,
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  messages: Schema.Array(OrchestratorMcpImportedMessage).check(Schema.isMaxLength(2_000)),
  subagentBranches: Schema.optionalKey(
    Schema.Array(ThreadHandoffSubagentBranch).check(
      Schema.isMaxLength(MAX_HANDOFF_SUBAGENT_BRANCHES),
    ),
  ),
  bundle: Schema.optionalKey(
    Schema.Struct({
      attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
      branch: Schema.NullOr(GitRefName),
      tip: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
      snapshot: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    }),
  ),
  branchConflict: Schema.optionalKey(ThreadHandoffBranchConflictMode),
  continuationPrompt: Schema.optionalKey(OrchestratorMcpPrompt),
});
export type ThreadHandoffImportInput = typeof ThreadHandoffImportInput.Type;

export const ThreadHandoffImportResult = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  created: Schema.Boolean,
  runId: Schema.NullOr(RunId),
  branch: Schema.NullOr(GitRefName),
  worktreePath: Schema.NullOr(TrimmedNonEmptyString),
});
export type ThreadHandoffImportResult = typeof ThreadHandoffImportResult.Type;

export const ThreadHandoffCompleteOutcome = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("departed"),
    targetEnvironmentId: EnvironmentId,
    targetLabel: Schema.String,
    targetThreadId: ThreadId,
  }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    targetEnvironmentId: EnvironmentId,
    targetLabel: Schema.String,
    lastError: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("cancelled"),
  }),
]);
export type ThreadHandoffCompleteOutcome = typeof ThreadHandoffCompleteOutcome.Type;

export const ThreadHandoffCompleteInput = Schema.Struct({
  threadId: ThreadId,
  handoffId: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  bundleAttachmentId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  outcome: ThreadHandoffCompleteOutcome,
});
export type ThreadHandoffCompleteInput = typeof ThreadHandoffCompleteInput.Type;

export const ThreadHandoffCompleteResult = Schema.Struct({
  handoff: Schema.NullOr(OrchestrationV2ThreadHandoff),
});
export type ThreadHandoffCompleteResult = typeof ThreadHandoffCompleteResult.Type;
