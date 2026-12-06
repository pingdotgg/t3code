import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const BotId = TrimmedNonEmptyString.pipe(Schema.brand("BotId"));
export type BotId = typeof BotId.Type;
export const BotSectionId = TrimmedNonEmptyString.pipe(Schema.brand("BotSectionId"));
export type BotSectionId = typeof BotSectionId.Type;
export const BotSessionId = TrimmedNonEmptyString.pipe(Schema.brand("BotSessionId"));
export type BotSessionId = typeof BotSessionId.Type;
export const BotMemoryFactId = TrimmedNonEmptyString.pipe(Schema.brand("BotMemoryFactId"));
export type BotMemoryFactId = typeof BotMemoryFactId.Type;
export const BotMcpConnectionId = TrimmedNonEmptyString.pipe(Schema.brand("BotMcpConnectionId"));
export type BotMcpConnectionId = typeof BotMcpConnectionId.Type;
export const BotSignInCardId = TrimmedNonEmptyString.pipe(Schema.brand("BotSignInCardId"));
export type BotSignInCardId = typeof BotSignInCardId.Type;
export const BotDecisionId = TrimmedNonEmptyString.pipe(Schema.brand("BotDecisionId"));
export type BotDecisionId = typeof BotDecisionId.Type;
export const BotTriggerId = TrimmedNonEmptyString.pipe(Schema.brand("BotTriggerId"));
export type BotTriggerId = typeof BotTriggerId.Type;
export const BotLoopRunId = TrimmedNonEmptyString.pipe(Schema.brand("BotLoopRunId"));
export type BotLoopRunId = typeof BotLoopRunId.Type;
export const BotUsageEventId = TrimmedNonEmptyString.pipe(Schema.brand("BotUsageEventId"));
export type BotUsageEventId = typeof BotUsageEventId.Type;

export const BotAvatarShape = Schema.Literals([
  "circle",
  "square",
  "squircle",
  "hexagon",
  "diamond",
  "bell",
]);
export type BotAvatarShape = typeof BotAvatarShape.Type;

export const BotAvatarColor = Schema.Literals([
  "gray",
  "red",
  "orange",
  "amber",
  "yellow",
  "lime",
  "green",
  "emerald",
  "teal",
  "cyan",
  "sky",
  "blue",
  "indigo",
  "violet",
  "purple",
  "fuchsia",
  "pink",
  "rose",
  "white",
  "black",
]);
export type BotAvatarColor = typeof BotAvatarColor.Type;

export const BotAvatar = Schema.Struct({
  shape: BotAvatarShape,
  coverColor: BotAvatarColor,
  faceColor: BotAvatarColor,
});
export type BotAvatar = typeof BotAvatar.Type;

export const BotAppAccessLevel = Schema.Literals(["off", "read", "work"]);
export type BotAppAccessLevel = typeof BotAppAccessLevel.Type;

export const BotAppAccess = Schema.Struct({
  level: BotAppAccessLevel,
  browser: Schema.Boolean,
  device: Schema.Boolean,
});
export type BotAppAccess = typeof BotAppAccess.Type;

export const DEFAULT_BOT_APP_ACCESS: BotAppAccess = {
  level: "work",
  browser: false,
  device: false,
};

const ISOLATED_BOT_APP_ACCESS: BotAppAccess = {
  level: "off",
  browser: false,
  device: false,
};

export const normalizeBotAppAccess = (access: BotAppAccess | null | undefined): BotAppAccess => {
  if (access == null) return DEFAULT_BOT_APP_ACCESS;
  if (access.level === "off") return ISOLATED_BOT_APP_ACCESS;
  return {
    level: access.level,
    browser: access.browser,
    device: access.device,
  };
};

export const BotProfile = Schema.Struct({
  id: BotId,
  name: TrimmedNonEmptyString,
  description: Schema.String,
  instructions: Schema.String,
  avatar: BotAvatar,
  modelSelection: Schema.NullOr(ModelSelection),
  loopModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  coderModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  appAccess: Schema.optional(BotAppAccess),
  workspacePath: TrimmedNonEmptyString,
  sectionId: Schema.NullOr(BotSectionId),
  isPrimary: Schema.Boolean,
  pinnedAt: Schema.NullOr(IsoDateTime),
  hidden: Schema.Boolean,
  unread: Schema.Boolean,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type BotProfile = typeof BotProfile.Type;

export const BotSection = Schema.Struct({
  id: BotSectionId,
  name: TrimmedNonEmptyString,
  sortOrder: Schema.Int,
  createdAt: IsoDateTime,
});
export type BotSection = typeof BotSection.Type;

export const BotProjectBinding = Schema.Struct({
  botId: BotId,
  projectId: ProjectId,
  createdAt: IsoDateTime,
});
export type BotProjectBinding = typeof BotProjectBinding.Type;

export const BotSessionKind = Schema.Literals(["main", "side", "review"]);
export type BotSessionKind = typeof BotSessionKind.Type;
export const BotSessionEndReason = Schema.Literals(["new_session", "archived", "deleted"]);
export type BotSessionEndReason = typeof BotSessionEndReason.Type;

export const BotSession = Schema.Struct({
  id: BotSessionId,
  botId: BotId,
  threadId: ThreadId,
  kind: BotSessionKind,
  projectId: Schema.NullOr(ProjectId),
  title: Schema.NullOr(TrimmedNonEmptyString),
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
  endReason: Schema.NullOr(BotSessionEndReason),
  pendingFreshContext: Schema.optional(Schema.Boolean),
});
export type BotSession = typeof BotSession.Type;

export const BotMemoryKind = Schema.Literals(["profile", "journal"]);
export type BotMemoryKind = typeof BotMemoryKind.Type;
export const BotMemoryScope = Schema.Literals(["shared", "bot", "project"]);
export type BotMemoryScope = typeof BotMemoryScope.Type;
export const BotMemoryTier = Schema.Literals(["essential", "searchable"]);
export type BotMemoryTier = typeof BotMemoryTier.Type;
export const BotMemoryState = Schema.Literals(["active", "paused", "forgotten"]);
export type BotMemoryState = typeof BotMemoryState.Type;
export const BotMemoryAuthor = Schema.Literals(["user", "bot"]);
export type BotMemoryAuthor = typeof BotMemoryAuthor.Type;
export const BotMemoryVia = Schema.Literals(["chat", "review", "app"]);
export type BotMemoryVia = typeof BotMemoryVia.Type;

export const BOT_MEMORY_FACT_MAX_CHARS = 500;

export const BotMemoryFactText = TrimmedNonEmptyString.check(
  Schema.isMaxLength(BOT_MEMORY_FACT_MAX_CHARS),
);
export type BotMemoryFactText = typeof BotMemoryFactText.Type;

export const BotMemoryFact = Schema.Struct({
  id: BotMemoryFactId,
  botId: Schema.NullOr(BotId),
  projectId: Schema.NullOr(ProjectId),
  kind: BotMemoryKind,
  scope: BotMemoryScope,
  tier: BotMemoryTier,
  state: BotMemoryState,
  author: BotMemoryAuthor,
  via: BotMemoryVia,
  text: BotMemoryFactText,
  userLocked: Schema.Boolean,
  expiresAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  forgottenAt: Schema.NullOr(IsoDateTime),
});
export type BotMemoryFact = typeof BotMemoryFact.Type;

const BotMemoryListLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }));

