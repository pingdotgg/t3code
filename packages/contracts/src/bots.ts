import * as Schema from "effect/Schema";

import {
  BotId,
  ForwardCompatibleArray,
  IsoDateTime,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { McpServerName } from "./agentTools.ts";
import { BrowserProfileId } from "./browserProfile.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "./orchestrationV2.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export { BotId };

export const BotKind = Schema.Literals(["personal", "team"]);
export type BotKind = typeof BotKind.Type;

export const BOT_AVATAR_IDS = [
  "pip",
  "ember",
  "moss",
  "nova",
  "bolt",
  "coral",
  "frost",
  "terry",
] as const;

export const BotAvatarId = Schema.Literals(BOT_AVATAR_IDS);
export type BotAvatarId = typeof BotAvatarId.Type;

export const BotAvatarColor = Schema.Literals([
  "rose",
  "peach",
  "honey",
  "lime",
  "mint",
  "aqua",
  "sky",
  "iris",
  "lilac",
  "pink",
]);
export type BotAvatarColor = typeof BotAvatarColor.Type;

/** An open-ended blob character id; clients fall back to `avatar` for ids they don't know. */
export const BotAvatarCharacter = Schema.String.check(
  Schema.isMaxLength(32),
  Schema.isPattern(/^[a-z0-9-]+$/),
);
export type BotAvatarCharacter = typeof BotAvatarCharacter.Type;

/** Where a wake came from, and where replies and approvals go. `t3` is T3 Code's own UI. */
export const BotChannelId = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
export type BotChannelId = typeof BotChannelId.Type;
export const BOT_T3_CHANNEL: BotChannelId = "t3";

const ToolGlob = TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
  description:
    "A tool name, with * matching any run of characters. Built-in tools by bare name (Read, Bash); MCP tools as mcp__<server>__<tool>.",
});

/**
 * How a Personal bot uses its owner's MCP gateway (Settings → MCP servers): `inherit` attaches every
 * enabled server, later ones too, minus `exclude`. They act with the owner's credentials, so only
 * owner-started turns and routines get them unless `shareWithOthers`. Deny globs still win.
 */
export const BotOwnerGateway = Schema.Struct({
  inherit: Schema.Boolean,
  exclude: Schema.Array(TrimmedNonEmptyString),
  shareWithOthers: Schema.Boolean,
  /** The owner turned down the one-time offer to turn `inherit` on for a bot made before it. */
  offerDismissed: Schema.optionalKey(Schema.Boolean),
});
export type BotOwnerGateway = typeof BotOwnerGateway.Type;

/** What a new bot gets: the gateway, for the owner's own turns and routines. */
export const DEFAULT_BOT_OWNER_GATEWAY: BotOwnerGateway = {
  inherit: true,
  exclude: [],
  shareWithOthers: false,
};

/**
 * A bot made before the setting existed stores no `ownerGateway`. It keeps what it had: only its
 * own `mcpServers`. Its owner is offered `DEFAULT_BOT_OWNER_GATEWAY` once (`Bot.ownerGatewayOffer`).
 */
export const LEGACY_BOT_OWNER_GATEWAY: BotOwnerGateway = {
  inherit: false,
  exclude: [],
  shareWithOthers: false,
};

/**
 * Whether a Personal bot may change The Hub's settings, connections, bots and keybindings for its
 * owner, on the owner's own turns and routines only. Every change is audited and can be undone.
 */
export const BotConfigureTruHub = Schema.Struct({
  enabled: Schema.Boolean,
  /** The owner turned down the one-time offer to turn it on for a bot made before it. */
  offerDismissed: Schema.optionalKey(Schema.Boolean),
});
export type BotConfigureTruHub = typeof BotConfigureTruHub.Type;

/** What a new bot gets. */
export const DEFAULT_BOT_CONFIGURE_TRUHUB: BotConfigureTruHub = { enabled: true };

/**
 * A bot made before the ability existed stores no `configureTruHub` and keeps none. Its owner is
 * offered `DEFAULT_BOT_CONFIGURE_TRUHUB` once (`Bot.configureTruHubOffer`).
 */
export const LEGACY_BOT_CONFIGURE_TRUHUB: BotConfigureTruHub = { enabled: false };

