import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { BotId, BotKind } from "./bots.ts";
import type { RuntimeMode } from "./providerPolicy.ts";

/**
 * Bot hosting, review and lifecycle contracts shared by The Hub server, TruSphere and the
 * Bots UI. Types only: the RPCs and TruSphere endpoints that carry them land with WS-05/06/07.
 */
const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/**
 * How much a bot does without asking: the one setting owners and reviewers see. Its
 * runtime mode is derived, never stored beside it. `autonomous` is the default.
 */
export const BotApprovalPolicy = Schema.Literals(["autonomous", "auto-review", "supervised"]);
export type BotApprovalPolicy = typeof BotApprovalPolicy.Type;

export const BOT_APPROVAL_POLICY_RUNTIME_MODE: Record<BotApprovalPolicy, RuntimeMode> = {
  autonomous: "full-access",
  "auto-review": "auto",
  supervised: "approval-required",
};

/** A runtime mode's policy. Modes between policies map to the stricter one, never the looser. */
export const botApprovalPolicyOfRuntimeMode = (mode: RuntimeMode): BotApprovalPolicy =>
  mode === "full-access" ? "autonomous" : mode === "auto" ? "auto-review" : "supervised";

/** Which bot, wherever it runs. As a route segment: `local:<envId>:<botId>` or `trusphere:<id>`. */
export const BotRef = Schema.Union([
  Schema.TaggedStruct("local", { environmentId: EnvironmentId, botId: BotId }),
  Schema.TaggedStruct("trusphere", { trusphereBotId: TrimmedNonEmptyString }),
]);
export type BotRef = typeof BotRef.Type;

export const botRefKey = (ref: BotRef): string =>
  ref._tag === "local"
    ? `local:${ref.environmentId}:${ref.botId}`
    : `trusphere:${ref.trusphereBotId}`;

/** Where a bot runs: a named server running The Hub, or TruSphere's always-on host. */
export const BotHost = Schema.Struct({
  kind: Schema.Literals(["local", "trusphere"]),
  /** The host's relay pubkey, as `TeamRelayBot.host` reports it. */
  pubkey: Pubkey,
  /** Named, such as "Work Mac (Local)" or "TruSphere Always-On"; never "This device". */
  label: TrimmedNonEmptyString,
  environmentId: Schema.optionalKey(EnvironmentId),
});
export type BotHost = typeof BotHost.Type;

export const BotStatusPill = Schema.Literals([
  "draft",
  "pending_preview",
  "staging_inactive",
  "online_live",
  "paused",
  "degraded",
  "archived",
]);
export type BotStatusPill = typeof BotStatusPill.Type;

/** What the viewer may do with a bot in the directory; the server decides, the UI routes on it. */
export const BotDirectoryCapabilities = Schema.Struct({
  canMessage: Schema.Boolean,
  canManage: Schema.Boolean,
  canWatchComputer: Schema.Boolean,
  canApprove: Schema.Boolean,
});
export type BotDirectoryCapabilities = typeof BotDirectoryCapabilities.Type;

/** A bot as anyone in the org sees it: no owner, host or approver details. */
export const TeamRelayBotPublic = Schema.Struct({
  pubkey: Pubkey,
  id: Schema.String,
  name: Schema.String,
  kind: BotKind,
  about: Schema.optionalKey(Schema.String),
  status: BotStatusPill,
  /** Set only when the bot's identity is verified, for the AI badge. */
  verifiedAi: Schema.Boolean,
  capabilities: BotDirectoryCapabilities,
});
export type TeamRelayBotPublic = typeof TeamRelayBotPublic.Type;

/** A bot as its owners and org admins see it. */
export const TeamRelayBotManaged = Schema.Struct({
  ...TeamRelayBotPublic.fields,
  ownerId: Schema.String,
  techOwnerId: Schema.optionalKey(Schema.String),
  host: BotHost,
  approvalPolicy: BotApprovalPolicy,
  registeredAt: Schema.String,
  approvedAt: Schema.NullOr(Schema.String),
  approvedBy: Schema.NullOr(Schema.String),
  disabledAt: Schema.NullOr(Schema.String),
  disabledBy: Schema.NullOr(Schema.String),
});
export type TeamRelayBotManaged = typeof TeamRelayBotManaged.Type;