export const BotMemoryListInput = Schema.Struct({
  botId: Schema.optional(BotId),
  projectId: Schema.optional(ProjectId),
  kind: Schema.optional(BotMemoryKind),
  scope: Schema.optional(BotMemoryScope),
  tier: Schema.optional(BotMemoryTier),
  state: Schema.optional(BotMemoryState),
  query: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(BotMemoryListLimit),
  cursor: Schema.optional(TrimmedNonEmptyString),
});
export type BotMemoryListInput = typeof BotMemoryListInput.Type;

export const BotMemoryCreateInput = Schema.Struct({
  botId: Schema.optional(BotId),
  projectId: Schema.optional(ProjectId),
  kind: BotMemoryKind,
  scope: BotMemoryScope,
  tier: BotMemoryTier,
  text: BotMemoryFactText,
  userLocked: Schema.optional(Schema.Boolean),
  expiresAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type BotMemoryCreateInput = typeof BotMemoryCreateInput.Type;

export const BotMemoryUpdateInput = Schema.Struct({
  factId: BotMemoryFactId,
  text: Schema.optional(BotMemoryFactText),
  kind: Schema.optional(BotMemoryKind),
  scope: Schema.optional(BotMemoryScope),
  tier: Schema.optional(BotMemoryTier),
  projectId: Schema.optional(Schema.NullOr(ProjectId)),
  userLocked: Schema.optional(Schema.Boolean),
  expiresAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type BotMemoryUpdateInput = typeof BotMemoryUpdateInput.Type;

export const BotMemoryFactInput = Schema.Struct({
  factId: BotMemoryFactId,
});
export type BotMemoryFactInput = typeof BotMemoryFactInput.Type;

export const BotMemoryRecallInput = Schema.Struct({
  botId: BotId,
  projectId: Schema.optional(ProjectId),
  query: Schema.optional(TrimmedNonEmptyString),
  limit: Schema.optional(BotMemoryListLimit),
});
export type BotMemoryRecallInput = typeof BotMemoryRecallInput.Type;

export const BotMemoryRecallResult = Schema.Struct({
  facts: Schema.Array(BotMemoryFact),
  truncated: Schema.Boolean,
});
export type BotMemoryRecallResult = typeof BotMemoryRecallResult.Type;

export const BotMemoryReviewSettings = Schema.Struct({
  enabled: Schema.Boolean,
  turnThreshold: PositiveInt,
  quietTurns: NonNegativeInt,
  quietSeconds: NonNegativeInt,
  modelSelection: Schema.NullOr(ModelSelection),
});
export type BotMemoryReviewSettings = typeof BotMemoryReviewSettings.Type;

export const BotMemoryReviewSettingsInput = Schema.Struct({
  botId: BotId,
});
export type BotMemoryReviewSettingsInput = typeof BotMemoryReviewSettingsInput.Type;

export const BotMemorySetReviewSettingsInput = Schema.Struct({
  botId: BotId,
  enabled: Schema.optional(Schema.Boolean),
  turnThreshold: Schema.optional(PositiveInt),
  quietTurns: Schema.optional(NonNegativeInt),
  quietSeconds: Schema.optional(NonNegativeInt),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
});
export type BotMemorySetReviewSettingsInput = typeof BotMemorySetReviewSettingsInput.Type;

export const BotMcpConnectionState = Schema.Literals([
  "needs_sign_in",
  "connected",
  "sign_in_expired",
  "unreachable",
]);
export type BotMcpConnectionState = typeof BotMcpConnectionState.Type;

export const BotMcpToolSummary = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.String,
});
export type BotMcpToolSummary = typeof BotMcpToolSummary.Type;

export const BotMcpAuthMode = Schema.Literals(["none", "oauth", "bearer", "headers"]);
export type BotMcpAuthMode = typeof BotMcpAuthMode.Type;

// Client-visible connection state never carries access tokens, refresh tokens, or other secrets.
export const BotMcpConnection = Schema.Struct({
  id: BotMcpConnectionId,
  serviceKey: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  serverUrl: TrimmedNonEmptyString,
  state: BotMcpConnectionState,
  authMode: Schema.optional(BotMcpAuthMode),
  tools: Schema.Array(BotMcpToolSummary),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  lastConnectedAt: Schema.NullOr(IsoDateTime),
  lastError: Schema.NullOr(Schema.String),
});
export type BotMcpConnection = typeof BotMcpConnection.Type;

export const BotMcpBotSwitch = Schema.Struct({
  botId: BotId,
  connectionId: BotMcpConnectionId,
  enabled: Schema.Boolean,
});
export type BotMcpBotSwitch = typeof BotMcpBotSwitch.Type;

export const BotSignInCardState = Schema.Literals([
  "waiting",
  "connected",
  "cancelled",
  "expired",
  "failed",
]);
export type BotSignInCardState = typeof BotSignInCardState.Type;

// OAuth URLs, state parameters, PKCE verifiers, and tokens stay server-side.
export const BotSignInCard = Schema.Struct({
  id: BotSignInCardId,
  connectionId: BotMcpConnectionId,
  botId: Schema.NullOr(BotId),
  threadId: Schema.NullOr(ThreadId),
  serviceName: TrimmedNonEmptyString,
  providerDomain: Schema.NullOr(TrimmedNonEmptyString),
  state: BotSignInCardState,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  completedAt: Schema.NullOr(IsoDateTime),
  error: Schema.NullOr(Schema.String),
});
export type BotSignInCard = typeof BotSignInCard.Type;

export const BotListInput = Schema.Struct({});
export type BotListInput = typeof BotListInput.Type;
export const BotListResult = Schema.Struct({
  bots: Schema.Array(BotProfile),
});
export type BotListResult = typeof BotListResult.Type;

export const BotCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String),
  avatar: Schema.optional(BotAvatar),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  loopModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  coderModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  appAccess: Schema.optional(BotAppAccess),
  sectionId: Schema.optional(Schema.NullOr(BotSectionId)),
});
export type BotCreateInput = typeof BotCreateInput.Type;