/**
 * The allow glob that means full access: every tool a normal thread has, in turns its owner
 * started and its routines. Anyone else's turn gets the policy's other allow globs, or
 * `BOT_SHARED_ALLOW_GLOBS` when there are none. Deny globs, the hard nos and the tools no bot may
 * call still apply.
 */
export const BOT_FULL_ACCESS_GLOB = "*";

/** What a new bot may use: full access, which its owner is encouraged to narrow. */
export const DEFAULT_BOT_ALLOW_GLOBS: ReadonlyArray<string> = [BOT_FULL_ACCESS_GLOB];

/**
 * What a new bot got before full access became the default, and what a full-access bot gives a
 * turn its owner didn't start: files, its browser, its routines and its helper bots, but no shell.
 */
export const BOT_SHARED_ALLOW_GLOBS: ReadonlyArray<string> = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "mcp__t3-code__preview_*",
  "mcp__t3-code__orchestrator_capabilities",
  "mcp__t3-code__delegate_task",
  "mcp__t3-code__task_status",
  "mcp__t3-code__task_cancel",
  "mcp__t3-code__t3_bot_list",
  "mcp__t3-code__t3_bot_create",
  "mcp__t3-code__t3_bot_message",
  "mcp__t3-code__bot_routines",
];

/**
 * How a bot stands with the full-access default: made with it (`not-offered`), or its owner's
 * answer to the one-time offer. Left out only on bots made before it, which are offered it once.
 */
export const BotFullAccessOffer = Schema.Literals(["not-offered", "accepted", "dismissed"]);
export type BotFullAccessOffer = typeof BotFullAccessOffer.Type;

/**
 * What a bot's turns may use. A tool runs only when an `allow` glob matches it and no `deny` glob
 * does; `BOT_FULL_ACCESS_GLOB` matches every tool. MCP servers outside `mcpServers`, and outside
 * the owner's gateway when `ownerGateway` inherits it, are not attached at all.
 */
export const BotToolPolicy = Schema.Struct({
  mcpServers: Schema.Array(TrimmedNonEmptyString),
  allow: Schema.Array(ToolGlob),
  deny: Schema.Array(ToolGlob),
  /** Left out only on bots made before it existed, which means `LEGACY_BOT_OWNER_GATEWAY`. */
  ownerGateway: Schema.optionalKey(BotOwnerGateway),
  /** Stamped by the server; a save that leaves it out keeps the stored value. */
  fullAccessOffer: Schema.optionalKey(BotFullAccessOffer),
  /** Left out only on bots made before it existed, which means `LEGACY_BOT_CONFIGURE_TRUHUB`. */
  configureTruHub: Schema.optionalKey(BotConfigureTruHub),
});
export type BotToolPolicy = typeof BotToolPolicy.Type;

/** What wakes the bot. Routines are scheduled tasks the bot owns. */
export const BotWake = Schema.Struct({
  mentions: Schema.Boolean,
  directMessages: Schema.Boolean,
  routines: Schema.Boolean,
});
export type BotWake = typeof BotWake.Type;

/** The person a turn acts for, as the channel adapter verified them. */
export const BotAsker = Schema.Struct({
  channel: BotChannelId,
  id: TrimmedNonEmptyString,
  /** Set by Team Relay only after verifying the DM sender against the host's identity. */
  verifiedOwnerDm: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Set by the channel adapter when the upstream identity service reports guest (`true`) vs
   * internal org-member (`false`) status. Omitted when unavailable.
   */
  guest: Schema.optionalKey(Schema.Boolean),
  /**
   * Set by the server on a bot-channel asker only: the sending bot is a personal bot of the same
   * owner, and the turn it sent from was started by the owner, directly or through such bots.
   * Never read from message text.
   */
  ownerRooted: Schema.optionalKey(Schema.Literal(true)),
  /** Set by the server on a turn a routine or proactive check started rather than the owner. */
  automated: Schema.optionalKey(Schema.Literal(true)),
  /**
   * Set by the server only, when a team bot's access list names this verified asker as an
   * operator, or they are the bot's owner over Team Relay. Never read from a channel's input.
   */
  operator: Schema.optionalKey(Schema.Literal(true)),
  email: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: TrimmedNonEmptyString,
});
export type BotAsker = typeof BotAsker.Type;

