import * as Schema from "effect/Schema";
import { IsoDateTime, ProviderThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProjectId, ThreadId } from "./baseSchemas.ts";
import {
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ChatAttachment,
} from "./chatAttachment.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode } from "./providerPolicy.ts";
import { SignInUrl } from "./providerSetup.ts";

export const ProviderSendTurnInput = Schema.Struct({
  threadId: ThreadId,
  /** Internal recovery: permits empty turns only for adapters supporting promptless continuation. */
  continuation: Schema.optional(Schema.Boolean),
  input: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS)),
  ),
  attachments: Schema.optional(
    Schema.Array(ChatAttachment).check(
      Schema.makeFilter((attachments) => getProviderAttachmentLimitError(attachments) ?? true),
    ),
  ),
  modelSelection: Schema.optional(ModelSelection),
  interactionMode: Schema.optional(ProviderInteractionMode),
});
export type ProviderSendTurnInput = typeof ProviderSendTurnInput.Type;

export const ProviderUploadFeedbackInput = Schema.Struct({
  threadId: ThreadId,
  reason: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderUploadFeedbackInput = typeof ProviderUploadFeedbackInput.Type;

export const ProviderUploadFeedbackResult = Schema.Struct({
  feedbackId: TrimmedNonEmptyString,
});
export type ProviderUploadFeedbackResult = typeof ProviderUploadFeedbackResult.Type;

const McpServerName = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

/** One of an agent's MCP servers, in the thread whose session asked for a sign-in. */
export const ProviderMcpSignInStartInput = Schema.Struct({
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  server: McpServerName,
});
export type ProviderMcpSignInStartInput = typeof ProviderMcpSignInStartInput.Type;

export const ProviderMcpSignInStartResult = Schema.Struct({
  /** The page to approve the sign-in on; null when the server needs none any more. */
  authorizationUrl: Schema.NullOr(SignInUrl),
  /** The environment's time when it found the server already signed in. */
  signedInAt: Schema.NullOr(IsoDateTime),
});
export type ProviderMcpSignInStartResult = typeof ProviderMcpSignInStartResult.Type;

export const ProviderMcpSignInCompleteInput = Schema.Struct({
  ...ProviderMcpSignInStartInput.fields,
  /** The address the browser was sent to after approving, usually a localhost page. */
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type ProviderMcpSignInCompleteInput = typeof ProviderMcpSignInCompleteInput.Type;

export const ProviderMcpSignInCompleteResult = Schema.Struct({
  /** The environment's time, so a later notice that needs a sign-in again offers one. */
  signedInAt: IsoDateTime,
});
export type ProviderMcpSignInCompleteResult = typeof ProviderMcpSignInCompleteResult.Type;

/** Safe to show: never carries the callback URL, codes or tokens. */
export class ProviderMcpSignInError extends Schema.TaggedError<ProviderMcpSignInError>()(
  "ProviderMcpSignInError",
  {
    server: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

// ── MCP gateway: sign-ins T3 holds for the environment's servers ──

/**
 * Why the gateway can't serve a server. `turned-off`: switched off in settings, which still
 * lists it so a sign-in it holds can be signed out; `labs-off`: a policy turns the MCP gateway off, or an older server's Labs switch does;
 * `runs-locally`: a command server, which agents start themselves; `insecure-address`: plain
 * HTTP to another machine, where T3 won't send a credential.
 */
export const McpGatewayUnavailableReason = Schema.Literals([
  "turned-off",
  "labs-off",
  "runs-locally",
  "insecure-address",
]);
export type McpGatewayUnavailableReason = typeof McpGatewayUnavailableReason.Type;

/** One configured server as the gateway sees it. Never carries a secret, token or header. */
export const McpGatewayServer = Schema.Struct({
  name: McpServerName,
  /** Its URL or command line, never a secret. */
  summary: Schema.String,
  /** Absent when agents reach it through the gateway once T3 signs it in. */
  unavailable: Schema.optionalKey(McpGatewayUnavailableReason),
  /** Its icon as a small data URL: the one it advertises, else its site's favicon. */
  icon: Schema.optionalKey(Schema.String),
  /**
   * T3's own sign-in: `no-sign-in` when the server answers but offers no OAuth sign-in (or runs as
   * a command), `unreachable` when nothing answered to tell.
   */
  signIn: Schema.Literals(["signed-in", "signed-out", "no-sign-in", "unreachable"]),
  /** Older clients still show the generic sign-in check failure. */
  unreachableReason: Schema.optionalKey(Schema.Literal("untrusted-certificate")),
});
export type McpGatewayServer = typeof McpGatewayServer.Type;

/** With `projectId`, that project's own servers rather than the environment's. */
export const McpGatewayServersInput = Schema.Struct({ projectId: Schema.optionalKey(ProjectId) });
export type McpGatewayServersInput = typeof McpGatewayServersInput.Type;

export const McpGatewayServers = Schema.Struct({
  /** Whether the MCP gateway runs here: no policy, or older server's Labs switch, turns it off. */
  enabled: Schema.Boolean,
  servers: Schema.Array(McpGatewayServer),
  /**
   * The project whose own servers these are. An older server ignores the request's `projectId`
   * and lists the environment's, so a client shows a project's rows only when this names it.
   */
  projectId: Schema.optionalKey(ProjectId),
});
export type McpGatewayServers = typeof McpGatewayServers.Type;

/** Each configured server's icon by name, for its tools in a transcript. */
export const McpServerIcons = Schema.Struct({
  icons: Schema.Record(McpServerName, Schema.String),
});
export type McpServerIcons = typeof McpServerIcons.Type;

/** One of the environment's servers, or with `projectId` one of that project's own. */
export const McpGatewayServerInput = Schema.Struct({
  server: McpServerName,
  projectId: Schema.optionalKey(ProjectId),
});
export type McpGatewayServerInput = typeof McpGatewayServerInput.Type;

export const McpGatewaySignOutInput = Schema.Struct({
  ...McpGatewayServerInput.fields,
  /** When removing a config, keep grants shared with other configs. Null means the environment. */
  removingFrom: Schema.optionalKey(Schema.NullOr(ProjectId)),
});
export type McpGatewaySignOutInput = typeof McpGatewaySignOutInput.Type;

export const McpGatewaySignInStartResult = Schema.Struct({ authorizationUrl: SignInUrl });
export type McpGatewaySignInStartResult = typeof McpGatewaySignInStartResult.Type;

export const McpGatewaySignInCompleteInput = Schema.Struct({
  ...McpGatewayServerInput.fields,
  /** The address the browser was sent to after approving, usually a localhost page. */
  callbackUrl: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type McpGatewaySignInCompleteInput = typeof McpGatewaySignInCompleteInput.Type;

export class ProviderUploadFeedbackError extends Schema.TaggedError<ProviderUploadFeedbackError>()(
  "ProviderUploadFeedbackError",
  {
    threadId: ThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to upload feedback for thread ${this.threadId}.`;
  }
}

/** SDP payloads are a few KiB; the bound keeps a hostile client from pinning memory. */
const VOICE_SDP_MAX_CHARS = 64 * 1024;

export const ProviderVoiceSessionInput = Schema.Struct({
  threadId: ThreadId,
  /** WebRTC offer from a peer connection with one mic track and an `oai-events` data channel. */
  // Not trimmed: SDP lines are CRLF-terminated, including the last one.
  offerSdp: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(VOICE_SDP_MAX_CHARS)),
});
export type ProviderVoiceSessionInput = typeof ProviderVoiceSessionInput.Type;

export const ProviderVoiceTranscriptRole = Schema.Literals(["user", "assistant"]);
export type ProviderVoiceTranscriptRole = typeof ProviderVoiceTranscriptRole.Type;

/**
 * Events for one voice conversation. Audio flows peer-to-peer between the
 * client and the provider's realtime backend; only signaling and captions
 * cross this stream. Unsubscribing stops the conversation.
 */
export const ProviderVoiceSessionEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("answer"), sdp: Schema.String }),
  Schema.Struct({ type: Schema.Literal("started") }),
  Schema.Struct({
    type: Schema.Literal("transcript.delta"),
    role: ProviderVoiceTranscriptRole,
    delta: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("transcript.done"),
    role: ProviderVoiceTranscriptRole,
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("closed"),
    reason: Schema.optional(Schema.String),
  }),
]);
export type ProviderVoiceSessionEvent = typeof ProviderVoiceSessionEvent.Type;

export class ProviderVoiceSessionError extends Schema.TaggedError<ProviderVoiceSessionError>()(
  "ProviderVoiceSessionError",
  {
    threadId: ThreadId,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail;
  }
}
