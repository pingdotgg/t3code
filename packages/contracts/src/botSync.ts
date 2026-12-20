import * as Schema from "effect/Schema";

import { AuthMcpClientAccess } from "./auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ScheduledTaskId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  OrchestrationV2Actor,
  OrchestrationV2CreationSource,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2.ts";
import { PeerLinkStatus } from "./peerLink.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import {
  ScheduledTaskSchedule,
  ScheduledTaskSendMode,
  ScheduledTaskThreadMode,
} from "./scheduledTask.ts";

export const BOT_SYNC_ROUTE = "/api/links/bot-sync/v1";
export const BOT_SYNC_STATUS_ROUTE = "/api/bot-sync/v1/status";
export const BOT_SYNC_CANDIDATES_ROUTE = "/api/bot-sync/v1/candidates";
export const BOT_SYNC_PAIR_ROUTE = "/api/bot-sync/v1/pair";
export const BOT_SYNC_UNPAIR_ROUTE = "/api/bot-sync/v1/unpair";
export const BOT_SYNC_FAILOVER_ROUTE = "/api/bot-sync/v1/failover";
export const BOT_SYNC_SYNC_NOW_ROUTE = "/api/bot-sync/v1/sync";

export const BotDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export type BotDigest = typeof BotDigest.Type;

export const BotFailoverRole = Schema.Literals(["primary", "standby"]);
export type BotFailoverRole = typeof BotFailoverRole.Type;

export const BotSyncPeerConnectionState = Schema.Literals(["connected", "unreachable", "unknown"]);
export type BotSyncPeerConnectionState = typeof BotSyncPeerConnectionState.Type;

export const BotHaSummary = Schema.Struct({
  epoch: NonNegativeInt,
  role: BotFailoverRole,
  primaryEnvironmentId: EnvironmentId,
  preferredPrimaryId: EnvironmentId,
  botBusy: Schema.Boolean,
  accepted: Schema.optionalKey(Schema.Boolean),
});
export type BotHaSummary = typeof BotHaSummary.Type;

export const BotDocument = Schema.Struct({
  path: Schema.String,
  hash: BotDigest,
  text: Schema.optionalKey(Schema.String),
  executable: Schema.optionalKey(Schema.Boolean),
});
export type BotDocument = typeof BotDocument.Type;

export const BotChange = Schema.Struct({
  path: Schema.String,
  expected: Schema.NullOr(BotDigest),
  text: Schema.NullOr(Schema.String),
  executable: Schema.optionalKey(Schema.Boolean),
});
export type BotChange = typeof BotChange.Type;

export const BOT_SQLITE_PATH = "workspace/bot.sqlite";

export const BotSqliteSnapshot = Schema.Struct({
  path: Schema.Literal(BOT_SQLITE_PATH),
  hash: BotDigest,
  byteLength: NonNegativeInt,
  /** Gzipped SQLite online backup encoded in base64; omitted in compare digests when unchanged. */
  gzipBase64: Schema.optionalKey(Schema.String),
});
export type BotSqliteSnapshot = typeof BotSqliteSnapshot.Type;