const GatewayUrl = TrimmedNonEmptyString.check(
  Schema.isMaxLength(2_000),
  Schema.isPattern(/^https?:\/\/\S+$/),
);

/** An extra form field sent with every token exchange, such as `audience` or `resource`. */
export const BotGatewayParam = Schema.Struct({
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
  value: Schema.String.check(Schema.isMaxLength(2_000)),
});
export type BotGatewayParam = typeof BotGatewayParam.Type;

/**
 * An MCP server the bot reaches as itself, on behalf of whoever asked. Each turn exchanges the
 * bot's client credentials for a short-lived token whose subject is the asker (RFC 8693), and
 * the turn gets this server with that token alone; nobody's own credentials are ever used.
 * The gateway's tools still need an `allow` glob, as `mcp__<name>__<tool>`.
 */
export const BotGatewaySettings = Schema.Struct({
  name: McpServerName,
  mcpUrl: GatewayUrl,
  tokenUrl: GatewayUrl,
  clientId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  /** How the asker is named in `subject_token`; the token is their email. */
  subjectTokenType: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  extraParams: Schema.Array(BotGatewayParam),
  /** Who T3 Code's own user is at the gateway; turns asked from T3 Code act for this email. */
  ownerEmail: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(320))),
});
export type BotGatewaySettings = typeof BotGatewaySettings.Type;

export const BotGateway = Schema.Struct({
  ...BotGatewaySettings.fields,
  /** Whether a client secret is stored. The secret itself never leaves the server. */
  clientSecretSet: Schema.Boolean,
});
export type BotGateway = typeof BotGateway.Type;

/** A gateway as the editor saves it: `clientSecret` is write-only and left out keeps the stored one. */
export const BotGatewayInput = Schema.Struct({
  ...BotGatewaySettings.fields,
  clientSecret: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1_000))),
});
export type BotGatewayInput = typeof BotGatewayInput.Type;

const BOT_INSTRUCTIONS_MAX_LENGTH = 20_000;

/** `user` gets the rules for anyone but the owner; `operator` gets the owner's, per turn. */
export const BotAccessLevel = Schema.Literals(["user", "operator"]);
export type BotAccessLevel = typeof BotAccessLevel.Type;

export const BotAccessPerson = Schema.Struct({
  /** Their Team Relay person id, as Messaging contacts give it. */
  personId: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  displayName: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  level: BotAccessLevel,
});
export type BotAccessPerson = typeof BotAccessPerson.Type;

export const BOT_ACCESS_MAX_PEOPLE = 100;

/**
 * How long an operator's answer lets their further writes on a team bot run without asking.
 * `once` covers only the write asked about; `end-of-day` ends at midnight on the bot's host.
 */
export const BOT_WRITE_WINDOW_CHOICES = ["once", "15m", "1h", "4h", "end-of-day"] as const;
export const BotWriteWindowChoice = Schema.Literals(BOT_WRITE_WINDOW_CHOICES);
export type BotWriteWindowChoice = typeof BotWriteWindowChoice.Type;

/** The longest window a team bot's owner lets operators open; `once` offers no window at all. */
export const BotMaxWriteWindow = BotWriteWindowChoice;
export type BotMaxWriteWindow = typeof BotMaxWriteWindow.Type;
export const DEFAULT_BOT_MAX_WRITE_WINDOW: BotMaxWriteWindow = "4h";

/**
 * Who a team bot serves. `everyone` is any org member; `listed` is only `people`, and the owner.
 * Everyone but the owner is asked before each write; `maxWriteWindow` caps how long an operator's
 * answer may cover their further writes (left out means `DEFAULT_BOT_MAX_WRITE_WINDOW`).
 */
export const BotAccess = Schema.Struct({
  mode: Schema.Literals(["everyone", "listed"]),
  people: Schema.Array(BotAccessPerson).check(Schema.isMaxLength(BOT_ACCESS_MAX_PEOPLE)),
  maxWriteWindow: Schema.optionalKey(BotMaxWriteWindow),
});
export type BotAccess = typeof BotAccess.Type;

export const DEFAULT_BOT_ACCESS: BotAccess = {
  mode: "everyone",
  people: [],
};

