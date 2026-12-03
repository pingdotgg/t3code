// Deliverables as first-class results: a versioned, provenance-carrying index
// of what a bot produced. Project-visible by default; a signed link is a
// separate, revocable opt-in built on the server's asset signer.
import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotId } from "./bot.ts";

export const BotDeliverableKind = Schema.Literals(["report", "file", "draft_pr", "test_result"]);
export type BotDeliverableKind = typeof BotDeliverableKind.Type;

export const BotDeliverableVisibility = Schema.Literals(["project", "signed_link"]);
export type BotDeliverableVisibility = typeof BotDeliverableVisibility.Type;

export const BotDeliverableItem = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: BotDeliverableKind,
  label: TrimmedNonEmptyString,
  reference: TrimmedNonEmptyString,
  summary: Schema.optionalKey(Schema.String),
  passed: Schema.optionalKey(Schema.Boolean),
});
export type BotDeliverableItem = typeof BotDeliverableItem.Type;

export const BotDeliverableProvenance = Schema.Struct({
  botId: Schema.optionalKey(BotId),
  threadId: Schema.optionalKey(ThreadId),
  runId: Schema.optionalKey(Schema.String),
  workflowRunId: Schema.optionalKey(Schema.String),
  sourceTitle: Schema.optionalKey(Schema.String),
});
export type BotDeliverableProvenance = typeof BotDeliverableProvenance.Type;

export const BotDeliverable = Schema.Struct({
  id: TrimmedNonEmptyString,
  logicalKey: TrimmedNonEmptyString,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  provenance: BotDeliverableProvenance,
  items: Schema.Array(BotDeliverableItem).check(Schema.isMinLength(1)),
  visibility: BotDeliverableVisibility,
  signedToken: Schema.optionalKey(Schema.String),
  signedExpiresAt: Schema.optionalKey(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotDeliverable = typeof BotDeliverable.Type;

export const BotDeliverableListInput = Schema.Struct({
  projectId: Schema.optionalKey(ProjectId),
  botId: Schema.optionalKey(BotId),
  kind: Schema.optionalKey(BotDeliverableKind),
});
export type BotDeliverableListInput = typeof BotDeliverableListInput.Type;

export const BotDeliverableListResult = Schema.Struct({
  deliverables: Schema.Array(BotDeliverable),
});
export type BotDeliverableListResult = typeof BotDeliverableListResult.Type;

export const BotDeliverableIndexInput = Schema.Struct({
  logicalKey: TrimmedNonEmptyString,
  projectId: ProjectId,
  title: TrimmedNonEmptyString,
  provenance: BotDeliverableProvenance,
  items: Schema.Array(BotDeliverableItem).check(Schema.isMinLength(1)),
});
export type BotDeliverableIndexInput = typeof BotDeliverableIndexInput.Type;

export const BotDeliverableIndexResult = Schema.Struct({
  deliverable: BotDeliverable,
});
export type BotDeliverableIndexResult = typeof BotDeliverableIndexResult.Type;

export const BotDeliverablePublishInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  ttlSeconds: Schema.optionalKey(Schema.Int),
});
export type BotDeliverablePublishInput = typeof BotDeliverablePublishInput.Type;

export const BotDeliverablePublishResult = Schema.Struct({
  deliverable: BotDeliverable,
  signedUrl: Schema.String,
});
export type BotDeliverablePublishResult = typeof BotDeliverablePublishResult.Type;

export const BotDeliverableRevokePublishInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type BotDeliverableRevokePublishInput = typeof BotDeliverableRevokePublishInput.Type;

export const BotDeliverableRevokePublishResult = Schema.Struct({
  deliverable: BotDeliverable,
});
export type BotDeliverableRevokePublishResult = typeof BotDeliverableRevokePublishResult.Type;

export class BotDeliverableError extends Schema.TaggedError<BotDeliverableError>()(
  "BotDeliverableError",
  {
    message: Schema.String,
    deliverableId: Schema.optionalKey(Schema.String),
  },
) {}

/**
 * File items reference paths inside the project, never outside it: no empty
 * strings, no null bytes, no absolute roots and no `..` traversal.
 */
export function isSafeDeliverableFilePath(ref: string): boolean {
  if (ref.length === 0 || ref.includes("\0")) return false;
  if (ref.startsWith("/") || ref.startsWith("\\")) return false;
  if (/^[A-Za-z]:[\\/]/.test(ref)) return false;
  const segments = ref.split(/[\\/]+/);
  if (segments.some((segment) => segment === "..")) return false;
  return true;
}