export const BotScheduledTaskSyncEntry = Schema.Struct({
  id: ScheduledTaskId,
  title: TrimmedNonEmptyString,
  prompt: Schema.String,
  desiredEnabled: Schema.Boolean,
  schedule: ScheduledTaskSchedule,
  threadMode: ScheduledTaskThreadMode,
  sendMode: ScheduledTaskSendMode,
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  gateScript: Schema.optionalKey(Schema.String),
  updatedAt: IsoDateTime,
  lastRunAt: Schema.NullOr(IsoDateTime),
  nextRunAt: Schema.NullOr(IsoDateTime),
  runCount: NonNegativeInt,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type BotScheduledTaskSyncEntry = typeof BotScheduledTaskSyncEntry.Type;

export const BotPendingRun = Schema.Struct({
  key: BotDigest,
  messageId: TrimmedNonEmptyString,
  text: Schema.String,
  createdAt: IsoDateTime,
  scheduledTaskId: Schema.optionalKey(ScheduledTaskId),
  createdBy: OrchestrationV2Actor,
  creationSource: OrchestrationV2CreationSource,
  modelSelection: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
});
export type BotPendingRun = typeof BotPendingRun.Type;

export const BotActiveRunNotice = Schema.Struct({
  key: BotDigest,
  startedAt: IsoDateTime,
  text: Schema.String.check(Schema.isMaxLength(2000)),
});
export type BotActiveRunNotice = typeof BotActiveRunNotice.Type;

export const BotProposal = Schema.Struct({
  accept: Schema.Boolean,
  summary: Schema.String.check(Schema.isMaxLength(4096)),
  question: Schema.String.check(Schema.isMaxLength(1024)),
});
export type BotProposal = typeof BotProposal.Type;

export const BotBranch = Schema.Struct({
  key: BotDigest,
  source: Schema.Array(BotDigest),
  target: Schema.Array(BotDigest),
});
export type BotBranch = typeof BotBranch.Type;

export const BotMessage = Schema.Struct({
  handoff: Schema.optionalKey(Schema.Literal(true)),
  key: BotDigest,
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  createdAt: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)),
});
export type BotMessage = typeof BotMessage.Type;

const botAddresses = { from: EnvironmentId, to: EnvironmentId };

export const BotSyncRequest = Schema.Union([
  Schema.Struct({
    ...botAddresses,
    type: Schema.Literal("heartbeat"),
    folderId: BotDigest,
    ha: BotHaSummary,
    sentAt: IsoDateTime,
    pendingRuns: Schema.optionalKey(Schema.Array(BotPendingRun)),
    activeRunNotice: Schema.optionalKey(Schema.NullOr(BotActiveRunNotice)),
  }),
  Schema.Struct({
    ...botAddresses,
    type: Schema.Literal("handover"),
    folderId: BotDigest,
    nextEpoch: NonNegativeInt,
    nextPrimaryEnvironmentId: EnvironmentId,
  }),
  Schema.Struct({
    ...botAddresses,
    type: Schema.Literal("pair-setup"),
    preferredPrimaryId: EnvironmentId,
    autoFailover: Schema.Boolean,
    autoFailback: Schema.Boolean,
    failoverTimeoutSeconds: Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 3600 })),
    heartbeatIntervalSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 })),
    gitAutoPush: Schema.Boolean,
    gitPushIntervalSeconds: Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 86_400 })),
    pairNonce: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    ...botAddresses,
    type: Schema.Literal("pair-back"),
    pairNonce: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  }),
  Schema.Struct({
    ...botAddresses,
    type: Schema.Literal("pair-remove"),
  }),
  Schema.Struct({
    ...botAddresses,
    type: Schema.Literal("review"),
    folderId: BotDigest,
    key: BotDigest,
    round: Schema.Literals([1, 2, 3]),
    proposal: Schema.NullOr(BotProposal),
  }),
  Schema.Struct({
    ...botAddresses,
    type: Schema.Literal("compare"),
    known: Schema.Array(BotDigest),
    files: Schema.Array(BotDocument),
    sqliteHash: Schema.optionalKey(Schema.NullOr(BotDigest)),
    scheduledTasks: Schema.optionalKey(Schema.Array(BotScheduledTaskSyncEntry)),
    pendingRuns: Schema.optionalKey(Schema.Array(BotPendingRun)),
    activeRunNotice: Schema.optionalKey(Schema.NullOr(BotActiveRunNotice)),
    ha: Schema.optionalKey(BotHaSummary),
  }),
  Schema.Struct({
    ...botAddresses,
    type: Schema.Literal("apply"),
    folderId: BotDigest,
    messages: Schema.Array(BotMessage),
    changes: Schema.Array(BotChange),
    sqlite: Schema.optionalKey(Schema.NullOr(BotSqliteSnapshot)),
    sqliteExpectedHash: Schema.optionalKey(Schema.NullOr(BotDigest)),
    scheduledTasks: Schema.optionalKey(Schema.Array(BotScheduledTaskSyncEntry)),
    pendingRuns: Schema.optionalKey(Schema.Array(BotPendingRun)),
    activeRunNotice: Schema.optionalKey(Schema.NullOr(BotActiveRunNotice)),
    ha: Schema.optionalKey(BotHaSummary),
  }),
]);
export type BotSyncRequest = typeof BotSyncRequest.Type;

