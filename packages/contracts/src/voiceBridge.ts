import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import {
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { OrchestrationV2RunStatus, OrchestrationV2ShellThreadStatus } from "./orchestrationV2.ts";

export const VoiceLiveSessionId = TrimmedNonEmptyString.pipe(Schema.brand("VoiceLiveSessionId"));
export type VoiceLiveSessionId = typeof VoiceLiveSessionId.Type;

export const VoiceFrontendKind = Schema.Literals(["gpt-live", "codex-realtime", "local-cascade"]);
export type VoiceFrontendKind = typeof VoiceFrontendKind.Type;

const VOICE_BRIDGE_TOOL_NAMES = [
  "voice_status",
  "voice_send_to_thread",
  "voice_start_thread",
  "voice_interrupt",
  "voice_respond_approval",
  "voice_switch_project",
  "voice_summarise",
] as const;

export const VoiceBridgeToolName = Schema.Literals(VOICE_BRIDGE_TOOL_NAMES);
export type VoiceBridgeToolName = typeof VoiceBridgeToolName.Type;

export const VoiceBridgeConfirmationAction = Schema.Literals([
  "interrupt_thread",
  "approve_request",
  "deny_request",
]);
export type VoiceBridgeConfirmationAction = typeof VoiceBridgeConfirmationAction.Type;

export const VoiceBridgePendingApproval = Schema.Struct({
  requestId: RuntimeRequestId,
  kind: Schema.String,
  blocking: Schema.Boolean,
  userOnly: Schema.Boolean,
  summary: Schema.String,
});
export type VoiceBridgePendingApproval = typeof VoiceBridgePendingApproval.Type;

export const VoiceBridgeProjectSnapshot = Schema.Struct({
  projectId: ProjectId,
  title: Schema.String,
  workspaceBasename: Schema.String,
  active: Schema.Boolean,
});
export type VoiceBridgeProjectSnapshot = typeof VoiceBridgeProjectSnapshot.Type;

export const VoiceBridgeThreadSnapshot = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  projectTitle: Schema.String,
  title: Schema.String,
  branch: Schema.NullOr(Schema.String),
  status: OrchestrationV2ShellThreadStatus,
  activeRunStatus: Schema.NullOr(OrchestrationV2RunStatus),
  lastError: Schema.NullOr(Schema.String),
  pendingApproval: Schema.NullOr(VoiceBridgePendingApproval),
  latestReplySnippet: Schema.NullOr(Schema.String),
});
export type VoiceBridgeThreadSnapshot = typeof VoiceBridgeThreadSnapshot.Type;

export const VoiceBridgePendingConfirmation = Schema.Struct({
  confirmationId: TrimmedNonEmptyString,
  action: VoiceBridgeConfirmationAction,
  targetSummary: Schema.String,
  expiresAt: IsoDateTime,
});
export type VoiceBridgePendingConfirmation = typeof VoiceBridgePendingConfirmation.Type;

export const VoiceBridgeSnapshot = Schema.Struct({
  revision: NonNegativeInt,
  capturedAt: IsoDateTime,
  activeProjectId: Schema.NullOr(ProjectId),
  projects: Schema.Array(VoiceBridgeProjectSnapshot),
  threads: Schema.Array(VoiceBridgeThreadSnapshot),
  pendingConfirmations: Schema.Array(VoiceBridgePendingConfirmation),
});
export type VoiceBridgeSnapshot = typeof VoiceBridgeSnapshot.Type;

export const VoiceSpokenUpdate = Schema.Struct({
  kind: Schema.Literals(["handback", "approval", "error"]),
  revision: NonNegativeInt,
  threadId: Schema.optionalKey(ThreadId),
  requestId: Schema.optionalKey(RuntimeRequestId),
  spoken: Schema.String,
  silentContext: Schema.optionalKey(Schema.String),
});
export type VoiceSpokenUpdate = typeof VoiceSpokenUpdate.Type;

export const VoiceBridgeSessionEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("spoken_update"),
    update: VoiceSpokenUpdate,
    snapshot: VoiceBridgeSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("context_update"),
    silentContext: Schema.String,
    snapshot: VoiceBridgeSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("session_closed"),
    reason: Schema.String,
  }),
]);
export type VoiceBridgeSessionEvent = typeof VoiceBridgeSessionEvent.Type;

