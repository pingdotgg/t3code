import * as Schema from "effect/Schema";

import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const SurfaceKind = Schema.Literals(["browser", "computer", "device"]);
export type SurfaceKind = typeof SurfaceKind.Type;

export const SurfaceAccessTier = Schema.Literals(["view", "act", "full"]);
export type SurfaceAccessTier = typeof SurfaceAccessTier.Type;

export const SurfaceGrantScope = Schema.Literals(["thread", "project", "always"]);
export type SurfaceGrantScope = typeof SurfaceGrantScope.Type;

export const SurfaceControlOwner = Schema.Literals(["agent", "you", "another-viewer", "unclaimed"]);
export type SurfaceControlOwner = typeof SurfaceControlOwner.Type;

export const SurfaceGrant = Schema.Struct({
  id: TrimmedNonEmptyString,
  surface: SurfaceKind,
  /** Origin for browser, bundleId/appName for computer, deviceId for device. */
  target: TrimmedNonEmptyString,
  targetLabel: Schema.optionalKey(TrimmedNonEmptyString),
  tier: SurfaceAccessTier,
  scope: SurfaceGrantScope,
  threadId: Schema.optionalKey(ThreadId),
  projectId: Schema.optionalKey(ProjectId),
  createdAt: Schema.String,
});
export type SurfaceGrant = typeof SurfaceGrant.Type;

export const SurfacePolicyDecision = Schema.Struct({
  decision: Schema.Literals(["allow", "ask", "deny"]),
  reason: Schema.String,
  hardDeny: Schema.optionalKey(Schema.Boolean),
  grantId: Schema.optionalKey(Schema.String),
});
export type SurfacePolicyDecision = typeof SurfacePolicyDecision.Type;

export const SurfaceJournalEntry = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: Schema.optionalKey(ThreadId),
  surface: SurfaceKind,
  target: TrimmedNonEmptyString,
  targetLabel: Schema.optionalKey(Schema.String),
  tool: TrimmedNonEmptyString,
  summary: Schema.String,
  tier: SurfaceAccessTier,
  grantId: Schema.optionalKey(Schema.String),
  ok: Schema.Boolean,
  error: Schema.optionalKey(Schema.String),
  timestamp: Schema.String,
});
export type SurfaceJournalEntry = typeof SurfaceJournalEntry.Type;

/**
 * Versioned binary framing over `/api/surface-media/stream`:
 * `u32be recordLength | u8 recordType | u32be generation | u64be timestampUs | payload`
 * `recordLength` covers everything following the 4-byte length field (`13 + payload.byteLength`).
 */
export const SURFACE_MEDIA_ENVELOPE_HEADER_BYTES = 17;
export const SURFACE_MEDIA_ENVELOPE_META_BYTES = 13;

export const SURFACE_MEDIA_RECORD_TYPE = {
  config: 1,
  image: 5,
  status: 6,
  end: 7,
} as const;
export type SurfaceMediaRecordType =
  (typeof SURFACE_MEDIA_RECORD_TYPE)[keyof typeof SURFACE_MEDIA_RECORD_TYPE];

export const SurfaceMediaCodec = Schema.Literals(["jpeg", "png"]);
export type SurfaceMediaCodec = typeof SurfaceMediaCodec.Type;

export const SurfaceMediaConfig = Schema.Struct({
  version: Schema.Literal(1),
  surface: SurfaceKind,
  streamId: TrimmedNonEmptyString,
  codec: SurfaceMediaCodec,
  width: Schema.Int.check(Schema.isGreaterThan(0)),
  height: Schema.Int.check(Schema.isGreaterThan(0)),
  logicalWidth: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  logicalHeight: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  maxFps: Schema.optionalKey(Schema.Number),
  mimeType: Schema.optionalKey(Schema.String),
});
export type SurfaceMediaConfig = typeof SurfaceMediaConfig.Type;

export const SurfaceMediaStatus = Schema.Struct({
  state: Schema.Literals([
    "live",
    "idle",
    "paused",
    "occluded",
    "locked",
    "permission-denied",
    "unavailable",
  ]),
  detail: Schema.optionalKey(Schema.String),
  activeApp: Schema.optionalKey(Schema.String),
  activeWindowTitle: Schema.optionalKey(Schema.String),
});
export type SurfaceMediaStatus = typeof SurfaceMediaStatus.Type;

export const SurfaceGrantInput = Schema.Struct({
  surface: SurfaceKind,
  target: TrimmedNonEmptyString,
  targetLabel: Schema.optionalKey(TrimmedNonEmptyString),
  tier: SurfaceAccessTier,
});
export type SurfaceGrantInput = typeof SurfaceGrantInput.Type;

export const SurfaceRevokeGrantInput = Schema.Struct({
  grantId: TrimmedNonEmptyString,
});
export type SurfaceRevokeGrantInput = typeof SurfaceRevokeGrantInput.Type;

export class SurfaceError extends Schema.TaggedError<SurfaceError>()("SurfaceError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}