/** A row this client can't read, such as a redacted one, is dropped instead of failing the list. */
export const TeamRelayBotDirectory = Schema.Struct({
  public: ForwardCompatibleArray(TeamRelayBotPublic),
  managed: ForwardCompatibleArray(TeamRelayBotManaged),
});
export type TeamRelayBotDirectory = typeof TeamRelayBotDirectory.Type;

export const BotReviewDecision = Schema.Literals([
  "pending",
  "approved",
  "changes_requested",
  "declined",
  "withdrawn",
]);
export type BotReviewDecision = typeof BotReviewDecision.Type;

/**
 * One revision of a Team bot sent for review. Edits that widen its authority (write tools, a
 * looser policy, Personal to Team, new connectors) open a new revision.
 */
export const BotReviewSubmission = Schema.Struct({
  submissionId: TrimmedNonEmptyString,
  botId: BotId,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  ownerId: TrimmedNonEmptyString,
  policySnapshot: Schema.Struct({
    instructionsSha256: Schema.String,
    rulesRev: Schema.Int,
  }),
  toolsSnapshot: Schema.Array(Schema.String),
  hosting: BotHost,
  approvalPolicy: BotApprovalPolicy,
  reviewerId: Schema.optionalKey(Schema.String),
  decision: BotReviewDecision,
  /** Required for `changes_requested` and `declined`. */
  reason: Schema.optionalKey(TrimmedNonEmptyString),
  /** The only admin reviewed their own bot; audited as `solo_admin_override`. */
  soloAdminOverride: Schema.optionalKey(Schema.Boolean),
  submittedAt: IsoDateTime,
  decidedAt: Schema.optionalKey(IsoDateTime),
});
export type BotReviewSubmission = typeof BotReviewSubmission.Type;

/**
 * Move keeps the bot's identity (`botId`, memberships, DMs, mentions) on a new host; Copy makes
 * a new bot that starts paused and disconnected. Pulling back to local is a Move.
 */
export const BotTransferMode = Schema.Literals(["move", "copy"]);
export type BotTransferMode = typeof BotTransferMode.Type;

export const BotTransferState = Schema.Literals([
  "scanning",
  "staged_inactive",
  "handoff",
  "completed",
  "rolled_back",
  "failed",
]);
export type BotTransferState = typeof BotTransferState.Type;