/** An open write window: one operator's writes on one bot run without asking until `expiresAt`. */
export const BotWriteGrant = Schema.Struct({
  id: TrimmedNonEmptyString,
  botId: BotId,
  personId: TrimmedNonEmptyString,
  displayName: TrimmedNonEmptyString,
  choice: BotWriteWindowChoice,
  grantedAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type BotWriteGrant = typeof BotWriteGrant.Type;

export const BotWriteGrantsInput = Schema.Struct({ botId: BotId });
export type BotWriteGrantsInput = typeof BotWriteGrantsInput.Type;

export const BotWriteGrantsResult = Schema.Struct({
  grants: Schema.Array(BotWriteGrant),
});
export type BotWriteGrantsResult = typeof BotWriteGrantsResult.Type;

export const BotEndWriteGrantInput = Schema.Struct({
  botId: BotId,
  grantId: TrimmedNonEmptyString,
});
export type BotEndWriteGrantInput = typeof BotEndWriteGrantInput.Type;

export const BOT_FALLBACK_MODEL_SELECTIONS_MAX = 8;
export const BotFallbackModelSelections = Schema.Array(ModelSelection).check(
  Schema.isMaxLength(BOT_FALLBACK_MODEL_SELECTIONS_MAX),
);
export type BotFallbackModelSelections = typeof BotFallbackModelSelections.Type;

export const Bot = Schema.Struct({
  id: BotId,
  name: TrimmedNonEmptyString,
  kind: BotKind,
  /** Omitted appearance fields default deterministically from the bot id. */
  avatar: Schema.optionalKey(BotAvatarId),
  avatarColor: Schema.optionalKey(BotAvatarColor),
  avatarCharacter: Schema.optionalKey(BotAvatarCharacter),
  owner: TrimmedNonEmptyString,
  instructions: Schema.String.check(Schema.isMaxLength(BOT_INSTRUCTIONS_MAX_LENGTH)),
  /** Bumped whenever the instructions or tool policy change. */
  rulesRev: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  modelSelection: ModelSelection,
  /**
   * Ordered providers to fail over to when the current one hits a limit. Left out means every
   * other enabled provider instance, in settings order, on its default model.
   */
  fallbackModelSelections: Schema.optionalKey(BotFallbackModelSelections),
  runtimeMode: RuntimeMode,
  projectId: ProjectId,
  workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy,
  toolPolicy: BotToolPolicy,
  gateway: Schema.optionalKey(BotGateway),
  /** Team bots only; left out means `DEFAULT_BOT_ACCESS`. */
  access: Schema.optionalKey(BotAccess),
  /**
   * Set by the server for a Personal bot made before `toolPolicy.ownerGateway` existed: its owner
   * may turn the gateway on, or turn the offer down, once (`bots.answerOwnerGatewayOffer`).
   */
  ownerGatewayOffer: Schema.optionalKey(Schema.Boolean),
  /**
   * Set by the server for a bot made before full access became the default, whose owner hasn't
   * answered: they may give it full access, or turn the offer down, once
   * (`bots.answerFullAccessOffer`).
   */
  fullAccessOffer: Schema.optionalKey(Schema.Boolean),
  /**
   * Set by the server for a Personal bot made before `toolPolicy.configureTruHub` existed: its owner
   * may turn it on, or turn the offer down, once (`bots.answerConfigureTruHubOffer`).
   */
  configureTruHubOffer: Schema.optionalKey(Schema.Boolean),
  wake: BotWake,
  enabled: Schema.Boolean,
  /** Most recent T3 Code conversation thread with this bot, if one exists. */
  latestThreadId: Schema.optionalKey(ThreadId),
  /** Dedicated brain workspace directory on the host for this bot's notes, memories, and journal. */
  brainPath: Schema.optionalKey(TrimmedNonEmptyString),
  /** Dedicated persistent Browser panel profile id owned by this bot. */
  browserProfileId: Schema.optionalKey(BrowserProfileId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type Bot = typeof Bot.Type;

export const BotListInput = Schema.Struct({});
export type BotListInput = typeof BotListInput.Type;

export const BotListResult = Schema.Struct({ bots: ForwardCompatibleArray(Bot) });
export type BotListResult = typeof BotListResult.Type;

export const BotUpsertInput = Schema.Struct({
  id: Schema.optional(BotId),
  name: TrimmedNonEmptyString,
  kind: BotKind,
  avatar: Bot.fields.avatar,
  /** Null restores the automatic color. Omission preserves the stored choice. */
  avatarColor: Schema.optionalKey(Schema.NullOr(BotAvatarColor)),
  /** Null clears the character. Omission preserves the stored choice. */
  avatarCharacter: Schema.optionalKey(Schema.NullOr(BotAvatarCharacter)),
  instructions: Bot.fields.instructions,
  modelSelection: ModelSelection,
  /** Null restores the automatic fallback order. Omission preserves the stored list. */
  fallbackModelSelections: Schema.optionalKey(Schema.NullOr(BotFallbackModelSelections)),
  /** The mode bot turns run in, still capped by the managed policy and the provider's supported modes. */
  runtimeMode: RuntimeMode,
  /** Omit to automatically provision this bot's dedicated brain folder under T3's managed bots root. */
  projectId: Schema.optional(ProjectId),
  workspaceStrategy: Schema.optional(OrchestrationV2ThreadLaunchWorkspaceStrategy),
  toolPolicy: BotToolPolicy,
  /** Null removes the gateway and its stored secret; left out keeps the stored one. */
  gateway: Schema.optionalKey(Schema.NullOr(BotGatewayInput)),
  /** Team bots only. Left out keeps the stored access. */
  access: Schema.optionalKey(BotAccess),
  wake: BotWake,
  enabled: Schema.Boolean,
});
export type BotUpsertInput = typeof BotUpsertInput.Type;

export const BotSetEnabledInput = Schema.Struct({ id: BotId, enabled: Schema.Boolean });
export type BotSetEnabledInput = typeof BotSetEnabledInput.Type;

/** The owner's answer to `Bot.ownerGatewayOffer`; either one ends the offer for that bot. */
export const BotAnswerOwnerGatewayOfferInput = Schema.Struct({
  id: BotId,
  accept: Schema.Boolean,
});
export type BotAnswerOwnerGatewayOfferInput = typeof BotAnswerOwnerGatewayOfferInput.Type;

/** The owner's answer to `Bot.fullAccessOffer`; either one ends the offer for that bot. */
export const BotAnswerFullAccessOfferInput = Schema.Struct({
  id: BotId,
  accept: Schema.Boolean,
});
export type BotAnswerFullAccessOfferInput = typeof BotAnswerFullAccessOfferInput.Type;

/** The owner's answer to `Bot.configureTruHubOffer`; either one ends the offer for that bot. */
export const BotAnswerConfigureTruHubOfferInput = Schema.Struct({
  id: BotId,
  accept: Schema.Boolean,
});
export type BotAnswerConfigureTruHubOfferInput = typeof BotAnswerConfigureTruHubOfferInput.Type;

export const BotDeleteInput = Schema.Struct({ id: BotId });
export type BotDeleteInput = typeof BotDeleteInput.Type;

export const BotMutationResult = Schema.Struct({ bot: Bot });
export type BotMutationResult = typeof BotMutationResult.Type;

export const BotDeleteResult = Schema.Struct({ id: BotId });
export type BotDeleteResult = typeof BotDeleteResult.Type;

/** A wake from T3 Code's own UI. The asker is the signed-in user; other channels wake on the server. */
export const BotMessageInput = Schema.Struct({
  botId: BotId,
  text: TrimmedNonEmptyString,
  /** Continue this conversation; omitted starts a new one. */
  conversationKey: Schema.optional(TrimmedNonEmptyString),
});
export type BotMessageInput = typeof BotMessageInput.Type;

export const BotWakeResult = Schema.Struct({
  threadId: ThreadId,
  conversationKey: TrimmedNonEmptyString,
});
export type BotWakeResult = typeof BotWakeResult.Type;

/** Who paused a routine or bot. */
export const RoutinePauseBy = Schema.Literals(["person", "bot", "system"]);
export type RoutinePauseBy = typeof RoutinePauseBy.Type;

/** Every reason the system pauses on its own; a system pause always names one. */
export const RoutineSystemPauseReason = Schema.Literals([
  "budget",
  "auth_failed",
  "repeated_failures",
  "loop_guard",
  "owner_disabled",
]);
export type RoutineSystemPauseReason = typeof RoutineSystemPauseReason.Type;

export const RoutinePauseRecord = Schema.Struct({
  by: RoutinePauseBy,
  /** A system reason, or a person's or bot's own words. */
  reason: Schema.String.check(Schema.isMaxLength(500)),
  detail: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  at: IsoDateTime,
  /** A pause that lifts on its own, such as a spent daily budget. */
  until: Schema.optionalKey(IsoDateTime),
});
export type RoutinePauseRecord = typeof RoutinePauseRecord.Type;

export const RoutineHealth = Schema.Literals(["ok", "degraded", "failing", "auth_failed"]);
export type RoutineHealth = typeof RoutineHealth.Type;

export const RoutineRunStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "stopped_cost_cap",
  "skipped",
]);
export type RoutineRunStatus = typeof RoutineRunStatus.Type;

/** One routine run, its estimated cost and who it ran for. Never holds message text. */
export const RoutineRun = Schema.Struct({
  taskId: ScheduledTaskId,
  botId: BotId,
  threadId: Schema.NullOr(ThreadId),
  asker: Schema.String,
  status: Schema.Union([RoutineRunStatus, Schema.String]),
  startedAt: IsoDateTime,
  finishedAt: Schema.NullOr(IsoDateTime),
  /** Estimated from the provider's reported tokens; `costPriced` is false when no rate was known. */
  costUsd: Schema.Number,
  costPriced: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
export type RoutineRun = typeof RoutineRun.Type;

const UsdAmount = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

/** Limits on a bot's routines. Null budgets mean no limit. */
export const BotRoutineLimits = Schema.Struct({
  dailyBudgetUsd: Schema.NullOr(UsdAmount),
  /** The cap for a run whose routine sets none. */
  runCostCapUsd: Schema.NullOr(UsdAmount),
  /** Set by an Admin; null uses the server default. */
  routineCapOverride: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type BotRoutineLimits = typeof BotRoutineLimits.Type;

export const BotRoutineAlert = Schema.Struct({
  id: Schema.Int,
  at: IsoDateTime,
  taskId: Schema.NullOr(ScheduledTaskId),
  kind: Schema.String,
  message: Schema.String,
});
export type BotRoutineAlert = typeof BotRoutineAlert.Type;

export const BotRoutineSummary = Schema.Struct({
  taskId: ScheduledTaskId,
  title: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  health: RoutineHealth,
  pause: Schema.NullOr(RoutinePauseRecord),
  spentTodayUsd: Schema.Number,
  lastRun: Schema.NullOr(RoutineRun),
});
export type BotRoutineSummary = typeof BotRoutineSummary.Type;

export const BotRoutinesOverview = Schema.Struct({
  botId: BotId,
  limits: BotRoutineLimits,
  /** The cap in force: the Admin override, else the default. */
  routineCap: Schema.Int,
  health: RoutineHealth,
  pause: Schema.NullOr(RoutinePauseRecord),
  spentTodayUsd: Schema.Number,
  ownerDailyBudgetUsd: Schema.NullOr(UsdAmount),
  ownerSpentTodayUsd: Schema.Number,
  routines: ForwardCompatibleArray(BotRoutineSummary),
  alerts: ForwardCompatibleArray(BotRoutineAlert),
});
export type BotRoutinesOverview = typeof BotRoutinesOverview.Type;

export const BotRoutinesOverviewInput = Schema.Struct({ botId: BotId });
export type BotRoutinesOverviewInput = typeof BotRoutinesOverviewInput.Type;

export const BotSetRoutineLimitsInput = Schema.Struct({
  botId: BotId,
  dailyBudgetUsd: Schema.NullOr(UsdAmount),
  runCostCapUsd: Schema.NullOr(UsdAmount),
  /** The owner's budget across all their bots. Omitted keeps it. */
  ownerDailyBudgetUsd: Schema.optionalKey(Schema.NullOr(UsdAmount)),
});
export type BotSetRoutineLimitsInput = typeof BotSetRoutineLimitsInput.Type;

/** An Admin's override of how many routines a bot may own; null returns it to the default. */
export const BotSetRoutineCapInput = Schema.Struct({
  botId: BotId,
  routineCapOverride: BotRoutineLimits.fields.routineCapOverride,
});
export type BotSetRoutineCapInput = typeof BotSetRoutineCapInput.Type;

export const BotBrainFileTier = Schema.Literals(["core", "notes", "journal", "scratch"]);
export type BotBrainFileTier = typeof BotBrainFileTier.Type;

export const BotBrainFileEntry = Schema.Struct({
  /** Relative POSIX path inside the bot's brain folder (e.g. `MEMORY.md`, `notes/plan.md`). */
  path: TrimmedNonEmptyString,
  tier: BotBrainFileTier,
  /** True when the server automatically injects this file into every turn's prompt context. */
  alwaysInContext: Schema.Boolean,
  sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: IsoDateTime,
});
export type BotBrainFileEntry = typeof BotBrainFileEntry.Type;

export const BotBrainFilesInput = Schema.Struct({ botId: BotId });
export type BotBrainFilesInput = typeof BotBrainFilesInput.Type;

export const BotBrainFilesResult = Schema.Struct({
  botId: BotId,
  brainPath: Schema.NullOr(TrimmedNonEmptyString),
  /** Maximum UTF-8 bytes of core memory injected automatically into each turn's prompt. */
  coreMemoryMaxBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  files: ForwardCompatibleArray(BotBrainFileEntry),
});
export type BotBrainFilesResult = typeof BotBrainFilesResult.Type;

export const BotBrainFileReadInput = Schema.Struct({
  botId: BotId,
  path: TrimmedNonEmptyString,
});
export type BotBrainFileReadInput = typeof BotBrainFileReadInput.Type;

export const BotBrainFileReadResult = Schema.Struct({
  botId: BotId,
  path: TrimmedNonEmptyString,
  tier: BotBrainFileTier,
  alwaysInContext: Schema.Boolean,
  content: Schema.String,
  sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: IsoDateTime,
});
export type BotBrainFileReadResult = typeof BotBrainFileReadResult.Type;

export const BotBrainFileWriteInput = Schema.Struct({
  botId: BotId,
  path: TrimmedNonEmptyString,
  content: Schema.String.check(Schema.isMaxLength(200_000)),
});
export type BotBrainFileWriteInput = typeof BotBrainFileWriteInput.Type;

export const BotBrainFileWriteResult = Schema.Struct({
  botId: BotId,
  path: TrimmedNonEmptyString,
  sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  updatedAt: IsoDateTime,
});
export type BotBrainFileWriteResult = typeof BotBrainFileWriteResult.Type;

/** What a `bot_audit` row records. Older and newer servers may write kinds not listed here. */
export const BotAuditKind = Schema.Union([
  Schema.Literals([
    "wake",
    "tool",
    "approval",
    "admin",
    "reply",
    "gateway",
    "kill_switch",
    "gate",
    "config",
  ]),
  Schema.String,
]);
export type BotAuditKind = typeof BotAuditKind.Type;

/** One `bot_audit` row. Holds no message text and no email. */
export const BotAuditEntry = Schema.Struct({
  id: Schema.Int,
  at: IsoDateTime,
  botId: BotId,
  /** `<channel>:<id>` of the person the turn acted for; null for the owner's own changes. */
  asker: Schema.NullOr(Schema.String),
  channel: Schema.NullOr(Schema.String),
  kind: BotAuditKind,
  /** What was acted on, such as `thread:<id>` or `gateway:<name>`. */
  subject: Schema.String,
  outcome: Schema.String,
  /** The event or message that caused it, when there is one. */
  ref: Schema.NullOr(Schema.String),
});
export type BotAuditEntry = typeof BotAuditEntry.Type;

export const BotAuditListInput = Schema.Struct({
  botId: BotId,
  /** Entries with a smaller `id`; omitted gives the newest page. */
  before: Schema.optionalKey(Schema.Int),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type BotAuditListInput = typeof BotAuditListInput.Type;

export const BotAuditListResult = Schema.Struct({
  entries: ForwardCompatibleArray(BotAuditEntry),
  hasMore: Schema.Boolean,
});
export type BotAuditListResult = typeof BotAuditListResult.Type;

/** What a bot changed in The Hub for its owner. */
export const BotConfigArea = Schema.Literals([
  "settings",
  "mcp-server",
  "connection",
  "bot",
  "keybinding",
  "environment-link",
]);
export type BotConfigArea = typeof BotConfigArea.Type;

/** Undoes one change a bot made, through the same path the change took. */
export const BotUndoConfigChangeInput = Schema.Struct({
  botId: BotId,
  changeId: TrimmedNonEmptyString,
});
export type BotUndoConfigChangeInput = typeof BotUndoConfigChangeInput.Type;

export const BotUndoConfigChangeResult = Schema.Struct({
  changeId: TrimmedNonEmptyString,
  /** What could not be put back, such as a secret value the change replaced. */
  notRestored: Schema.Array(Schema.String),
});
export type BotUndoConfigChangeResult = typeof BotUndoConfigChangeResult.Type;

/**
 * Stops a bot everywhere at once: disables it, pauses its routines, revokes its Slack token and
 * disables its TruSphere client. Turning the bot back on is `BotSetEnabledInput`; Slack needs a
 * fresh install. A drill is recorded as one in the audit log.
 */
export const BotKillSwitchInput = Schema.Struct({
  botId: BotId,
  reason: TrimmedNonEmptyString.check(Schema.isMaxLength(500)),
  drill: Schema.optionalKey(Schema.Boolean),
});
export type BotKillSwitchInput = typeof BotKillSwitchInput.Type;

/** `not-applicable` when the bot has nothing there, such as no Slack app. */
export const BotKillSwitchStepOutcome = Schema.Literals(["done", "not-applicable", "failed"]);
export type BotKillSwitchStepOutcome = typeof BotKillSwitchStepOutcome.Type;

export const BotKillSwitchStep = Schema.Struct({
  outcome: BotKillSwitchStepOutcome,
  detail: Schema.optionalKey(Schema.String),
});
export type BotKillSwitchStep = typeof BotKillSwitchStep.Type;

export const BOT_KILL_SWITCH_SYSTEMS = [
  "worker",
  "slack",
  "trusphereClient",
  "lendingAndGrants",
  "externalKeys",
  "gcpComputer",
  "activeCodingRuns",
] as const;

/** One system's cleanup after a kill switch; a `failed` one shows a retry. */
export const BotKillSwitchSystem = Schema.Struct({
  status: Schema.Literals(["pending", "confirmed", "failed", "not_applicable"]),
  detail: Schema.optionalKey(Schema.String),
  retryable: Schema.optionalKey(Schema.Boolean),
});
export type BotKillSwitchSystem = typeof BotKillSwitchSystem.Type;

export const BotKillSwitchResult = Schema.Struct({
  botId: BotId,
  /** The `bot_audit` row recording the whole switch. */
  auditId: Schema.Int,
  at: IsoDateTime,
  drill: Schema.Boolean,
  botDisabled: BotKillSwitchStep,
  routinesPaused: BotKillSwitchStep,
  slackRevoked: BotKillSwitchStep,
  trusphereDisabled: BotKillSwitchStep,
  /** When new work was refused, before any cleanup ran. */
  newWorkDeniedAt: Schema.optionalKey(IsoDateTime),
  /** Cleanup per system, retried until each is confirmed; older servers send only the steps above. */
  /** Keyed by `BOT_KILL_SWITCH_SYSTEMS`; a key a client doesn't know is a system to show as-is. */
  systems: Schema.optionalKey(Schema.Record(Schema.String, BotKillSwitchSystem)),
});
export type BotKillSwitchResult = typeof BotKillSwitchResult.Type;

export const BotErrorReason = Schema.Literals([
  "disabled-in-settings",
  "not-found",
  "bot-disabled",
  "provider-cannot-enforce-tool-policy",
  "invalid",
  "failed",
  "routine-cap-reached",
  "not-allowed",
]);
export type BotErrorReason = typeof BotErrorReason.Type;

export class BotError extends Schema.TaggedError<BotError>()("BotError", {
  reason: BotErrorReason,
  message: Schema.String,
  botId: Schema.optional(BotId),
  cause: Schema.optional(Schema.Defect()),
}) {}