export const VoiceLiveStartSessionInput = Schema.Struct({
  // SDP requires a line terminator even on its final media attribute.
  offerSdp: NonBlankString.check(Schema.isMaxLength(200_000)),
  activeProjectId: Schema.optionalKey(Schema.NullOr(ProjectId)),
  voice: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  liveModel: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
  backendModel: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(128))),
});
export type VoiceLiveStartSessionInput = typeof VoiceLiveStartSessionInput.Type;

export const VoiceLiveStartSessionResult = Schema.Struct({
  sessionId: VoiceLiveSessionId,
  frontendKind: VoiceFrontendKind,
  answerSdp: NonBlankString,
  snapshot: VoiceBridgeSnapshot,
});
export type VoiceLiveStartSessionResult = typeof VoiceLiveStartSessionResult.Type;

export const VoiceLiveExecuteToolInput = Schema.Struct({
  sessionId: VoiceLiveSessionId,
  callId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  argumentsJson: Schema.String.check(Schema.isMaxLength(64_000)),
});
export type VoiceLiveExecuteToolInput = typeof VoiceLiveExecuteToolInput.Type;

export const VoiceLiveExecuteToolResult = Schema.Struct({
  callId: TrimmedNonEmptyString,
  outputJson: Schema.String,
  snapshot: VoiceBridgeSnapshot,
});
export type VoiceLiveExecuteToolResult = typeof VoiceLiveExecuteToolResult.Type;

export const VoiceLiveSubscribeEventsInput = Schema.Struct({
  sessionId: VoiceLiveSessionId,
});
export type VoiceLiveSubscribeEventsInput = typeof VoiceLiveSubscribeEventsInput.Type;

export const VoiceLiveCloseSessionInput = Schema.Struct({
  sessionId: VoiceLiveSessionId,
  reason: Schema.optionalKey(TrimmedString.check(Schema.isMaxLength(128))),
});
export type VoiceLiveCloseSessionInput = typeof VoiceLiveCloseSessionInput.Type;

export const VoiceLiveCloseSessionResult = Schema.Struct({
  closed: Schema.Boolean,
});
export type VoiceLiveCloseSessionResult = typeof VoiceLiveCloseSessionResult.Type;

// Keep underlying upstream/credential defects out of RPC responses.
const VoiceBridgeErrorCause = Schema.optionalKey(Schema.Never).pipe(
  Schema.decodeTo(
    Schema.optionalKey(Schema.Unknown),
    SchemaTransformation.transformOptional<unknown, never>({
      decode: Option.none,
      encode: Option.none,
    }),
  ),
);

export const VoiceBridgeErrorReason = Schema.Literals([
  "disabled",
  "missing-key",
  "unreadable-key",
  "rejected-key",
  "session-not-found",
  "invalid-request",
  "upstream-unavailable",
  "internal",
]);
export type VoiceBridgeErrorReason = typeof VoiceBridgeErrorReason.Type;

export class VoiceBridgeError extends Schema.TaggedError<VoiceBridgeError>()("VoiceBridgeError", {
  reason: VoiceBridgeErrorReason,
  cause: VoiceBridgeErrorCause,
}) {
  override get message(): string {
    switch (this.reason) {
      case "disabled":
        return "Voice agent is off on this environment. Turn it on in Settings → Labs.";
      case "missing-key":
        return "Add your OpenAI API key in Settings → Voice before starting a voice session.";
      case "unreadable-key":
        return "Couldn’t read the OpenAI API key. Unlock the vault or update the key in Settings → Voice.";
      case "rejected-key":
        return "OpenAI rejected the configured API key. Check its permissions and billing in Settings → Voice.";
      case "session-not-found":
        return "This voice session is no longer active. Start a new session.";
      case "invalid-request":
        return "The voice session request was invalid.";
      case "upstream-unavailable":
        return "Couldn’t reach OpenAI Live right now. Try again shortly.";
      case "internal":
        return "The voice session hit an unexpected server error.";
    }
  }
}