export const BotUpdateInput = Schema.Struct({
  botId: BotId,
  name: Schema.optional(TrimmedNonEmptyString),
  description: Schema.optional(Schema.String),
  instructions: Schema.optional(Schema.String),
  avatar: Schema.optional(BotAvatar),
  modelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  loopModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  coderModelSelection: Schema.optional(Schema.NullOr(ModelSelection)),
  appAccess: Schema.optional(BotAppAccess),
  sectionId: Schema.optional(Schema.NullOr(BotSectionId)),
});
export type BotUpdateInput = typeof BotUpdateInput.Type;

export const BotDeleteInput = Schema.Struct({
  botId: BotId,
});
export type BotDeleteInput = typeof BotDeleteInput.Type;

export const BotMutationResult = Schema.Struct({
  bot: BotProfile,
});
export type BotMutationResult = typeof BotMutationResult.Type;

export const BotRosterPreference = Schema.Struct({
  botId: BotId,
  hidden: Schema.optional(Schema.Boolean),
  pinned: Schema.optional(Schema.Boolean),
});
export type BotRosterPreference = typeof BotRosterPreference.Type;

export const BotSetRosterPrefsInput = Schema.Struct({
  prefs: Schema.Array(BotRosterPreference).check(Schema.isMinLength(1)),
});
export type BotSetRosterPrefsInput = typeof BotSetRosterPrefsInput.Type;

export const BotSetPrimaryInput = Schema.Struct({
  botId: BotId,
});
export type BotSetPrimaryInput = typeof BotSetPrimaryInput.Type;

export const BotMarkReadInput = Schema.Struct({
  botId: BotId,
});
export type BotMarkReadInput = typeof BotMarkReadInput.Type;

export const BotSectionListInput = Schema.Struct({});
export type BotSectionListInput = typeof BotSectionListInput.Type;
export const BotSectionListResult = Schema.Struct({
  sections: Schema.Array(BotSection),
});
export type BotSectionListResult = typeof BotSectionListResult.Type;

export const BotSectionCreateInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  sortOrder: Schema.optional(Schema.Int),
});
export type BotSectionCreateInput = typeof BotSectionCreateInput.Type;

export const BotSectionUpdateInput = Schema.Struct({
  sectionId: BotSectionId,
  name: Schema.optional(TrimmedNonEmptyString),
  sortOrder: Schema.optional(Schema.Int),
});
export type BotSectionUpdateInput = typeof BotSectionUpdateInput.Type;

export const BotSectionDeleteInput = Schema.Struct({
  sectionId: BotSectionId,
});
export type BotSectionDeleteInput = typeof BotSectionDeleteInput.Type;

export const BotSectionMutationResult = Schema.Struct({
  section: BotSection,
});
export type BotSectionMutationResult = typeof BotSectionMutationResult.Type;

export const BotProjectBindingsSetInput = Schema.Struct({
  botId: BotId,
  projectIds: Schema.Array(ProjectId),
});
export type BotProjectBindingsSetInput = typeof BotProjectBindingsSetInput.Type;

export const BotProjectBindingsListInput = Schema.Struct({
  botId: Schema.optional(BotId),
});
export type BotProjectBindingsListInput = typeof BotProjectBindingsListInput.Type;

export const BotProjectBindingsResult = Schema.Struct({
  bindings: Schema.Array(BotProjectBinding),
});
export type BotProjectBindingsResult = typeof BotProjectBindingsResult.Type;

export const BotGetMainConversationInput = Schema.Struct({
  botId: BotId,
});
export type BotGetMainConversationInput = typeof BotGetMainConversationInput.Type;

export const BotMainConversation = Schema.Struct({
  botId: BotId,
  activeSessionId: Schema.NullOr(BotSessionId),
  sessions: Schema.Array(BotSession),
});
export type BotMainConversation = typeof BotMainConversation.Type;

export const BotStartNewSessionInput = Schema.Struct({
  botId: BotId,
  title: Schema.optional(TrimmedNonEmptyString),
});
export type BotStartNewSessionInput = typeof BotStartNewSessionInput.Type;

export const BotStartNewSessionResult = Schema.Struct({
  session: BotSession,
  endedSession: Schema.NullOr(BotSession),
});
export type BotStartNewSessionResult = typeof BotStartNewSessionResult.Type;

export const BotListSessionsInput = Schema.Struct({
  botId: Schema.optional(BotId),
  projectId: Schema.optional(ProjectId),
  kind: Schema.optional(BotSessionKind),
  includeEnded: Schema.optional(Schema.Boolean),
  limit: Schema.optional(BotMemoryListLimit),
  cursor: Schema.optional(TrimmedNonEmptyString),
});
export type BotListSessionsInput = typeof BotListSessionsInput.Type;

