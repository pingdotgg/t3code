import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

const AmbiguousMatchCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(2));

export const AgentSessionAdoptionSourceIdentity = Schema.Struct({
  provider: Schema.Literals(["claudeAgent", "codex", "pi"]),
  providerInstanceId: ProviderInstanceId,
  providerSessionId: TrimmedNonEmptyString,
});
export type AgentSessionAdoptionSourceIdentity = typeof AgentSessionAdoptionSourceIdentity.Type;

export const AgentSessionAdoptionIsolationMode = Schema.Literals([
  "isolated-copy",
  "patch-to-recipient",
]);
export type AgentSessionAdoptionIsolationMode = typeof AgentSessionAdoptionIsolationMode.Type;

export const AgentSessionAdoptionPreviewInput = Schema.Struct({
  operationId: TrimmedNonEmptyString,
  source: AgentSessionAdoptionSourceIdentity,
  projectId: ProjectId,
  isolationMode: AgentSessionAdoptionIsolationMode,
  snapshotId: TrimmedNonEmptyString,
  selectionId: TrimmedNonEmptyString,
});
export type AgentSessionAdoptionPreviewInput = typeof AgentSessionAdoptionPreviewInput.Type;

export const AgentSessionAdoptionBaseline = Schema.Union([
  Schema.TaggedStruct("SourceSessionBase", {
    snapshotId: TrimmedNonEmptyString,
    fingerprint: TrimmedNonEmptyString,
    workspaceId: TrimmedNonEmptyString,
  }),
  Schema.TaggedStruct("RecipientWorkspace", {
    projectId: ProjectId,
    workspaceId: TrimmedNonEmptyString,
    workspaceRoot: TrimmedNonEmptyString,
    fingerprint: TrimmedNonEmptyString,
  }),
]);
export type AgentSessionAdoptionBaseline = typeof AgentSessionAdoptionBaseline.Type;

export const AgentSessionAdoptionCoverage = Schema.Literals([
  "complete",
  "truncated",
  "unsupported",
]);
export type AgentSessionAdoptionCoverage = typeof AgentSessionAdoptionCoverage.Type;

const AgentSessionAdoptionPreviewSchema = Schema.Struct({
  planId: TrimmedNonEmptyString,
  operationId: TrimmedNonEmptyString,
  snapshotToken: TrimmedNonEmptyString,
  source: AgentSessionAdoptionSourceIdentity,
  sourceNativeSession: Schema.Struct({
    providerId: TrimmedNonEmptyString,
    providerInstanceId: ProviderInstanceId,
    nativeSessionId: TrimmedNonEmptyString,
    opaqueMetadata: Schema.optional(Schema.Unknown),
  }),
  projectId: ProjectId,
  workspaceRoot: TrimmedNonEmptyString,
  baseline: AgentSessionAdoptionBaseline,
  snapshotId: TrimmedNonEmptyString,
  sourceFingerprint: TrimmedNonEmptyString,
  nativeCoverage: AgentSessionAdoptionCoverage,
  displayCoverage: AgentSessionAdoptionCoverage,
  sourceMessageCount: NonNegativeInt,
  displayedMessageCount: NonNegativeInt,
});
export const AgentSessionAdoptionPreview = AgentSessionAdoptionPreviewSchema.check(
  Schema.makeFilter((preview: typeof AgentSessionAdoptionPreviewSchema.Type) => {
    if (
      preview.source.provider !== preview.sourceNativeSession.providerId ||
      preview.source.providerInstanceId !== preview.sourceNativeSession.providerInstanceId ||
      preview.source.providerSessionId !== preview.sourceNativeSession.nativeSessionId
    ) {
      return "Source identity and native-session reference must identify the same session.";
    }
    return (
      preview.displayedMessageCount <= preview.sourceMessageCount ||
      "Displayed message count cannot exceed source message count."
    );
  }),
);
export type AgentSessionAdoptionPreview = typeof AgentSessionAdoptionPreview.Type;

export const AgentSessionAdoptionPreviewResult = Schema.Union([
  Schema.TaggedStruct("Ready", { preview: AgentSessionAdoptionPreview }),
  Schema.TaggedStruct("ProjectMissing", {}),
  Schema.TaggedStruct("ProjectChanged", {}),
  Schema.TaggedStruct("SourceMissing", {}),
  Schema.TaggedStruct("SourceAmbiguous", {
    matchCount: AmbiguousMatchCount,
  }),
  Schema.TaggedStruct("SourceIncomplete", {
    reason: Schema.Literals([
      "discovery-truncated",
      "session-metadata-unresolved",
      "selected-transcript-unreadable",
      "identity-mismatch",
    ]),
  }),
  Schema.TaggedStruct("UnsupportedSource", {}),
]);
export type AgentSessionAdoptionPreviewResult = typeof AgentSessionAdoptionPreviewResult.Type;