export const BotSyncResult = Schema.Struct({
  branch: Schema.optionalKey(BotBranch),
  counter: Schema.optionalKey(BotProposal),
  ...botAddresses,
  folderId: BotDigest,
  blocked: Schema.Array(BotDigest),
  known: Schema.Array(BotDigest),
  messages: Schema.Array(BotMessage),
  files: Schema.Array(BotDocument),
  sqlite: Schema.optionalKey(Schema.NullOr(BotSqliteSnapshot)),
  scheduledTasks: Schema.optionalKey(Schema.Array(BotScheduledTaskSyncEntry)),
  pendingRuns: Schema.optionalKey(Schema.Array(BotPendingRun)),
  activeRunNotice: Schema.optionalKey(Schema.NullOr(BotActiveRunNotice)),
  ha: Schema.optionalKey(BotHaSummary),
  bidirectional: Schema.optionalKey(Schema.Boolean),
});
export type BotSyncResult = typeof BotSyncResult.Type;

export const BotSyncStatus = Schema.Struct({
  enabled: Schema.Boolean,
  environmentId: EnvironmentId,
  peerEnvironmentId: Schema.NullOr(EnvironmentId),
  peerLabel: Schema.NullOr(Schema.String),
  role: Schema.NullOr(BotFailoverRole),
  primaryEnvironmentId: Schema.NullOr(EnvironmentId),
  preferredPrimaryId: Schema.NullOr(EnvironmentId),
  epoch: NonNegativeInt,
  autoFailover: Schema.Boolean,
  autoFailback: Schema.Boolean,
  failoverTimeoutSeconds: NonNegativeInt,
  heartbeatIntervalSeconds: NonNegativeInt,
  gitAutoPush: Schema.Boolean,
  peerConnection: BotSyncPeerConnectionState,
  lastHeartbeatAt: Schema.NullOr(IsoDateTime),
  lastSyncAt: Schema.NullOr(IsoDateTime),
  lastSyncError: Schema.NullOr(Schema.String),
  lastGitPushAt: Schema.NullOr(IsoDateTime),
  lastGitPushError: Schema.NullOr(Schema.String),
  gitAheadCount: Schema.NullOr(NonNegativeInt),
  takeoverAt: Schema.NullOr(IsoDateTime),
  fencing: Schema.Boolean,
  diverged: Schema.Boolean,
  pendingRunCount: NonNegativeInt,
  scheduledTaskCount: NonNegativeInt,
  stale: Schema.Boolean,
  serverTime: IsoDateTime,
});
export type BotSyncStatus = typeof BotSyncStatus.Type;

export const BotSyncCandidate = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  access: AuthMcpClientAccess,
  status: PeerLinkStatus,
  eligible: Schema.Boolean,
  ineligibleReason: Schema.NullOr(Schema.String),
});
export type BotSyncCandidate = typeof BotSyncCandidate.Type;

export const BotSyncCandidatesResult = Schema.Struct({
  candidates: Schema.Array(BotSyncCandidate),
});
export type BotSyncCandidatesResult = typeof BotSyncCandidatesResult.Type;

export const BotSyncPairInput = Schema.Struct({
  peerEnvironmentId: EnvironmentId,
  preferredPrimaryId: Schema.optionalKey(EnvironmentId),
  autoFailover: Schema.optionalKey(Schema.Boolean),
  autoFailback: Schema.optionalKey(Schema.Boolean),
  failoverTimeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 5, maximum: 3600 })),
  ),
  heartbeatIntervalSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 300 })),
  ),
  gitAutoPush: Schema.optionalKey(Schema.Boolean),
});
export type BotSyncPairInput = typeof BotSyncPairInput.Type;

export const BotSyncFailoverInput = Schema.Struct({
  action: Schema.Literals(["promote-local", "handover-to-peer"]),
  force: Schema.optionalKey(Schema.Boolean),
});
export type BotSyncFailoverInput = typeof BotSyncFailoverInput.Type;
