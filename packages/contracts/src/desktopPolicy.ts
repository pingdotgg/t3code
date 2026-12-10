import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";
import { DesktopLevel } from "./desktopApprovalRequest.ts";

export const MAX_DESKTOP_POLICY_LIST_ENTRIES = 100;

export const DesktopRuntimeState = Schema.Literals([
  "stopped",
  "installing",
  "starting",
  "running",
  "crashed",
]);
export type DesktopRuntimeState = typeof DesktopRuntimeState.Type;

export const DesktopRuntimeStatus = Schema.Struct({
  state: DesktopRuntimeState,
  pid: Schema.optionalKey(Schema.Number),
  lastError: Schema.optionalKey(Schema.String),
});
export type DesktopRuntimeStatus = typeof DesktopRuntimeStatus.Type;

export const DesktopConsentScope = Schema.Literals(["screenshots"]);
export type DesktopConsentScope = typeof DesktopConsentScope.Type;

export const DesktopPolicyGetInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
});
export type DesktopPolicyGetInput = typeof DesktopPolicyGetInput.Type;

export const DesktopPolicyGetResult = Schema.Struct({
  level: DesktopLevel,
  allowlist: Schema.Array(Schema.String),
  sensitiveApps: Schema.Array(Schema.String),
  // Older servers predate the list; an empty one keeps Desktop Control settings loading.
  sensitiveOrigins: Schema.Array(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  screenshotConsent: Schema.Boolean,
  runtime: DesktopRuntimeStatus,
});
export type DesktopPolicyGetResult = typeof DesktopPolicyGetResult.Type;

export const DesktopPolicySetLevelInput = Schema.Struct({
  threadId: ThreadId,
  level: DesktopLevel,
});
export type DesktopPolicySetLevelInput = typeof DesktopPolicySetLevelInput.Type;

export const DesktopPolicySetListsInput = Schema.Struct({
  allowlist: Schema.optionalKey(Schema.Array(Schema.String)),
  sensitiveApps: Schema.optionalKey(Schema.Array(Schema.String)),
  sensitiveOrigins: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type DesktopPolicySetListsInput = typeof DesktopPolicySetListsInput.Type;

export const DesktopConsentSetInput = Schema.Struct({
  threadId: ThreadId,
  scope: DesktopConsentScope,
  granted: Schema.Boolean,
});
export type DesktopConsentSetInput = typeof DesktopConsentSetInput.Type;

export const DesktopStopAllInput = Schema.Struct({});
export type DesktopStopAllInput = typeof DesktopStopAllInput.Type;

export const DesktopStopAllResult = Schema.Struct({
  stoppedThreads: Schema.Number,
  residualPids: Schema.optionalKey(Schema.Array(Schema.Number)),
});
export type DesktopStopAllResult = typeof DesktopStopAllResult.Type;

const DESKTOP_POLICY_FAILURE_MESSAGES = {
  store_failed: "Could not read or update desktop policy.",
  too_many_entries: `Desktop app lists support at most ${MAX_DESKTOP_POLICY_LIST_ENTRIES} entries.`,
  invalid_input: "Invalid desktop policy input.",
} as const;

export const DesktopPolicyFailureReason = Schema.Literals(
  Object.keys(DESKTOP_POLICY_FAILURE_MESSAGES) as Array<
    keyof typeof DESKTOP_POLICY_FAILURE_MESSAGES
  >,
);
export type DesktopPolicyFailureReason = typeof DesktopPolicyFailureReason.Type;

export class DesktopPolicyError extends Schema.TaggedError<DesktopPolicyError>()(
  "DesktopPolicyError",
  {
    reason: DesktopPolicyFailureReason,
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    return DESKTOP_POLICY_FAILURE_MESSAGES[this.reason];
  }
}

export const DesktopToolErrorCode = Schema.Literals([
  "capability_denied",
  "parent_not_active",
  "invalid_request",
  "resolution_failed",
  "policy_denied",
  "target_changed",
  "stopped",
  "runtime_failed",
  "checkpoint_failed",
]);
export type DesktopToolErrorCode = typeof DesktopToolErrorCode.Type;

export class DesktopToolError extends Schema.TaggedError<DesktopToolError>()("DesktopToolError", {
  code: DesktopToolErrorCode,
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}