export const BotTransferJob = Schema.Struct({
  jobId: TrimmedNonEmptyString,
  botId: BotId,
  mode: BotTransferMode,
  sourceHost: BotHost,
  destHost: BotHost,
  bundleVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** Paths the scan flagged as secrets or private memory; they stay behind unless cleared. */
  sensitiveFindings: Schema.Array(Schema.Struct({ path: Schema.String, kind: Schema.String })),
  state: BotTransferState,
  detail: Schema.optionalKey(Schema.String),
  startedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotTransferJob = typeof BotTransferJob.Type;

/** Relay admin call: the bot's pubkey now runs on `newHost`. Signed by the current host. */
export const TransferBotHostInput = Schema.Struct({
  botPubkey: Pubkey,
  newHost: Pubkey,
  /** The transfer job this completes, for the relay's audit entry. */
  jobId: TrimmedNonEmptyString,
});
export type TransferBotHostInput = typeof TransferBotHostInput.Type;

/** Relay admin call: replace a bot's key and keep its logical id, memberships and DMs. */
export const RotateBotKeyInput = Schema.Struct({
  botPubkey: Pubkey,
  newPubkey: Pubkey,
  /** Proof the new key's holder agreed: a signature over the old pubkey. */
  newKeyProof: Schema.String.check(Schema.isPattern(/^[0-9a-f]{128}$/)),
});
export type RotateBotKeyInput = typeof RotateBotKeyInput.Type;

/**
 * Stop a bot, mildest first: `stopTurn` (the asker's own turn), `pause`/`resume` (keeps relay
 * approval), the kill switch (`BotKillSwitchInput`; `BotSetEnabledInput` reverses it) and
 * `archive`/`restore`. Permanent delete is from the archive only and keeps messages and audit.
 */
export const BotLifecycleAction = Schema.Union([
  Schema.TaggedStruct("stopTurn", { botId: BotId, threadId: ThreadId }),
  Schema.TaggedStruct("pause", {
    botId: BotId,
    reason: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  }),
  Schema.TaggedStruct("resume", { botId: BotId }),
  Schema.TaggedStruct("archive", { botId: BotId }),
  Schema.TaggedStruct("restore", { botId: BotId }),
  /** From the archive only; `confirmName` must match the bot's name. */
  Schema.TaggedStruct("deletePermanently", { botId: BotId, confirmName: TrimmedNonEmptyString }),
]);
export type BotLifecycleAction = typeof BotLifecycleAction.Type;

export const BotLifecycleState = Schema.Literals(["active", "paused", "killed", "archived"]);
export type BotLifecycleState = typeof BotLifecycleState.Type;

/** What `restore` still needs before the bot runs again. */
export const BotRestorePrerequisite = Schema.Literals([
  "admin_restriction",
  "team_reapproval",
  "credentials_reconnect",
]);
export type BotRestorePrerequisite = typeof BotRestorePrerequisite.Type;

export const BotLifecycleResult = Schema.Struct({
  botId: BotId,
  state: BotLifecycleState,
  restorePrerequisites: Schema.optionalKey(Schema.Array(BotRestorePrerequisite)),
  auditId: Schema.optionalKey(Schema.Int),
});
export type BotLifecycleResult = typeof BotLifecycleResult.Type;

export const BotSecretRequestState = Schema.Literals([
  "pending",
  "fulfilled",
  "cancelled",
  "expired",
  "revoked",
]);
export type BotSecretRequestState = typeof BotSecretRequestState.Type;

/**
 * A server-issued ask for one bot credential, shown only in the app's own `SecretCard`,
 * never in chat. The value posts straight to the credential broker and is never echoed.
 */
export const BotSecretRequest = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  /** Only this person may answer; anyone else opening it is refused. */
  actorPersonId: TrimmedNonEmptyString,
  botRef: BotRef,
  environmentId: EnvironmentId,
  /** The credential's name, such as `GRAFANA_API_KEY`. */
  keyName: TrimmedNonEmptyString,
  serviceTitle: TrimmedNonEmptyString,
  /** The host the value may be sent to. */
  approvedHost: TrimmedNonEmptyString,
  /** Every bot and host that gains access, shown before saving. */
  accessRecipients: Schema.Array(Schema.Struct({ label: Schema.String, ref: BotRef })),
  expiresAt: IsoDateTime,
  singleUse: Schema.Boolean,
  state: BotSecretRequestState,
  /** The bot chat that asked, where the card shows. Absent from older servers. */
  threadId: Schema.optionalKey(ThreadId),
});
export type BotSecretRequest = typeof BotSecretRequest.Type;

/** Why an answer was refused; `already_fulfilled` is a second answer to a single-use request. */
export const BotSecretRequestFailure = Schema.Literals([
  "not_found",
  "not_yours",
  "already_fulfilled",
  "cancelled",
  "expired",
  "revoked",
]);
export type BotSecretRequestFailure = typeof BotSecretRequestFailure.Type;

export class BotSecretRequestError extends Schema.TaggedError<BotSecretRequestError>()(
  "BotSecretRequestError",
  { reason: BotSecretRequestFailure, requestId: Schema.String },
) {
  override get message(): string {
    return {
      not_found: "There is no such secret request.",
      not_yours: "This secret request is for someone else.",
      already_fulfilled: "This secret request was already answered.",
      cancelled: "This secret request was cancelled.",
      expired: "This secret request expired. Ask the bot to request it again.",
      revoked: "This secret request was revoked: its bot is off or gone.",
    }[this.reason];
  }
}

/** Requests the viewer may answer, newest first; pending ones only unless asked otherwise. */
export const BotSecretRequestListInput = Schema.Struct({
  botId: Schema.optionalKey(BotId),
});
export type BotSecretRequestListInput = typeof BotSecretRequestListInput.Type;

export const BotSecretRequestListResult = Schema.Struct({
  requests: ForwardCompatibleArray(BotSecretRequest),
});
export type BotSecretRequestListResult = typeof BotSecretRequestListResult.Type;

/** Sent only from the app's own `SecretCard`. The value is stored, never echoed or logged. */
export const BotSecretRequestAnswerInput = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  value: TrimmedNonEmptyString.check(Schema.isMaxLength(16_384)),
});
export type BotSecretRequestAnswerInput = typeof BotSecretRequestAnswerInput.Type;

export const BotSecretRequestCancelInput = Schema.Struct({ requestId: TrimmedNonEmptyString });
export type BotSecretRequestCancelInput = typeof BotSecretRequestCancelInput.Type;

export const BotSecretRequestResult = Schema.Struct({ request: BotSecretRequest });
export type BotSecretRequestResult = typeof BotSecretRequestResult.Type;