export const BotListSessionsResult = Schema.Struct({
  sessions: Schema.Array(BotSession),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type BotListSessionsResult = typeof BotListSessionsResult.Type;

export const BotSearchHistoryInput = Schema.Struct({
  botId: Schema.optional(BotId),
  projectId: Schema.optional(ProjectId),
  query: TrimmedNonEmptyString,
  limit: Schema.optional(BotMemoryListLimit),
});
export type BotSearchHistoryInput = typeof BotSearchHistoryInput.Type;

export const BotSessionSearchHit = Schema.Struct({
  session: BotSession,
  excerpt: Schema.String,
  occurredAt: Schema.NullOr(IsoDateTime),
});
export type BotSessionSearchHit = typeof BotSessionSearchHit.Type;

export const BotSearchHistoryResult = Schema.Struct({
  hits: Schema.Array(BotSessionSearchHit),
});
export type BotSearchHistoryResult = typeof BotSearchHistoryResult.Type;

export const BotMemoryListResult = Schema.Struct({
  facts: Schema.Array(BotMemoryFact),
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
});
export type BotMemoryListResult = typeof BotMemoryListResult.Type;

export const BotMemoryMutationResult = Schema.Struct({
  fact: BotMemoryFact,
});
export type BotMemoryMutationResult = typeof BotMemoryMutationResult.Type;

export const BotMcpConnectionListInput = Schema.Struct({
  botId: Schema.optional(BotId),
});
export type BotMcpConnectionListInput = typeof BotMcpConnectionListInput.Type;

export const BotMcpConnectionListResult = Schema.Struct({
  connections: Schema.Array(BotMcpConnection),
  switches: Schema.Array(BotMcpBotSwitch),
});
export type BotMcpConnectionListResult = typeof BotMcpConnectionListResult.Type;

export const BotMcpConnectionAddInput = Schema.Struct({
  serviceKey: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  serverUrl: TrimmedNonEmptyString,
  enabledBotIds: Schema.optional(Schema.Array(BotId)),
  /** Static bearer token stored server-side in the 0600 credential store; never returned on wire. */
  bearerToken: Schema.optional(TrimmedNonEmptyString),
  /** Static request headers stored server-side in the 0600 credential store; never returned on wire. */
  headers: Schema.optional(Schema.Record(TrimmedNonEmptyString, Schema.String)),
});
export type BotMcpConnectionAddInput = typeof BotMcpConnectionAddInput.Type;

export const BotMcpConnectionRefreshInput = Schema.Struct({
  connectionId: BotMcpConnectionId,
  /** Optional replacement bearer token (omit to keep stored credentials). */
  bearerToken: Schema.optional(TrimmedNonEmptyString),
  /** Optional replacement static headers (omit to keep stored credentials). */
  headers: Schema.optional(Schema.Record(TrimmedNonEmptyString, Schema.String)),
});
export type BotMcpConnectionRefreshInput = typeof BotMcpConnectionRefreshInput.Type;

export const BotMcpConnectionRemoveInput = Schema.Struct({
  connectionId: BotMcpConnectionId,
});
export type BotMcpConnectionRemoveInput = typeof BotMcpConnectionRemoveInput.Type;

export const BotMcpConnectionRemoveResult = Schema.Struct({
  connectionId: BotMcpConnectionId,
});
export type BotMcpConnectionRemoveResult = typeof BotMcpConnectionRemoveResult.Type;

export const BotMcpConnectionMutationResult = Schema.Struct({
  connection: BotMcpConnection,
});
export type BotMcpConnectionMutationResult = typeof BotMcpConnectionMutationResult.Type;

export const BotMcpBotSwitchResult = Schema.Struct({
  switch: BotMcpBotSwitch,
});
export type BotMcpBotSwitchResult = typeof BotMcpBotSwitchResult.Type;

export const BotSignInStartInput = Schema.Struct({
  connectionId: BotMcpConnectionId,
  botId: Schema.optional(BotId),
  threadId: Schema.optional(ThreadId),
});
export type BotSignInStartInput = typeof BotSignInStartInput.Type;

export const BotSignInCardInput = Schema.Struct({
  cardId: BotSignInCardId,
});
export type BotSignInCardInput = typeof BotSignInCardInput.Type;

export const BotSignInOpenResult = Schema.Struct({
  url: TrimmedNonEmptyString,
});
export type BotSignInOpenResult = typeof BotSignInOpenResult.Type;

export const BotSignInFinishInput = Schema.Struct({
  cardId: BotSignInCardId,
  callbackUrl: TrimmedNonEmptyString,
});
export type BotSignInFinishInput = typeof BotSignInFinishInput.Type;

export const BotSignInCardResult = Schema.Struct({
  card: BotSignInCard,
});
export type BotSignInCardResult = typeof BotSignInCardResult.Type;

export const BotSignInListInput = Schema.Struct({
  botId: Schema.optional(BotId),
  threadId: Schema.optional(ThreadId),
  connectionId: Schema.optional(BotMcpConnectionId),
});
export type BotSignInListInput = typeof BotSignInListInput.Type;

export const BotSignInListOutput = Schema.Struct({
  cards: Schema.Array(BotSignInCard),
});
export type BotSignInListOutput = typeof BotSignInListOutput.Type;

export const BOT_STATE_KEY_MAX_CHARS = 128;
export const BOT_STATE_VALUE_MAX_BYTES = 64 * 1024;
export const BOT_COCKPIT_ENTRY_MAX_BYTES = 512 * 1024;

export const BotStateKey = TrimmedNonEmptyString.check(
  Schema.isMaxLength(BOT_STATE_KEY_MAX_CHARS),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/),
);
export type BotStateKey = typeof BotStateKey.Type;

export const BotStateUpdatedBy = Schema.Literals(["bot", "user", "system"]);
export type BotStateUpdatedBy = typeof BotStateUpdatedBy.Type;

export const BotStateEntry = Schema.Struct({
  botId: BotId,
  key: BotStateKey,
  valueJson: Schema.String,
  updatedBy: BotStateUpdatedBy,
  updatedAt: IsoDateTime,
});
export type BotStateEntry = typeof BotStateEntry.Type;

export const BotCockpitAssetSummary = Schema.Struct({
  path: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
  mimeType: TrimmedNonEmptyString,
});
export type BotCockpitAssetSummary = typeof BotCockpitAssetSummary.Type;

export const BotCockpitAppSnapshot = Schema.Struct({
  botId: BotId,
  hasApp: Schema.Boolean,
  entryHtml: Schema.NullOr(Schema.String),
  versionHash: Schema.NullOr(TrimmedNonEmptyString),
  updatedAt: Schema.NullOr(IsoDateTime),
  assets: Schema.Array(BotCockpitAssetSummary),
  state: Schema.Array(BotStateEntry),
});
export type BotCockpitAppSnapshot = typeof BotCockpitAppSnapshot.Type;

export const BotStateListInput = Schema.Struct({
  botId: BotId,
  prefix: Schema.optional(TrimmedNonEmptyString),
});
export type BotStateListInput = typeof BotStateListInput.Type;

export const BotStateListResult = Schema.Struct({
  entries: Schema.Array(BotStateEntry),
});
export type BotStateListResult = typeof BotStateListResult.Type;

export const BotStateSetInput = Schema.Struct({
  botId: BotId,
  key: BotStateKey,
  valueJson: Schema.String,
});
export type BotStateSetInput = typeof BotStateSetInput.Type;

export const BotStateDeleteInput = Schema.Struct({
  botId: BotId,
  key: BotStateKey,
});
export type BotStateDeleteInput = typeof BotStateDeleteInput.Type;

export const BotStateMutationResult = Schema.Struct({
  entry: BotStateEntry,
});
export type BotStateMutationResult = typeof BotStateMutationResult.Type;

export const BotStateDeleteResult = Schema.Struct({
  botId: BotId,
  key: BotStateKey,
  deleted: Schema.Boolean,
});
export type BotStateDeleteResult = typeof BotStateDeleteResult.Type;

export const BotCockpitReadInput = Schema.Struct({
  botId: BotId,
});
export type BotCockpitReadInput = typeof BotCockpitReadInput.Type;

export const BotAutonomyLevel = Schema.Literals(["co-build", "co-pilot", "autopilot"]);
export type BotAutonomyLevel = typeof BotAutonomyLevel.Type;

export const BotDecisionRisk = Schema.Literals(["low", "medium", "high"]);
export type BotDecisionRisk = typeof BotDecisionRisk.Type;

export const BotDecisionState = Schema.Literals([
  "pending",
  "approved",
  "approved_auto",
  "tweaked",
  "rejected",
  "expired",
]);
export type BotDecisionState = typeof BotDecisionState.Type;

export const BotDecisionActionKind = Schema.Literals([
  "mcp_tool",
  "launch_thread",
  "merge_pr",
  "deploy",
  "custom",
]);
export type BotDecisionActionKind = typeof BotDecisionActionKind.Type;

export const BotDecisionResolution = Schema.Literals([
  "approve",
  "approve_auto",
  "tweak",
  "reject",
]);
export type BotDecisionResolution = typeof BotDecisionResolution.Type;

export const DEFAULT_BOT_PROTECTED_DOMAINS: ReadonlyArray<string> = [
  "billing",
  "auth",
  "credentials",
];

export const BotAutonomyPolicy = Schema.Struct({
  botId: BotId,
  level: BotAutonomyLevel,
  autoAllowedClasses: Schema.Array(TrimmedNonEmptyString),
  protectedDomains: Schema.Array(TrimmedNonEmptyString),
  maxRunsPerDay: PositiveInt,
  requireVerificationBeforeShip: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type BotAutonomyPolicy = typeof BotAutonomyPolicy.Type;

export const BotAutonomyPolicyGetInput = Schema.Struct({
  botId: BotId,
});
export type BotAutonomyPolicyGetInput = typeof BotAutonomyPolicyGetInput.Type;

export const BotAutonomyPolicySetInput = Schema.Struct({
  botId: BotId,
  level: Schema.optional(BotAutonomyLevel),
  autoAllowedClasses: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  protectedDomains: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  maxRunsPerDay: Schema.optional(PositiveInt),
  requireVerificationBeforeShip: Schema.optional(Schema.Boolean),
});
export type BotAutonomyPolicySetInput = typeof BotAutonomyPolicySetInput.Type;

export const BotAutonomyPolicyResult = Schema.Struct({
  policy: BotAutonomyPolicy,
});
export type BotAutonomyPolicyResult = typeof BotAutonomyPolicyResult.Type;

export const BotDecision = Schema.Struct({
  id: BotDecisionId,
  botId: BotId,
  threadId: Schema.NullOr(ThreadId),
  actionClass: TrimmedNonEmptyString,
  actionKind: BotDecisionActionKind,
  title: TrimmedNonEmptyString,
  summary: Schema.String,
  evidence: Schema.Array(Schema.String),
  proposedActionJson: Schema.String,
  risk: BotDecisionRisk,
  state: BotDecisionState,
  resolutionNote: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  expiresAt: Schema.NullOr(IsoDateTime),
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type BotDecision = typeof BotDecision.Type;

export const BotDecisionProposeInput = Schema.Struct({
  botId: BotId,
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  actionClass: TrimmedNonEmptyString,
  actionKind: BotDecisionActionKind,
  title: TrimmedNonEmptyString,
  summary: Schema.String,
  evidence: Schema.optional(Schema.Array(Schema.String)),
  proposedActionJson: Schema.String,
  risk: BotDecisionRisk,
  expiresAt: Schema.optional(Schema.NullOr(IsoDateTime)),
});
export type BotDecisionProposeInput = typeof BotDecisionProposeInput.Type;

export const BotDecisionListInput = Schema.Struct({
  botId: Schema.optional(BotId),
  state: Schema.optional(BotDecisionState),
  limit: Schema.optional(BotMemoryListLimit),
});
export type BotDecisionListInput = typeof BotDecisionListInput.Type;

export const BotDecisionListResult = Schema.Struct({
  decisions: Schema.Array(BotDecision),
});
export type BotDecisionListResult = typeof BotDecisionListResult.Type;

export const BotDecisionResolveInput = Schema.Struct({
  decisionId: BotDecisionId,
  resolution: BotDecisionResolution,
  note: Schema.optional(Schema.String),
});
export type BotDecisionResolveInput = typeof BotDecisionResolveInput.Type;

export const BotDecisionMutationResult = Schema.Struct({
  decision: BotDecision,
  promotedActionClass: Schema.NullOr(TrimmedNonEmptyString),
});
export type BotDecisionMutationResult = typeof BotDecisionMutationResult.Type;

export const BotTriggerKind = Schema.Literals([
  "interval",
  "fixed_time",
  "webhook",
  "worker_milestone",
]);
export type BotTriggerKind = typeof BotTriggerKind.Type;

export const BotTrigger = Schema.Struct({
  id: BotTriggerId,
  botId: BotId,
  name: TrimmedNonEmptyString,
  kind: BotTriggerKind,
  enabled: Schema.Boolean,
  prompt: TrimmedNonEmptyString,
  everyMinutes: Schema.NullOr(PositiveInt),
  timeOfDay: Schema.NullOr(TrimmedNonEmptyString),
  weekdays: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  webhookKey: Schema.NullOr(TrimmedNonEmptyString),
  cooldownSeconds: NonNegativeInt,
  lastTriggeredAt: Schema.NullOr(IsoDateTime),
  nextRunAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotTrigger = typeof BotTrigger.Type;

export const BotTriggerCreateInput = Schema.Struct({
  botId: BotId,
  name: TrimmedNonEmptyString,
  kind: BotTriggerKind,
  enabled: Schema.optional(Schema.Boolean),
  prompt: TrimmedNonEmptyString,
  everyMinutes: Schema.optional(Schema.NullOr(PositiveInt)),
  timeOfDay: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  weekdays: Schema.optional(
    Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  ),
  webhookKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  cooldownSeconds: Schema.optional(NonNegativeInt),
});
export type BotTriggerCreateInput = typeof BotTriggerCreateInput.Type;

export const BotTriggerUpdateInput = Schema.Struct({
  triggerId: BotTriggerId,
  name: Schema.optional(TrimmedNonEmptyString),
  enabled: Schema.optional(Schema.Boolean),
  prompt: Schema.optional(TrimmedNonEmptyString),
  everyMinutes: Schema.optional(Schema.NullOr(PositiveInt)),
  timeOfDay: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  weekdays: Schema.optional(
    Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  ),
  webhookKey: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
  cooldownSeconds: Schema.optional(NonNegativeInt),
});
export type BotTriggerUpdateInput = typeof BotTriggerUpdateInput.Type;

export const BotTriggerDeleteInput = Schema.Struct({
  triggerId: BotTriggerId,
});
export type BotTriggerDeleteInput = typeof BotTriggerDeleteInput.Type;

export const BotTriggerListInput = Schema.Struct({
  botId: Schema.optional(BotId),
});
export type BotTriggerListInput = typeof BotTriggerListInput.Type;

export const BotTriggerListResult = Schema.Struct({
  triggers: Schema.Array(BotTrigger),
});
export type BotTriggerListResult = typeof BotTriggerListResult.Type;

export const BotTriggerMutationResult = Schema.Struct({
  trigger: BotTrigger,
});
export type BotTriggerMutationResult = typeof BotTriggerMutationResult.Type;

export const BotTriggerDeleteResult = Schema.Struct({
  triggerId: BotTriggerId,
});
export type BotTriggerDeleteResult = typeof BotTriggerDeleteResult.Type;

export const BotTrackedWorkerState = Schema.Literals([
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
]);
export type BotTrackedWorkerState = typeof BotTrackedWorkerState.Type;

export const BotTrackedWorker = Schema.Struct({
  botId: BotId,
  workerThreadId: ThreadId,
  projectId: Schema.NullOr(ProjectId),
  purpose: TrimmedNonEmptyString,
  state: BotTrackedWorkerState,
  callbackDeliveredAt: Schema.NullOr(IsoDateTime),
  lastSummary: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type BotTrackedWorker = typeof BotTrackedWorker.Type;

export const BotTrackedWorkerListInput = Schema.Struct({
  botId: Schema.optional(BotId),
  activeOnly: Schema.optional(Schema.Boolean),
});
export type BotTrackedWorkerListInput = typeof BotTrackedWorkerListInput.Type;

export const BotTrackedWorkerListResult = Schema.Struct({
  workers: Schema.Array(BotTrackedWorker),
});
export type BotTrackedWorkerListResult = typeof BotTrackedWorkerListResult.Type;

export const BotLoopRunStatus = Schema.Literals([
  "started",
  "completed",
  "failed",
  "skipped_cooldown",
  "skipped_budget",
]);
export type BotLoopRunStatus = typeof BotLoopRunStatus.Type;

export const BotLoopRun = Schema.Struct({
  id: BotLoopRunId,
  botId: BotId,
  triggerId: Schema.NullOr(BotTriggerId),
  workerThreadId: Schema.NullOr(ThreadId),
  status: BotLoopRunStatus,
  summary: Schema.NullOr(Schema.String),
  notifiedUser: Schema.Boolean,
  startedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
});
export type BotLoopRun = typeof BotLoopRun.Type;

export const BotLoopRunListInput = Schema.Struct({
  botId: BotId,
  limit: Schema.optional(BotMemoryListLimit),
});
export type BotLoopRunListInput = typeof BotLoopRunListInput.Type;

export const BotLoopRunListResult = Schema.Struct({
  runs: Schema.Array(BotLoopRun),
});
export type BotLoopRunListResult = typeof BotLoopRunListResult.Type;

export const BotTriggerRunNowInput = Schema.Struct({
  botId: BotId,
  triggerId: Schema.optional(BotTriggerId),
});
export type BotTriggerRunNowInput = typeof BotTriggerRunNowInput.Type;

export const BotTriggerRunNowResult = Schema.Struct({
  run: BotLoopRun,
});
export type BotTriggerRunNowResult = typeof BotTriggerRunNowResult.Type;

export const BotUsageSurface = Schema.Literals(["web", "desktop", "mobile", "server", "mcp"]);
export type BotUsageSurface = typeof BotUsageSurface.Type;

export const BotUsageCategory = Schema.Literals([
  "bot",
  "turn",
  "memory",
  "mcp",
  "decision",
  "autonomy",
  "cockpit",
  "loop",
  "worker",
  "ui",
]);
export type BotUsageCategory = typeof BotUsageCategory.Type;

export const BotUsageOutcome = Schema.Literals([
  "ok",
  "error",
  "approval_required",
  "skipped",
  "cancelled",
]);
export type BotUsageOutcome = typeof BotUsageOutcome.Type;

// Usage telemetry is product metadata only: payloads are scrubbed server-side and never carry
// prompts, message bodies, file contents, credentials, or raw tool arguments.
export const BotUsageEvent = Schema.Struct({
  id: BotUsageEventId,
  occurredAt: IsoDateTime,
  surface: BotUsageSurface,
  category: BotUsageCategory,
  eventType: TrimmedNonEmptyString,
  botId: Schema.NullOr(BotId),
  sessionId: Schema.NullOr(BotSessionId),
  threadId: Schema.NullOr(ThreadId),
  durationMs: Schema.NullOr(NonNegativeInt),
  outcome: Schema.NullOr(BotUsageOutcome),
  payloadJson: Schema.String,
});
export type BotUsageEvent = typeof BotUsageEvent.Type;

export const BotUsageRecordItem = Schema.Struct({
  occurredAt: Schema.optional(IsoDateTime),
  surface: BotUsageSurface,
  category: BotUsageCategory,
  eventType: TrimmedNonEmptyString,
  botId: Schema.optional(Schema.NullOr(BotId)),
  sessionId: Schema.optional(Schema.NullOr(BotSessionId)),
  threadId: Schema.optional(Schema.NullOr(ThreadId)),
  durationMs: Schema.optional(Schema.NullOr(NonNegativeInt)),
  outcome: Schema.optional(Schema.NullOr(BotUsageOutcome)),
  payload: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type BotUsageRecordItem = typeof BotUsageRecordItem.Type;

export const BotUsageRecordInput = Schema.Struct({
  events: Schema.Array(BotUsageRecordItem).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
});
export type BotUsageRecordInput = typeof BotUsageRecordInput.Type;

export const BotUsageRecordResult = Schema.Struct({
  recorded: NonNegativeInt,
});
export type BotUsageRecordResult = typeof BotUsageRecordResult.Type;

export const BotUsageListInput = Schema.Struct({
  botId: Schema.optional(BotId),
  category: Schema.optional(BotUsageCategory),
  eventType: Schema.optional(TrimmedNonEmptyString),
  surface: Schema.optional(BotUsageSurface),
  sinceIso: Schema.optional(IsoDateTime),
  limit: Schema.optional(BotMemoryListLimit),
});
export type BotUsageListInput = typeof BotUsageListInput.Type;

export const BotUsageListResult = Schema.Struct({
  events: Schema.Array(BotUsageEvent),
});
export type BotUsageListResult = typeof BotUsageListResult.Type;

export const BotUsageSummaryInput = Schema.Struct({
  botId: Schema.optional(BotId),
  sinceIso: Schema.optional(IsoDateTime),
});
export type BotUsageSummaryInput = typeof BotUsageSummaryInput.Type;

export const BotUsageCountEntry = Schema.Struct({
  key: Schema.String,
  count: NonNegativeInt,
});
export type BotUsageCountEntry = typeof BotUsageCountEntry.Type;

export const BotUsageSummary = Schema.Struct({
  sinceIso: Schema.NullOr(IsoDateTime),
  totalEvents: NonNegativeInt,
  bySurface: Schema.Array(BotUsageCountEntry),
  byCategory: Schema.Array(BotUsageCountEntry),
  byEventType: Schema.Array(BotUsageCountEntry),
  byBot: Schema.Array(BotUsageCountEntry),
  byOutcome: Schema.Array(BotUsageCountEntry),
  avgDurationMs: Schema.NullOr(NonNegativeInt),
  jsonlPath: Schema.NullOr(Schema.String),
});
export type BotUsageSummary = typeof BotUsageSummary.Type;

export class BotPlatformError extends Schema.TaggedError<BotPlatformError>()("BotPlatformError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

export const BOT_PLATFORM_WS_METHODS = {
  botsList: "botPlatform.bots.list",
  botsCreate: "botPlatform.bots.create",
  botsUpdate: "botPlatform.bots.update",
  botsDelete: "botPlatform.bots.delete",
  botsSetRosterPrefs: "botPlatform.bots.setRosterPrefs",
  botsSetPrimary: "botPlatform.bots.setPrimary",
  botsMarkRead: "botPlatform.bots.markRead",
  sectionsList: "botPlatform.sections.list",
  sectionsCreate: "botPlatform.sections.create",
  sectionsUpdate: "botPlatform.sections.update",
  sectionsDelete: "botPlatform.sections.delete",
  projectBindingsSet: "botPlatform.projectBindings.set",
  projectBindingsList: "botPlatform.projectBindings.list",
  sessionsGetMainConversation: "botPlatform.sessions.getMainConversation",
  sessionsStartNewSession: "botPlatform.sessions.startNewSession",
  sessionsList: "botPlatform.sessions.list",
  sessionsSearchHistory: "botPlatform.sessions.searchHistory",
  memoryList: "botPlatform.memory.list",
  memoryCreate: "botPlatform.memory.create",
  memoryUpdate: "botPlatform.memory.update",
  memoryPause: "botPlatform.memory.pause",
  memoryRestore: "botPlatform.memory.restore",
  memoryForget: "botPlatform.memory.forget",
  memoryRecall: "botPlatform.memory.recall",
  memoryGetReviewSettings: "botPlatform.memory.getReviewSettings",
  memorySetReviewSettings: "botPlatform.memory.setReviewSettings",
  connectionsList: "botPlatform.connections.list",
  connectionsAdd: "botPlatform.connections.add",
  connectionsRefresh: "botPlatform.connections.refresh",
  connectionsRemove: "botPlatform.connections.remove",
  connectionsSetBotSwitch: "botPlatform.connections.setBotSwitch",
  signInStart: "botPlatform.signIn.start",
  signInOpen: "botPlatform.signIn.open",
  signInFinish: "botPlatform.signIn.finish",
  signInCancel: "botPlatform.signIn.cancel",
  signInRestart: "botPlatform.signIn.restart",
  signInList: "botPlatform.signIn.list",
  cockpitRead: "botPlatform.cockpit.read",
  stateList: "botPlatform.state.list",
  stateSet: "botPlatform.state.set",
  stateDelete: "botPlatform.state.delete",
  decisionsList: "botPlatform.decisions.list",
  decisionsResolve: "botPlatform.decisions.resolve",
  autonomyGetPolicy: "botPlatform.autonomy.getPolicy",
  autonomySetPolicy: "botPlatform.autonomy.setPolicy",
  triggersList: "botPlatform.triggers.list",
  triggersCreate: "botPlatform.triggers.create",
  triggersUpdate: "botPlatform.triggers.update",
  triggersDelete: "botPlatform.triggers.delete",
  triggersRunNow: "botPlatform.triggers.runNow",
  workersList: "botPlatform.workers.list",
  loopRunsList: "botPlatform.loopRuns.list",
  usageRecord: "botPlatform.usage.record",
  usageList: "botPlatform.usage.list",
  usageSummary: "botPlatform.usage.summary",
  subscribe: "botPlatform.subscribe",
} as const;
export type BotPlatformWsMethod =
  (typeof BOT_PLATFORM_WS_METHODS)[keyof typeof BOT_PLATFORM_WS_METHODS];

export const BOT_PLATFORM_PUSH_CHANNELS = {
  botsChanged: "botPlatform.bots.changed",
  memoryChanged: "botPlatform.memory.changed",
  connectionsChanged: "botPlatform.connections.changed",
  signInCardChanged: "botPlatform.signInCard.changed",
  cockpitChanged: "botPlatform.cockpit.changed",
  decisionsChanged: "botPlatform.decisions.changed",
  loopsChanged: "botPlatform.loops.changed",
} as const;
export type BotPlatformPushChannel =
  (typeof BOT_PLATFORM_PUSH_CHANNELS)[keyof typeof BOT_PLATFORM_PUSH_CHANNELS];

export const BotPlatformPushEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("botsChanged") }),
  Schema.Struct({ type: Schema.Literal("memoryChanged") }),
  Schema.Struct({ type: Schema.Literal("connectionsChanged") }),
  Schema.Struct({ type: Schema.Literal("signInCardChanged") }),
  Schema.Struct({ type: Schema.Literal("cockpitChanged") }),
  Schema.Struct({ type: Schema.Literal("decisionsChanged") }),
  Schema.Struct({ type: Schema.Literal("loopsChanged") }),
]);
export type BotPlatformPushEvent = typeof BotPlatformPushEvent.Type;

export const BotPlatformRpcSchemas = {
  botsList: { input: BotListInput, output: BotListResult },
  botsCreate: { input: BotCreateInput, output: BotMutationResult },
  botsUpdate: { input: BotUpdateInput, output: BotMutationResult },
  botsDelete: { input: BotDeleteInput, output: BotMutationResult },
  botsSetRosterPrefs: { input: BotSetRosterPrefsInput, output: BotListResult },
  botsSetPrimary: { input: BotSetPrimaryInput, output: BotMutationResult },
  botsMarkRead: { input: BotMarkReadInput, output: BotMutationResult },
  sectionsList: { input: BotSectionListInput, output: BotSectionListResult },
  sectionsCreate: { input: BotSectionCreateInput, output: BotSectionMutationResult },
  sectionsUpdate: { input: BotSectionUpdateInput, output: BotSectionMutationResult },
  sectionsDelete: { input: BotSectionDeleteInput, output: BotSectionMutationResult },
  projectBindingsSet: { input: BotProjectBindingsSetInput, output: BotProjectBindingsResult },
  projectBindingsList: { input: BotProjectBindingsListInput, output: BotProjectBindingsResult },
  sessionsGetMainConversation: {
    input: BotGetMainConversationInput,
    output: BotMainConversation,
  },
  sessionsStartNewSession: { input: BotStartNewSessionInput, output: BotStartNewSessionResult },
  sessionsList: { input: BotListSessionsInput, output: BotListSessionsResult },
  sessionsSearchHistory: { input: BotSearchHistoryInput, output: BotSearchHistoryResult },
  memoryList: { input: BotMemoryListInput, output: BotMemoryListResult },
  memoryCreate: { input: BotMemoryCreateInput, output: BotMemoryMutationResult },
  memoryUpdate: { input: BotMemoryUpdateInput, output: BotMemoryMutationResult },
  memoryPause: { input: BotMemoryFactInput, output: BotMemoryMutationResult },
  memoryRestore: { input: BotMemoryFactInput, output: BotMemoryMutationResult },
  memoryForget: { input: BotMemoryFactInput, output: BotMemoryMutationResult },
  memoryRecall: { input: BotMemoryRecallInput, output: BotMemoryRecallResult },
  memoryGetReviewSettings: {
    input: BotMemoryReviewSettingsInput,
    output: BotMemoryReviewSettings,
  },
  memorySetReviewSettings: {
    input: BotMemorySetReviewSettingsInput,
    output: BotMemoryReviewSettings,
  },
  connectionsList: { input: BotMcpConnectionListInput, output: BotMcpConnectionListResult },
  connectionsAdd: { input: BotMcpConnectionAddInput, output: BotMcpConnectionMutationResult },
  connectionsRefresh: {
    input: BotMcpConnectionRefreshInput,
    output: BotMcpConnectionMutationResult,
  },
  connectionsRemove: { input: BotMcpConnectionRemoveInput, output: BotMcpConnectionRemoveResult },
  connectionsSetBotSwitch: { input: BotMcpBotSwitch, output: BotMcpBotSwitchResult },
  signInStart: { input: BotSignInStartInput, output: BotSignInCardResult },
  signInOpen: { input: BotSignInCardInput, output: BotSignInOpenResult },
  signInFinish: { input: BotSignInFinishInput, output: BotSignInCardResult },
  signInCancel: { input: BotSignInCardInput, output: BotSignInCardResult },
  signInRestart: { input: BotSignInCardInput, output: BotSignInCardResult },
  signInList: { input: BotSignInListInput, output: BotSignInListOutput },
  cockpitRead: { input: BotCockpitReadInput, output: BotCockpitAppSnapshot },
  stateList: { input: BotStateListInput, output: BotStateListResult },
  stateSet: { input: BotStateSetInput, output: BotStateMutationResult },
  stateDelete: { input: BotStateDeleteInput, output: BotStateDeleteResult },
  decisionsList: { input: BotDecisionListInput, output: BotDecisionListResult },
  decisionsResolve: { input: BotDecisionResolveInput, output: BotDecisionMutationResult },
  autonomyGetPolicy: { input: BotAutonomyPolicyGetInput, output: BotAutonomyPolicyResult },
  autonomySetPolicy: { input: BotAutonomyPolicySetInput, output: BotAutonomyPolicyResult },
  triggersList: { input: BotTriggerListInput, output: BotTriggerListResult },
  triggersCreate: { input: BotTriggerCreateInput, output: BotTriggerMutationResult },
  triggersUpdate: { input: BotTriggerUpdateInput, output: BotTriggerMutationResult },
  triggersDelete: { input: BotTriggerDeleteInput, output: BotTriggerDeleteResult },
  triggersRunNow: { input: BotTriggerRunNowInput, output: BotTriggerRunNowResult },
  workersList: { input: BotTrackedWorkerListInput, output: BotTrackedWorkerListResult },
  loopRunsList: { input: BotLoopRunListInput, output: BotLoopRunListResult },
  usageRecord: { input: BotUsageRecordInput, output: BotUsageRecordResult },
  usageList: { input: BotUsageListInput, output: BotUsageListResult },
  usageSummary: { input: BotUsageSummaryInput, output: BotUsageSummary },
  subscribe: { input: Schema.Struct({}), output: BotPlatformPushEvent },
} as const;
