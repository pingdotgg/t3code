import {
  BOT_T3_CHANNEL,
  Bot,
  BotAccess,
  BotAsker,
  BotError,
  BotGatewaySettings,
  type BotKind,
  type BotBrainFileReadInput,
  type BotBrainFileReadResult,
  type BotBrainFilesInput,
  type BotBrainFilesResult,
  type BotBrainFileWriteInput,
  type BotBrainFileWriteResult,
  type BotChannelId,
  type BotDeleteInput,
  type BotDeleteResult,
  type BotErrorReason,
  type BotListResult,
  type BotMessageInput,
  type BotMutationResult,
  type BotSetEnabledInput,
  type BotAnswerFullAccessOfferInput,
  type BotAnswerOwnerGatewayOfferInput,
  type BotAnswerConfigureTruHubOfferInput,
  BOT_FULL_ACCESS_GLOB,
  type BotOwnerGateway,
  type BotToolPolicy,
  DEFAULT_BOT_CONFIGURE_TRUHUB,
  DEFAULT_BOT_OWNER_GATEWAY,
  LEGACY_BOT_CONFIGURE_TRUHUB,
  LEGACY_BOT_OWNER_GATEWAY,
  type BotUpsertInput,
  type BotWakeResult,
  type BotEndWriteGrantInput,
  type BotWriteGrantsInput,
  type BotWriteGrantsResult,
  type BotWriteWindowChoice,
} from "@t3tools/contracts/bots";
import {
  BotBehaviours,
  type BotRunProactiveInput,
  type BotRunProactiveResult,
} from "@t3tools/contracts/botSkills";
import {
  BotId,
  CommandId,
  MessageId,
  ThreadId,
  type RunId,
  type RuntimeRequestId,
} from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import { type ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { parseSilentRoutineReply } from "../scheduledTasks/ScheduledTaskService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { scrubSecretsText } from "@t3tools/shared/telemetryScrub";
import * as BotAccessList from "./BotAccess.ts";
import * as BotActivity from "./BotActivity.ts";
import * as BotBehaviourRunner from "./BotBehaviourRunner.ts";
import { extractBotRunReply } from "./botReply.ts";
import * as BotChannel from "./BotChannel.ts";
import * as BotGateway from "./BotGateway.ts";
import * as BotSecretUse from "./BotSecretUse.ts";
import { recordBotSwitch } from "./BotRoutines.ts";
import * as BotThreads from "./BotThreads.ts";
import { pastedSecretNotice, removePastedSecrets } from "./pastedSecrets.ts";
import * as BotWorkspace from "./BotWorkspace.ts";
import * as BotWriteWindows from "./BotWriteWindows.ts";
import { BOT_HARD_NO_CODE, supportsBotToolPolicy } from "./toolPolicy.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { latestRootProviderFailure } from "@t3tools/shared/orchestrationV2ThreadError";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import {
  allBlockedNotice,
  botFailoverChain,
  chooseFailover,
  chooseSwitchBack,
  failoverContinuationText,
  failoverNotice,
  providerBlocksFromRuns,
  providerLimitFromFailure,
  switchBackNotice,
} from "../provider/ProviderFailover.ts";
import { listFailoverInstances } from "../provider/providerFailoverInstances.ts";

/** No answer from the asker in this long is No. */
const BOT_APPROVAL_TIMEOUT = Duration.minutes(10);

const ACTIVE_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const AUDITED_TOOL_ITEMS = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
]);

const APPROVAL_SUMMARY_MAX_CHARS = 200;
// JSON arguments named like a credential lose their value before the general scrub.
const CREDENTIAL_ARGUMENT =
  /("[^"\n]*(?:token|secret|password|passwd|key|auth|credential|cookie|session)[^"\n]*"\s*:\s*)"(?:[^"\\\n]|\\.)*"/giu;

/**
 * The approval card's text (`approval_request.prompt`, what T3's UI shows) for a chat others read:
 * led by the tool's name, one line, anything secret-shaped scrubbed, cut short.
 */
function approvalSummary(
  prompt: string | undefined,
  toolName: string | undefined,
): string | undefined {
  const text = prompt?.replaceAll(/\s+/gu, " ").trim() ?? "";
  const named =
    toolName === undefined || text.startsWith(toolName)
      ? text
      : text === ""
        ? toolName
        : `${toolName}: ${text}`;
  if (named === "") return undefined;
  const scrubbed = scrubSecretsText(
    named.replaceAll(CREDENTIAL_ARGUMENT, '$1"[redacted]"'),
    APPROVAL_SUMMARY_MAX_CHARS,
  );
  return scrubbed.cut ? `${scrubbed.text}…` : scrubbed.text;
}

/** Codes a gateway, or T3's own hard-no fence, gives a tool it refuses a bot; the audit names it. */
const GATEWAY_REFUSAL_CODES = [
  BOT_HARD_NO_CODE,
  "BOT_TOOL_NOT_ALLOWED",
  // TruSphere's gateway re-reads the bot's abilities and the asker's rights on every call.
  "ABILITY_NOT_ENABLED",
  "NO_ABILITY",
  "ASKER_NOT_ALLOWED",
  "ASKER_NOT_ELIGIBLE",
] as const;

const gatewayRefusal = (output: unknown) => {
  if (output === undefined || output === null) return undefined;
  const text = typeof output === "string" ? output : JSON.stringify(output);
  return GATEWAY_REFUSAL_CODES.find((code) => text.includes(code));
};

export interface BotWakeInput {
  readonly botId: BotId;
  readonly channel: BotChannelId;
  readonly conversationKey: string;
  readonly asker: BotAsker;
  readonly text: string;
  /** The channel's id for this message; a repeat wake with it is a no-op. */
  readonly wakeId?: string;
  /** The asker's signed message, for channels that sign (Team Relay); the gateway checks it. */
  readonly wakeProof?: string;
  /** A built-in behaviour woke the bot: no person wrote in, so it is not a contact. */
  readonly origin?: "behaviour";
}

export interface BotUpsertOptions<E = never> {
  /**
   * Server-only hook run inside a new bot's short SQL transaction before commit, channel
   * notifications, and onboarding wake. Keep it to short SQL-only work (no provider or network
   * I/O). Ignored when updating an existing bot.
   */
  readonly beforeCreateCommit?: (botId: BotId) => Effect.Effect<void, E>;
}

export class BotService extends Context.Service<
  BotService,
  {
    readonly list: () => Effect.Effect<BotListResult, BotError>;
    readonly upsert: <E = never>(
      input: BotUpsertInput,
      options?: BotUpsertOptions<E>,
    ) => Effect.Effect<BotMutationResult, BotError | E>;
    /** Disabling is the kill switch: running turns stop and new wakes are refused. */
    readonly setEnabled: (input: BotSetEnabledInput) => Effect.Effect<BotMutationResult, BotError>;
    /** The owner turns the MCP gateway on for a bot made before it, or turns the offer down. */
    readonly answerOwnerGatewayOffer: (
      input: BotAnswerOwnerGatewayOfferInput,
    ) => Effect.Effect<BotMutationResult, BotError>;
    /** The owner lets a bot made before it configure The Hub, or turns the offer down for good. */
    readonly answerConfigureTruHubOffer: (
      input: BotAnswerConfigureTruHubOfferInput,
    ) => Effect.Effect<BotMutationResult, BotError>;
    /** The owner gives a bot made before the full-access default full access, or turns it down. */
    readonly answerFullAccessOffer: (
      input: BotAnswerFullAccessOfferInput,
    ) => Effect.Effect<BotMutationResult, BotError>;
    readonly delete: (input: BotDeleteInput) => Effect.Effect<BotDeleteResult, BotError>;
    readonly wake: (input: BotWakeInput) => Effect.Effect<BotWakeResult, BotError>;
    /** A wake from T3 Code's own UI, asked by the environment's owner. */
    readonly message: (input: BotMessageInput) => Effect.Effect<BotWakeResult, BotError>;
    /**
     * Wakes the main chat for the person who asked for the work in the other thread.
     */
    readonly wakeOwnerThread: (input: {
      readonly asker: BotAsker;
      readonly botId: BotId;
      readonly text: string;
      readonly wakeId: string;
    }) => Effect.Effect<BotWakeResult, BotError>;
    /** Runs the bot's proactive check now, in its proactive thread, whatever its schedule. */
    readonly runProactiveNow: (
      input: BotRunProactiveInput,
    ) => Effect.Effect<BotRunProactiveResult, BotError>;
    /**
     * An asker's Yes/No from their channel; anyone else's answer is refused. A Yes from a team
     * bot's operator may open a write window (`writeWindow`), up to the owner's cap.
     */
    readonly answerApproval: (input: {
      readonly threadId: ThreadId;
      readonly requestId: RuntimeRequestId;
      readonly asker: BotAsker;
      readonly decision: ProviderApprovalDecision;
      readonly writeWindow?: BotWriteWindowChoice;
    }) => Effect.Effect<void, BotError>;
    /** A team bot's open write windows, for its owner. */
    readonly writeGrants: (
      input: BotWriteGrantsInput,
    ) => Effect.Effect<BotWriteGrantsResult, BotError>;
    /**
     * Ends a write window now: the owner (no `asker`), or the operator holding it from their
     * channel. Their next write asks again.
     */
    readonly endWriteGrant: (
      input: BotEndWriteGrantInput & { readonly asker?: BotAsker },
    ) => Effect.Effect<BotWriteGrantsResult, BotError>;
    /** The bot's brain files, for its owner to audit; empty when it has no brain folder. */
    readonly brainFiles: (
      input: BotBrainFilesInput,
    ) => Effect.Effect<BotBrainFilesResult, BotError>;
    readonly brainFileRead: (
      input: BotBrainFileReadInput,
    ) => Effect.Effect<BotBrainFileReadResult, BotError>;
    readonly brainFileWrite: (
      input: BotBrainFileWriteInput,
    ) => Effect.Effect<BotBrainFileWriteResult, BotError>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/bots/BotService") {}

interface BotRow {
  readonly bot_id: string;
  readonly name: string;
  readonly kind: string;
  readonly avatar: string | null;
  readonly avatar_color: string | null;
  readonly avatar_character: string | null;
  readonly owner: string;
  readonly instructions: string;
  readonly rules_rev: number;
  readonly model_selection_json: string;
  readonly runtime_mode: string;
  readonly project_id: string;
  readonly workspace_strategy_json: string;
  readonly tool_policy_json: string;
  readonly wake_json: string;
  readonly enabled: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly gateway_json: string | null;
  readonly access_json: string | null;
  readonly fallback_model_selections_json: string | null;
  readonly latest_thread_id: string | null;
}

const decodeBot = Schema.decodeUnknownEffect(Bot);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeAsker = Schema.encodeSync(Schema.fromJsonString(BotAsker));
const encodeGateway = Schema.encodeUnknownEffect(Schema.fromJsonString(BotGatewaySettings));
const decodeGateway = Schema.decodeUnknownEffect(Schema.fromJsonString(BotGatewaySettings));
const encodeAccess = Schema.encodeUnknownEffect(Schema.fromJsonString(BotAccess));
const decodeAccess = Schema.decodeUnknownEffect(Schema.fromJsonString(BotAccess));
const newBotBehavioursJson = Schema.encodeSync(Schema.fromJsonString(BotBehaviours))(
  BotBehaviourRunner.NEW_BOT_BEHAVIOURS,
);
const decodeBehaviours = Schema.decodeUnknownEffect(Schema.fromJsonString(BotBehaviours));

const fail = (reason: BotErrorReason, message: string, botId?: BotId, cause?: unknown) =>
  new BotError({
    reason,
    message,
    ...(botId === undefined ? {} : { botId }),
    ...(cause === undefined ? {} : { cause }),
  });

const failed = (message: string, botId?: BotId) => (cause: unknown) =>
  fail("failed", message, botId, cause);

const askerRef = (asker: BotAsker) => `${asker.channel}:${asker.id}`;

const sameAsker = (left: BotAsker, right: BotAsker) =>
  left.channel === right.channel && left.id === right.id;

/** Owner of every bot made in this environment; channel adapters map people to it later. */
const LOCAL_OWNER = "owner";

/** A Personal bot made before `ownerGateway` existed, whose owner hasn't answered the offer. */
const offersOwnerGateway = (bot: Bot) =>
  bot.kind === "personal" && bot.toolPolicy.ownerGateway === undefined;

/** A Personal bot made before `configureTruHub` existed, whose owner hasn't answered the offer. */
const offersConfigureTruHub = (bot: Bot) =>
  bot.kind === "personal" && bot.toolPolicy.configureTruHub === undefined;

/** A bot made before full access was the default, without it, whose owner hasn't answered. */
const offersFullAccess = (bot: Bot) =>
  bot.toolPolicy.fullAccessOffer === undefined &&
  !bot.toolPolicy.allow.includes(BOT_FULL_ACCESS_GLOB);

/** How often due check-ins and proactive work are looked for; their own intervals are longer. */
const BEHAVIOUR_SWEEP_INTERVAL = Duration.minutes(5);
const ONBOARDING_CONVERSATION_KEY = "onboarding";
const ONBOARDING_WAKE_ID = "onboarding";
const ONBOARDING_PENDING_REF = "onboarding:pending";

const make = Effect.gen(function* () {
  const behaviourRunner = yield* Effect.serviceOption(BotBehaviourRunner.BotBehaviourRunner);
  const activity = yield* Effect.serviceOption(BotActivity.BotActivity);
  const serviceScope = yield* Effect.scope;
  const workspace = yield* Effect.serviceOption(BotWorkspace.BotWorkspace);
  const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const pathService = yield* Effect.serviceOption(Path.Path);
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const botThreads = yield* BotThreads.BotThreads;
  const channels = yield* BotChannel.BotChannels;
  const launcher = yield* ThreadLaunchService.ThreadLaunchService;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const random = yield* SecureRandom.SecureRandom;
  const windows = yield* BotWriteWindows.BotWriteWindows;
  const gateways = yield* BotGateway.BotGateway;
  const secretUse = yield* Effect.serviceOption(BotSecretUse.BotSecretUse);
  const eventSink = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const ids = yield* Effect.serviceOption(IdAllocator.IdAllocatorV2);
  const providerInstances = yield* Effect.serviceOption(
    ProviderInstanceRegistry.ProviderInstanceRegistry,
  );
  /** Ends the bot's use of its saved secrets; a deleted bot's are deleted too. */
  const forgetSecrets = (botId: BotId, removeStored = false) =>
    Option.isNone(secretUse) ? Effect.void : secretUse.value.forget(botId, { removeStored });
  const scheduledTimeouts = yield* Ref.make(new Set<string>());

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const uuid = random.uuidV4();

  const requireEnabledInSettings = settings.getSettings.pipe(
    Effect.mapError(failed("Could not read settings.")),
    Effect.filterOrFail(
      (current) => current.botsEnabled,
      () => fail("disabled-in-settings", "Bots are off. Turn them on in Settings → Labs."),
    ),
    Effect.asVoid,
  );

  const audit = Effect.fnUntraced(function* (row: {
    readonly botId: BotId;
    readonly kind: "wake" | "tool" | "approval" | "admin" | "reply";
    readonly subject: string;
    readonly outcome: string;
    readonly asker?: BotAsker;
    readonly ref?: string;
  }) {
    const at = yield* nowIso;
    yield* sql`
      INSERT OR IGNORE INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${at}, ${row.botId}, ${row.asker === undefined ? null : askerRef(row.asker)},
        ${row.asker?.channel ?? null}, ${row.kind}, ${row.subject}, ${row.outcome},
        ${row.ref ?? null})
    `;
  });

  /** Bot threads besides the opening one that were told about a window, so its end reaches them. */
  const windowThreads = yield* Ref.make<ReadonlyMap<string, ReadonlySet<ThreadId>>>(new Map());

  const tellWindow = (
    change: Parameters<NonNullable<BotChannel.BotChannel["writeWindowChanged"]>>[0],
  ) => {
    const channel = channels.get(change.grant.asker.channel);
    return channel?.writeWindowChanged === undefined
      ? Effect.void
      : channel
          .writeWindowChanged(change)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("telling an operator about their write window failed", { cause }),
            ),
          );
  };

  /** Ends the bot's windows that `which` picks, records each, and tells each holder. */
  const endWindows = Effect.fnUntraced(function* (
    botId: BotId,
    which: (grant: BotWriteWindows.OpenWriteGrant) => boolean,
    reason: BotWriteWindows.WriteWindowEndReason,
  ) {
    const ended = yield* windows.end(botId, which);
    yield* Effect.forEach(ended, (grant) =>
      Effect.gen(function* () {
        yield* audit({
          botId,
          kind: "approval",
          subject: `window:${grant.id}`,
          outcome: `window-ended:${reason}`,
          asker: grant.asker,
          ref: `${grant.id}:ended`,
        }).pipe(Effect.ignore);
        const others = yield* Ref.modify(windowThreads, (all) => {
          const next = new Map(all);
          next.delete(grant.id);
          return [[...(all.get(grant.id) ?? [])], next];
        });
        yield* Effect.forEach([grant.threadId, ...others], (threadId) =>
          tellWindow({ _tag: "ended", grant: { ...grant, threadId }, reason }),
        );
      }),
    );
    return ended;
  });

  // Every write a window lets run is on record, with the window and the person who asked.
  yield* windows.setAuditor(({ grant, threadId, toolName, toolUseId }) =>
    audit({
      botId: grant.botId,
      kind: "approval",
      subject: `tool:${toolName} window:${grant.id}`,
      outcome: "granted-by-window",
      asker: grant.asker,
      ref: `${grant.id}:${toolUseId}`,
    }).pipe(
      Effect.orDie,
      // The window covers the operator's other conversations with the bot too; say so there once.
      Effect.andThen(
        Ref.modify(windowThreads, (all) => {
          const told = all.get(grant.id) ?? new Set<ThreadId>();
          return threadId === grant.threadId || told.has(threadId)
            ? [false, all]
            : [true, new Map(all).set(grant.id, new Set(told).add(threadId))];
        }),
      ),
      Effect.flatMap((first) =>
        first
          ? Effect.forkIn(
              tellWindow({ _tag: "opened", grant: { ...grant, threadId } }),
              serviceScope,
            )
          : Effect.void,
      ),
      Effect.asVoid,
    ),
  );

  /** After a save: windows end for anyone the bot's list no longer makes an operator. */
  const endWindowsNoLongerAllowed = (bot: Bot) =>
    endWindows(
      bot.id,
      (grant) => !BotAccessList.mayOpenWriteWindow(bot, grant.asker),
      bot.enabled ? "no-longer-operator" : "bot-disabled",
    );

  /** Best effort: a channel that is down must not block saving or the kill switch. */
  const tellChannels = (change: Parameters<NonNullable<BotChannel.BotChannel["botChanged"]>>[0]) =>
    Effect.forEach(
      channels.all(),
      (channel) =>
        channel.botChanged === undefined
          ? Effect.void
          : channel.botChanged(change).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("telling a bot channel about a bot change failed", {
                      channel: channel.id,
                      cause,
                    }),
              ),
            ),
      { discard: true },
    );

  const isBrain = (worktreePath: string) =>
    Option.isSome(serverConfig) &&
    Option.isSome(pathService) &&
    BotWorkspace.isBrainPath(worktreePath, serverConfig.value.baseDir, pathService.value);

  const decodeRow = Effect.fnUntraced(function* (row: BotRow) {
    const workspaceStrategy = yield* decodeJson(row.workspace_strategy_json);
    const brainPath =
      typeof workspaceStrategy === "object" &&
      workspaceStrategy !== null &&
      "type" in workspaceStrategy &&
      workspaceStrategy.type === "existing_worktree" &&
      "worktreePath" in workspaceStrategy &&
      typeof workspaceStrategy.worktreePath === "string" &&
      isBrain(workspaceStrategy.worktreePath)
        ? workspaceStrategy.worktreePath
        : undefined;
    const bot = yield* decodeBot({
      id: row.bot_id,
      name: row.name,
      kind: row.kind,
      ...(row.avatar === null ? {} : { avatar: row.avatar }),
      ...(row.avatar_color === null ? {} : { avatarColor: row.avatar_color }),
      ...(row.avatar_character === null ? {} : { avatarCharacter: row.avatar_character }),
      owner: row.owner,
      instructions: row.instructions,
      rulesRev: row.rules_rev,
      modelSelection: yield* decodeJson(row.model_selection_json),
      ...(row.fallback_model_selections_json === null
        ? {}
        : { fallbackModelSelections: yield* decodeJson(row.fallback_model_selections_json) }),
      runtimeMode: row.runtime_mode,
      projectId: row.project_id,
      workspaceStrategy,
      ...(brainPath === undefined ? {} : { brainPath }),
      browserProfileId: BotWorkspace.botBrowserProfileId(BotId.make(row.bot_id)),
      toolPolicy: yield* decodeJson(row.tool_policy_json),
      ...(row.gateway_json === null
        ? {}
        : {
            gateway: {
              ...(yield* decodeGateway(row.gateway_json)),
              clientSecretSet: yield* gateways.hasClientSecret(BotId.make(row.bot_id)),
            },
          }),
      ...(row.kind === "team" && row.access_json !== null
        ? { access: yield* decodeAccess(row.access_json) }
        : {}),
      wake: yield* decodeJson(row.wake_json),
      enabled: row.enabled === 1,
      ...(row.latest_thread_id === null ? {} : { latestThreadId: row.latest_thread_id }),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
    return {
      ...bot,
      ...(offersOwnerGateway(bot) ? { ownerGatewayOffer: true } : {}),
      ...(offersFullAccess(bot) ? { fullAccessOffer: true } : {}),
      ...(offersConfigureTruHub(bot) ? { configureTruHubOffer: true } : {}),
    };
  });

  // A wake reserves its conversation before launching so the first turn is fenced. Only
  // a committed thread can be shown in the hub or receive messages for the owner.
  const ownerChats = sql`
    FROM bot_conversation c
    JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
      AND c.channel = ${BOT_T3_CHANNEL}
      AND c.conversation_key NOT LIKE 'routine:%'
      AND c.conversation_key != 'behaviour:proactive'
  `;
  const botsWithLatestChat = sql`
    SELECT bot.*, (
      SELECT c.thread_id ${ownerChats} AND c.bot_id = bot.bot_id
      ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1
    ) AS latest_thread_id FROM bot
  `;

  const findBot = Effect.fnUntraced(function* (id: BotId) {
    const rows = yield* sql<BotRow>`
      ${botsWithLatestChat}
      WHERE bot.bot_id = ${id}
    `.pipe(NodeSqliteClient.readOnly);
    return rows[0] === undefined ? undefined : yield* decodeRow(rows[0]);
  });

  const getBot = (id: BotId) =>
    findBot(id).pipe(
      Effect.mapError(failed("Could not read the bot.", id)),
      Effect.filterOrFail(
        (bot): bot is Bot => bot !== undefined,
        () => fail("not-found", "Bot not found.", id),
      ),
    );

  const conversationThreadIds = Effect.fnUntraced(function* (botId?: BotId) {
    const rows =
      botId === undefined
        ? yield* sql<{ readonly thread_id: string }>`SELECT thread_id FROM bot_conversation`
        : yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id FROM bot_conversation WHERE bot_id = ${botId}
          `;
    return rows.map((row) => ThreadId.make(row.thread_id));
  });

  const stopRunningTurns = Effect.fnUntraced(function* (botId: BotId) {
    for (const threadId of yield* conversationThreadIds(botId)) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null) continue;
      const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
      if (!runs.some((run) => ACTIVE_RUN_STATUSES.has(run.status))) continue;
      yield* engine.dispatch({
        type: "thread.stop",
        commandId: CommandId.make(`bot-stop:${botId}:${threadId}:${yield* nowIso}`),
        threadId,
        reason: "The bot was turned off.",
      });
      yield* audit({ botId, kind: "admin", subject: `thread:${threadId}`, outcome: "stopped" });
    }
  });

  /** A person's own server of the same name would otherwise answer with their credentials. */
  const requireFreeGatewayName = Effect.fnUntraced(function* (
    botId: BotId,
    name: string,
    projectId: Bot["projectId"],
  ) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings.", botId)),
    );
    const projectServers = current.projectSettingsOverrides[projectId]?.mcpServers ?? {};
    if (Object.hasOwn(current.mcpServers, name) || Object.hasOwn(projectServers, name)) {
      return yield* fail(
        "invalid",
        `An MCP server named "${name}" already exists in settings. Give the gateway another name.`,
        botId,
      );
    }
  });

  const list: BotService["Service"]["list"] = Effect.fn("BotService.list")(function* () {
    yield* requireEnabledInSettings;
    const rows = yield* sql<BotRow>`
      ${botsWithLatestChat}
      ORDER BY name, bot_id
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap(Effect.forEach(decodeRow)),
      Effect.mapError(failed("Could not read bots.")),
    );
    return { bots: rows };
  });

  const provisionBrain = Effect.fnUntraced(function* (
    botId: BotId,
    seed: { readonly name: string; readonly kind: BotKind },
    existingPath: string | undefined,
  ) {
    if (Option.isNone(workspace)) {
      return yield* fail(
        "invalid",
        "Bots without a project are not available on this environment. Choose a project.",
        botId,
      );
    }
    const brain = yield* workspace.value
      .ensureBrainFolder({
        botId,
        ...seed,
        ...(existingPath === undefined ? {} : { existingPath }),
      })
      .pipe(Effect.mapError(failed("Could not prepare the bot's brain folder.", botId)));
    return {
      projectId: brain.projectId,
      workspaceStrategy: { type: "existing_worktree" as const, worktreePath: brain.brainPath },
    };
  });

  const requireBotProvider = Effect.fnUntraced(function* (
    bot: Pick<Bot, "id" | "kind" | "modelSelection">,
    asker?: BotAsker,
  ) {
    const capabilities = yield* adapters.get(bot.modelSelection.instanceId).pipe(
      Effect.flatMap((adapter) => adapter.getCapabilities()),
      Effect.mapError(failed("Could not read the bot's provider.", bot.id)),
    );
    if (!supportsBotToolPolicy(capabilities) && !BotThreads.canRunUnfenced(bot.kind, asker)) {
      return yield* fail(
        "provider-cannot-enforce-tool-policy",
        BotThreads.UNFENCED_BOT_REFUSAL,
        bot.id,
      );
    }
  });

  const upsert: BotService["Service"]["upsert"] = Effect.fn("BotService.upsert")(function* <
    E = never,
  >(input: BotUpsertInput, options?: BotUpsertOptions<E>) {
    yield* requireEnabledInSettings;
    const now = yield* nowIso;
    const existing =
      input.id === undefined
        ? undefined
        : yield* findBot(input.id).pipe(Effect.mapError(failed("Could not read the bot.")));
    if (input.id !== undefined && existing === undefined) {
      return yield* fail("not-found", "Bot not found.", input.id);
    }
    const id = existing?.id ?? BotId.make(`bot:${yield* uuid}`);
    if (input.kind === "team") {
      yield* requireBotProvider({ id, kind: input.kind, modelSelection: input.modelSelection });
    }
    const { projectId, workspaceStrategy } =
      input.projectId === undefined
        ? yield* provisionBrain(id, { name: input.name, kind: input.kind }, existing?.brainPath)
        : {
            projectId: input.projectId,
            workspaceStrategy:
              input.workspaceStrategy ??
              // Saving a brain bot without touching its folder keeps the folder.
              (existing?.brainPath !== undefined && existing.projectId === input.projectId
                ? existing.workspaceStrategy
                : { type: "root" as const }),
          };
    // A new bot gets the owner's gateway. A save that leaves the choice out keeps the stored one, so
    // a bot made before the setting existed stays as it was until its owner answers the offer.
    const ownerGateway =
      input.toolPolicy.ownerGateway ??
      (existing === undefined ? DEFAULT_BOT_OWNER_GATEWAY : existing.toolPolicy.ownerGateway);
    // Likewise a new bot is past the full-access offer; an older one keeps its list until answered.
    const fullAccessOffer =
      input.toolPolicy.fullAccessOffer ??
      (existing === undefined ? ("not-offered" as const) : existing.toolPolicy.fullAccessOffer);
    // A new Personal bot may configure The Hub for its owner; an older one waits for the offer.
    const configureTruHub =
      input.toolPolicy.configureTruHub ??
      (existing === undefined
        ? input.kind === "personal"
          ? DEFAULT_BOT_CONFIGURE_TRUHUB
          : undefined
        : existing.toolPolicy.configureTruHub);
    const toolPolicy: BotToolPolicy = {
      ...input.toolPolicy,
      ...(ownerGateway === undefined ? {} : { ownerGateway }),
      ...(fullAccessOffer === undefined ? {} : { fullAccessOffer }),
      ...(configureTruHub === undefined ? {} : { configureTruHub }),
    };
    const toolPolicyJson = yield* encodeJson(toolPolicy).pipe(
      Effect.mapError((cause) => fail("invalid", "The tool policy is not valid.", id, cause)),
    );
    const { clientSecret, ...gatewaySettings } = input.gateway ?? {};
    const gateway: BotGatewaySettings | undefined =
      input.gateway === undefined
        ? existing?.gateway === undefined
          ? undefined
          : (({ clientSecretSet: _set, ...stored }) => stored)(existing.gateway)
        : input.gateway === null
          ? undefined
          : (gatewaySettings as BotGatewaySettings);
    if (gateway !== undefined) yield* requireFreeGatewayName(id, gateway.name, projectId);
    const gatewayJson =
      gateway === undefined
        ? null
        : yield* encodeGateway(gateway).pipe(
            Effect.mapError((cause) => fail("invalid", "The gateway is not valid.", id, cause)),
          );
    const existingGatewayJson =
      existing?.gateway === undefined
        ? null
        : yield* encodeGateway(
            (({ clientSecretSet: _set, ...stored }) => stored)(existing.gateway),
          ).pipe(Effect.orDie);
    const rulesChanged =
      existing !== undefined &&
      (existing.instructions !== input.instructions ||
        existingGatewayJson !== gatewayJson ||
        (clientSecret !== undefined && clientSecret !== "") ||
        (yield* encodeJson(existing.toolPolicy).pipe(Effect.orDie)) !== toolPolicyJson);
    // Only team bots have a list. A save that leaves it out keeps the stored one.
    const access = input.kind === "team" ? (input.access ?? existing?.access) : undefined;
    const accessJson =
      access === undefined
        ? null
        : yield* encodeAccess(access).pipe(
            Effect.mapError((cause) => fail("invalid", "The access list is not valid.", id, cause)),
          );
    const accessChanged =
      existing !== undefined &&
      (existing.access === undefined
        ? null
        : yield* encodeAccess(existing.access).pipe(Effect.orDie)) !== accessJson;
    const rulesRev = existing === undefined ? 1 : existing.rulesRev + (rulesChanged ? 1 : 0);
    const fallbackModelSelections =
      input.fallbackModelSelections === null
        ? undefined
        : (input.fallbackModelSelections ?? existing?.fallbackModelSelections);
    const {
      avatar = existing?.avatar,
      avatarColor = existing?.avatarColor,
      avatarCharacter = existing?.avatarCharacter,
    } = input;
    const bot = yield* decodeBot({
      id,
      name: input.name,
      kind: input.kind,
      ...(avatar === undefined ? {} : { avatar }),
      ...(avatarColor == null ? {} : { avatarColor }),
      ...(avatarCharacter == null ? {} : { avatarCharacter }),
      owner: existing?.owner ?? LOCAL_OWNER,
      instructions: input.instructions,
      rulesRev,
      modelSelection: input.modelSelection,
      ...(fallbackModelSelections === undefined ? {} : { fallbackModelSelections }),
      runtimeMode: input.runtimeMode,
      projectId,
      workspaceStrategy,
      toolPolicy,
      ...(access === undefined ? {} : { access }),
      wake: input.wake,
      enabled: input.enabled,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }).pipe(Effect.mapError((cause) => fail("invalid", "The bot is not valid.", id, cause)));
    const [modelSelectionJson, workspaceStrategyJson, wakeJson, fallbackJson] = yield* Effect.all([
      encodeJson(bot.modelSelection),
      encodeJson(bot.workspaceStrategy),
      encodeJson(bot.wake),
      bot.fallbackModelSelections === undefined
        ? Effect.succeed(null)
        : encodeJson(bot.fallbackModelSelections),
    ]).pipe(Effect.mapError((cause) => fail("invalid", "The bot is not valid.", id, cause)));
    if (clientSecret !== undefined && clientSecret !== "" && gateway !== undefined) {
      yield* gateways
        .saveClientSecret(id, clientSecret)
        .pipe(Effect.mapError(failed("Could not store the gateway's client secret.", id)));
    }
    if (gateway === undefined && existing?.gateway !== undefined) {
      yield* gateways
        .removeClientSecret(id)
        .pipe(Effect.mapError(failed("Could not remove the gateway's client secret.", id)));
    }
    if (rulesChanged || !bot.enabled) yield* gateways.forget(id);
    if (!bot.enabled) yield* forgetSecrets(id);
    const saveBot = sql`
      INSERT INTO bot (bot_id, name, kind, avatar, avatar_color, avatar_character, owner,
        instructions, rules_rev, model_selection_json, runtime_mode, project_id,
        workspace_strategy_json, tool_policy_json, wake_json, enabled, created_at, updated_at,
        gateway_json, access_json, fallback_model_selections_json)
      VALUES (${bot.id}, ${bot.name}, ${bot.kind}, ${bot.avatar ?? null}, ${bot.avatarColor ?? null},
        ${bot.avatarCharacter ?? null}, ${bot.owner}, ${bot.instructions}, ${bot.rulesRev}, ${modelSelectionJson}, ${bot.runtimeMode},
        ${bot.projectId}, ${workspaceStrategyJson}, ${toolPolicyJson}, ${wakeJson},
        ${bot.enabled ? 1 : 0}, ${bot.createdAt}, ${bot.updatedAt}, ${gatewayJson}, ${accessJson},
        ${fallbackJson})
      ON CONFLICT (bot_id) DO UPDATE SET name = excluded.name, kind = excluded.kind,
        avatar = excluded.avatar, avatar_color = excluded.avatar_color,
        avatar_character = excluded.avatar_character,
        instructions = excluded.instructions, rules_rev = excluded.rules_rev,
        model_selection_json = excluded.model_selection_json, runtime_mode = excluded.runtime_mode,
        project_id = excluded.project_id, workspace_strategy_json = excluded.workspace_strategy_json,
        tool_policy_json = excluded.tool_policy_json, wake_json = excluded.wake_json,
        enabled = excluded.enabled, updated_at = excluded.updated_at, gateway_json = excluded.gateway_json,
        access_json = excluded.access_json,
        fallback_model_selections_json = excluded.fallback_model_selections_json
    `;
    const seedBehaviours = sql`
      INSERT INTO bot_behaviour (bot_id, behaviours_json)
      VALUES (${id}, ${newBotBehavioursJson})
    `;
    const hasBrainPath =
      workspaceStrategy.type === "existing_worktree" && isBrain(workspaceStrategy.worktreePath);
    const eligibleForOnboarding = existing === undefined && bot.enabled && hasBrainPath;
    const recordCreateAudit = sql`
      INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${now}, ${id}, NULL, NULL, 'admin', 'create', 'ok', NULL)
    `;
    const recordOnboardingPending = sql`
      INSERT OR IGNORE INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${now}, ${id}, NULL, NULL, 'admin', 'onboarding', 'pending', ${ONBOARDING_PENDING_REF})
    `;
    const save =
      existing === undefined
        ? sql
            .withTransaction(
              saveBot.pipe(
                Effect.andThen(seedBehaviours),
                Effect.andThen(recordCreateAudit),
                Effect.andThen(
                  eligibleForOnboarding ? Effect.asVoid(recordOnboardingPending) : Effect.void,
                ),
                Effect.mapError(failed("Could not save the bot.", id)),
                Effect.andThen(
                  options?.beforeCreateCommit === undefined
                    ? Effect.void
                    : options.beforeCreateCommit(id),
                ),
              ),
            )
            .pipe(
              Effect.mapError((cause) =>
                SqlError.isSqlError(cause)
                  ? fail("failed", "Could not save the bot.", id, cause)
                  : cause,
              ),
            )
        : Effect.asVoid(saveBot).pipe(Effect.mapError(failed("Could not save the bot.", id)));
    yield* save;
    if (existing !== undefined) {
      yield* audit({
        botId: id,
        kind: "admin",
        subject: rulesChanged ? `rules:${rulesRev}` : "update",
        outcome: "ok",
      }).pipe(Effect.mapError(failed("Could not record the change.", id)));
    }
    if (accessChanged) {
      yield* audit({ botId: id, kind: "admin", subject: "access", outcome: "ok" }).pipe(
        Effect.mapError(failed("Could not record the change.", id)),
      );
    }
    if (existing !== undefined && existing.enabled !== bot.enabled) {
      yield* recordBotSwitch(id, bot.enabled, { by: "person", reason: "disabled" }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.mapError(failed("Could not record the change.", id)),
      );
    }
    if (existing?.enabled === true && !bot.enabled) {
      yield* stopRunningTurns(id).pipe(Effect.mapError(failed("Could not stop the bot.", id)));
    }
    const saved = yield* getBot(id);
    yield* endWindowsNoLongerAllowed(saved);
    yield* tellChannels({ _tag: "saved", bot: saved });
    if (!saved.enabled || saved.brainPath === undefined) {
      return { bot: saved };
    }
    const shouldOnboard =
      eligibleForOnboarding ||
      (yield* hasPendingOnboarding(id).pipe(Effect.orElseSucceed(() => false)));
    if (!shouldOnboard) return { bot: saved };
    yield* attemptOnboarding(saved);
    return { bot: yield* getBot(id) };
  });

  const setEnabled: BotService["Service"]["setEnabled"] = Effect.fn("BotService.setEnabled")(
    function* (input) {
      yield* requireEnabledInSettings;
      const bot = yield* getBot(input.id);
      const now = yield* nowIso;
      yield* sql`
        UPDATE bot SET enabled = ${input.enabled ? 1 : 0}, updated_at = ${now}
        WHERE bot_id = ${input.id}
      `.pipe(Effect.mapError(failed("Could not save the bot.", input.id)));
      yield* audit({
        botId: input.id,
        kind: "admin",
        subject: input.enabled ? "enable" : "disable",
        outcome: "ok",
      }).pipe(Effect.mapError(failed("Could not record the change.", input.id)));
      if (bot.enabled !== input.enabled) {
        yield* recordBotSwitch(input.id, input.enabled, { by: "person", reason: "disabled" }).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.mapError(failed("Could not record the change.", input.id)),
        );
      }
      if (!input.enabled) {
        yield* endWindows(input.id, () => true, "bot-disabled");
        yield* gateways.forget(input.id);
        yield* forgetSecrets(input.id);
        yield* stopRunningTurns(input.id).pipe(
          Effect.mapError(failed("Could not stop the bot.", input.id)),
        );
      }
      const saved = { ...bot, enabled: input.enabled, updatedAt: now };
      yield* tellChannels({ _tag: "saved", bot: saved });
      if (
        saved.enabled &&
        saved.brainPath !== undefined &&
        (yield* hasPendingOnboarding(saved.id).pipe(Effect.orElseSucceed(() => false)))
      ) {
        yield* attemptOnboarding(saved);
        return { bot: yield* getBot(saved.id) };
      }
      return { bot: saved };
    },
  );

  const saveToolPolicy = (bot: Bot, toolPolicy: BotToolPolicy) =>
    upsert({
      id: bot.id,
      name: bot.name,
      kind: bot.kind,
      ...(bot.avatar === undefined ? {} : { avatar: bot.avatar }),
      instructions: bot.instructions,
      modelSelection: bot.modelSelection,
      runtimeMode: bot.runtimeMode,
      projectId: bot.projectId,
      workspaceStrategy: bot.workspaceStrategy,
      toolPolicy,
      wake: bot.wake,
      enabled: bot.enabled,
    });

  const answerOwnerGatewayOffer: BotService["Service"]["answerOwnerGatewayOffer"] = Effect.fn(
    "BotService.answerOwnerGatewayOffer",
  )(function* (input) {
    yield* requireEnabledInSettings;
    const bot = yield* getBot(input.id);
    // Answered already, or never offered (a team bot): nothing to change.
    if (!offersOwnerGateway(bot)) return { bot };
    const ownerGateway: BotOwnerGateway = input.accept
      ? DEFAULT_BOT_OWNER_GATEWAY
      : { ...LEGACY_BOT_OWNER_GATEWAY, offerDismissed: true };
    return yield* saveToolPolicy(bot, { ...bot.toolPolicy, ownerGateway });
  });

  const answerConfigureTruHubOffer: BotService["Service"]["answerConfigureTruHubOffer"] = Effect.fn(
    "BotService.answerConfigureTruHubOffer",
  )(function* (input) {
    yield* requireEnabledInSettings;
    const bot = yield* getBot(input.id);
    if (!offersConfigureTruHub(bot)) return { bot };
    return yield* saveToolPolicy(bot, {
      ...bot.toolPolicy,
      configureTruHub: input.accept
        ? DEFAULT_BOT_CONFIGURE_TRUHUB
        : { ...LEGACY_BOT_CONFIGURE_TRUHUB, offerDismissed: true },
    });
  });

  const answerFullAccessOffer: BotService["Service"]["answerFullAccessOffer"] = Effect.fn(
    "BotService.answerFullAccessOffer",
  )(function* (input) {
    yield* requireEnabledInSettings;
    const bot = yield* getBot(input.id);
    if (!offersFullAccess(bot)) return { bot };
    if (!input.accept) {
      return yield* saveToolPolicy(bot, { ...bot.toolPolicy, fullAccessOffer: "dismissed" });
    }
    // Its own list stays beside the wildcard, for turns its owner didn't start. Full access
    // includes the owner's gateway, unless the owner already answered that offer.
    return yield* saveToolPolicy(bot, {
      ...bot.toolPolicy,
      allow: [BOT_FULL_ACCESS_GLOB, ...bot.toolPolicy.allow],
      fullAccessOffer: "accepted",
      ...(offersOwnerGateway(bot) ? { ownerGateway: DEFAULT_BOT_OWNER_GATEWAY } : {}),
    });
  });

  const remove: BotService["Service"]["delete"] = Effect.fn("BotService.delete")(function* (input) {
    yield* requireEnabledInSettings;
    yield* getBot(input.id);
    yield* endWindows(input.id, () => true, "bot-deleted");
    yield* stopRunningTurns(input.id).pipe(
      Effect.mapError(failed("Could not stop the bot.", input.id)),
    );
    // Conversations stay, so the bot's threads stay fenced and can no longer run.
    yield* sql`DELETE FROM bot WHERE bot_id = ${input.id}`.pipe(
      Effect.mapError(failed("Could not delete the bot.", input.id)),
    );
    yield* gateways.forget(input.id);
    yield* forgetSecrets(input.id, true);
    yield* gateways
      .removeClientSecret(input.id)
      .pipe(Effect.mapError(failed("Could not remove the gateway's client secret.", input.id)));
    yield* audit({ botId: input.id, kind: "admin", subject: "delete", outcome: "ok" }).pipe(
      Effect.mapError(failed("Could not record the change.", input.id)),
    );
    yield* tellChannels({ _tag: "deleted", id: input.id });
    return { id: input.id };
  });

  /** The bot's brain folder, with any removed folder or seed file put back. */
  const ensureBrain = Effect.fnUntraced(function* (bot: Bot) {
    if (bot.brainPath === undefined || Option.isNone(workspace)) return undefined;
    const { projectId } = yield* workspace.value
      .ensureBrainFolder({
        botId: bot.id,
        name: bot.name,
        kind: bot.kind,
        existingPath: bot.brainPath,
      })
      .pipe(Effect.mapError(failed("Could not prepare the bot's brain folder.", bot.id)));
    return { workspace: workspace.value, brainPath: bot.brainPath, projectId };
  });

  const brainFileError =
    (botId: BotId) => (error: BotWorkspace.BotBrainPathError | BotWorkspace.BotWorkspaceError) =>
      error._tag === "BotBrainPathError"
        ? fail(error.reason === "not-found" ? "not-found" : "invalid", error.message, botId)
        : fail("failed", "Could not reach the bot's brain folder.", botId, error);

  const requireBrain = Effect.fnUntraced(function* (botId: BotId) {
    yield* requireEnabledInSettings;
    const brain = yield* ensureBrain(yield* getBot(botId));
    if (brain === undefined) {
      return yield* fail("invalid", "This bot does not have a dedicated brain folder yet.", botId);
    }
    return brain;
  });

  const brainFiles: BotService["Service"]["brainFiles"] = Effect.fn("BotService.brainFiles")(
    function* (input) {
      yield* requireEnabledInSettings;
      const brain = yield* ensureBrain(yield* getBot(input.botId));
      if (brain === undefined) {
        return {
          botId: input.botId,
          brainPath: null,
          coreMemoryMaxBytes: BotWorkspace.CORE_MEMORY_MAX_BYTES,
          files: [],
        };
      }
      const files = yield* brain.workspace
        .listBrainFiles(brain.brainPath)
        .pipe(Effect.mapError(brainFileError(input.botId)));
      return {
        botId: input.botId,
        brainPath: brain.brainPath,
        coreMemoryMaxBytes: BotWorkspace.CORE_MEMORY_MAX_BYTES,
        files,
      };
    },
  );

  const brainFileRead: BotService["Service"]["brainFileRead"] = Effect.fn(
    "BotService.brainFileRead",
  )(function* (input) {
    const brain = yield* requireBrain(input.botId);
    const file = yield* brain.workspace
      .readBrainFile(brain.brainPath, input.path)
      .pipe(Effect.mapError(brainFileError(input.botId)));
    return { botId: input.botId, ...file };
  });

  const brainFileWrite: BotService["Service"]["brainFileWrite"] = Effect.fn(
    "BotService.brainFileWrite",
  )(function* (input) {
    const brain = yield* requireBrain(input.botId);
    const written = yield* brain.workspace
      .writeBrainFile(brain.brainPath, input.path, input.content)
      .pipe(Effect.mapError(brainFileError(input.botId)));
    yield* audit({
      botId: input.botId,
      kind: "admin",
      subject: `brain-file:${written.path}`,
      outcome: "written",
    }).pipe(Effect.mapError(failed("Could not record the change.", input.botId)));
    return { botId: input.botId, ...written };
  });

  const onboardingMessageId = (botId: BotId) =>
    MessageId.make(`bot-wake:${botId}:${ONBOARDING_WAKE_ID}`);

  const isWakeAudited = (botId: BotId, messageId: MessageId) =>
    sql<{ readonly audit_id: number }>`
      SELECT audit_id FROM bot_audit
      WHERE bot_id = ${botId} AND kind = 'wake' AND ref = ${messageId} AND outcome IN ('ok', 'ok-operator')
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
    );

  const wake: BotService["Service"]["wake"] = Effect.fn("BotService.wake")(function* (wanted) {
    yield* requireEnabledInSettings;
    const bot = yield* getBot(wanted.botId);
    if (!bot.enabled) return yield* fail("bot-disabled", "This bot is turned off.", bot.id);
    const decision = BotAccessList.decideBotAccess(bot, wanted.asker);
    if (decision._tag === "refused") {
      yield* audit({
        botId: bot.id,
        kind: "wake",
        subject: `${wanted.channel}:${wanted.conversationKey}`,
        outcome: "refused-not-listed",
        asker: wanted.asker,
        ...(wanted.wakeId === undefined ? {} : { ref: `not-listed:${wanted.wakeId}` }),
      }).pipe(Effect.mapError(failed("Could not record the wake.", bot.id)));
      return yield* fail("not-allowed", BotAccessList.BOT_NOT_LISTED_REFUSAL, bot.id);
    }
    const input = { ...wanted, asker: decision.asker };
    yield* requireBotProvider(bot, input.asker);
    // Puts back a brain folder or seed file someone removed, before the bot runs in it.
    const brain = yield* ensureBrain(bot);
    const projectId = brain?.projectId ?? bot.projectId;
    if (projectId !== bot.projectId) {
      yield* sql`UPDATE bot SET project_id = ${projectId}
        WHERE bot_id = ${bot.id} AND project_id = ${bot.projectId}`.pipe(
        Effect.mapError(failed("Could not reconnect the bot's brain folder.", bot.id)),
      );
    }
    const wakeId = input.wakeId ?? (yield* uuid);
    const messageId = MessageId.make(`bot-wake:${bot.id}:${wakeId}`);
    // A secret pasted in a channel message never reaches the bot or its thread. T3 Code's own UI
    // is the owner's private chat, which isn't kept for eDiscovery, so it is left alone.
    const scanned = input.channel === BOT_T3_CHANNEL ? undefined : removePastedSecrets(input.text);
    const wakeInput =
      scanned === undefined || scanned.removed === 0
        ? input
        : {
            ...input,
            text: `${scanned.text}\n\n${pastedSecretNotice(input.asker.displayName)}`,
          };
    if (scanned !== undefined && scanned.removed > 0) {
      yield* audit({
        botId: bot.id,
        kind: "wake",
        subject: `${input.channel}:${input.conversationKey}`,
        outcome: `secret-removed:${scanned.removed}`,
        asker: input.asker,
        ref: `secret:${wakeId}`,
      }).pipe(Effect.mapError(failed("Could not record the wake.", bot.id)));
    }
    const text = Option.isSome(behaviourRunner)
      ? yield* behaviourRunner.value.prepareWake(wakeInput)
      : wakeInput.text;
    const now = yield* nowIso;
    const proposedThreadId = ThreadId.make(`thread:bot:${yield* uuid}`);
    // Record the bot and asker before the thread exists so policy applies from its first turn.
    const threadId = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
          INSERT OR IGNORE INTO bot_conversation
            (bot_id, channel, conversation_key, thread_id, asker_json, created_at)
          VALUES (${bot.id}, ${input.channel}, ${input.conversationKey}, ${proposedThreadId},
            ${encodeAsker(input.asker)}, ${now})
        `;
          const rows = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM bot_conversation
          WHERE bot_id = ${bot.id} AND channel = ${input.channel}
            AND conversation_key = ${input.conversationKey}
        `;
          yield* sql`
          INSERT OR IGNORE INTO bot_turn
            (message_id, bot_id, thread_id, asker_json, wake_proof, created_at)
          VALUES (${messageId}, ${bot.id}, ${rows[0]!.thread_id}, ${encodeAsker(input.asker)},
            ${input.wakeProof ?? null}, ${now})
        `;
          return ThreadId.make(rows[0]!.thread_id);
        }),
      )
      .pipe(Effect.mapError(failed("Could not record the conversation.", bot.id)));

    const sendToThreadCommand = {
      type: "message.dispatch" as const,
      commandId: CommandId.make(`bot-wake:${bot.id}:${wakeId}`),
      threadId,
      messageId,
      text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" as const },
      createdBy: "user" as const,
      creationSource: "server" as const,
    };
    const sendToThread = engine
      .dispatch(sendToThreadCommand)
      .pipe(Effect.mapError(failed("Could not send the message to the bot.", bot.id)));
    const existing = yield* projections
      .findThread(threadId)
      .pipe(Effect.mapError(failed("Could not read the bot's thread.", bot.id)));
    if (existing === null) {
      const launched = yield* launcher
        .launch({
          commandId: CommandId.make(`bot-conversation:${threadId}`),
          threadId,
          projectId,
          title: bot.name,
          titleRenamed: true,
          modelSelection: bot.modelSelection,
          runtimeMode: bot.runtimeMode,
          interactionMode: "default",
          workspaceStrategy: bot.workspaceStrategy,
          initialMessage: { messageId, text, attachments: [] },
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.mapError(failed("Could not start the bot's thread.", bot.id)));
      // Another wake started this thread first and its launch replayed: send this message too,
      // unless it is the replay of this very wake.
      if (launched.resumed) {
        const sent = yield* projections
          .getMessagesById(threadId, [messageId])
          .pipe(Effect.mapError(failed("Could not read the bot's thread.", bot.id)));
        if (!sent.has(messageId)) yield* sendToThread;
      }
    } else {
      const alreadySent =
        (input.wakeId !== undefined &&
          (yield* isWakeAudited(bot.id, messageId).pipe(
            Effect.mapError(failed("Could not read the bot's audit log.", bot.id)),
          ))) ||
        (yield* projections
          .getMessagesById(threadId, [messageId])
          .pipe(Effect.mapError(failed("Could not read the bot's thread.", bot.id)))).has(
          messageId,
        );
      if (alreadySent) return { threadId, conversationKey: input.conversationKey };
      const switchBack = yield* switchBackSelection(bot, threadId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("checking a bot's primary provider failed", { threadId, cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
      if (switchBack === undefined) {
        yield* sendToThread;
      } else {
        yield* engine
          .dispatch({
            ...sendToThreadCommand,
            modelSelection: switchBack.selection,
            stopBackgroundWork: true,
          })
          .pipe(Effect.mapError(failed("Could not send the message to the bot.", bot.id)));
        yield* writeThreadNotice({
          threadId,
          runId: switchBack.fromRunId,
          signal: `bot-switch-back:${messageId}`,
          title: switchBack.title,
          message: switchBack.notice,
          level: "info",
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("recording a bot's provider switch failed", { threadId, cause }),
          ),
        );
        yield* audit({
          botId: bot.id,
          kind: "admin",
          subject: switchBack.subject,
          outcome: switchBack.outcome,
          ref: `switch-back:${messageId}`,
        }).pipe(Effect.mapError(failed("Could not record the switch.", bot.id)));
      }
    }
    yield* audit({
      botId: bot.id,
      kind: "wake",
      subject: `thread:${threadId}`,
      outcome: input.asker.operator === true ? "ok-operator" : "ok",
      asker: input.asker,
      ref: messageId,
    }).pipe(Effect.mapError(failed("Could not record the wake.", bot.id)));
    return { threadId, conversationKey: input.conversationKey };
  });

  const isThreadWakeAudited = (botId: BotId, threadId: ThreadId) =>
    sql<{ readonly audit_id: number }>`
      SELECT audit_id FROM bot_audit
      WHERE bot_id = ${botId} AND kind = 'wake' AND subject = ${`thread:${threadId}`} AND outcome = 'ok'
      LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows) => rows.length > 0),
    );

  // Fails closed on read errors: never treat an unreadable projection or database as proof no chat exists.
  const readOnboardingState = Effect.fnUntraced(function* (botId: BotId) {
    const messageId = onboardingMessageId(botId);
    if (yield* isWakeAudited(botId, messageId)) return "completed" as const;
    const committed = yield* sql<{
      readonly conversation_key: string;
      readonly thread_id: string;
    }>`
      SELECT c.conversation_key, c.thread_id
      FROM bot_conversation c
      JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
      WHERE c.bot_id = ${botId}
        AND c.channel = ${BOT_T3_CHANNEL}
        AND c.conversation_key NOT LIKE 'routine:%'
        AND c.conversation_key != 'behaviour:proactive'
    `.pipe(NodeSqliteClient.readOnly);
    for (const row of committed) {
      if (row.conversation_key !== ONBOARDING_CONVERSATION_KEY) return "suppressed" as const;
      const threadId = ThreadId.make(row.thread_id);
      const sent = yield* projections.getMessagesById(threadId, [messageId]);
      if (sent.has(messageId)) return "completed" as const;
      if (yield* isThreadWakeAudited(botId, threadId)) return "suppressed" as const;
      const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
        recentMessageLimit: 1,
      });
      if (messages.length > 0) return "suppressed" as const;
    }
    return "unsettled" as const;
  });

  const hasPendingOnboarding = Effect.fnUntraced(function* (botId: BotId) {
    const pending = yield* sql<{ readonly audit_id: number }>`
      SELECT audit_id FROM bot_audit
      WHERE bot_id = ${botId}
        AND kind = 'admin'
        AND subject = 'onboarding'
        AND ref = ${ONBOARDING_PENDING_REF}
        AND outcome IN ('pending', 'failed')
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    return pending.length > 0;
  });

  const updateOnboardingAudit = Effect.fnUntraced(function* (
    botId: BotId,
    outcome: "ok" | "failed" | "suppressed",
  ) {
    const at = yield* nowIso;
    yield* sql`
      INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${at}, ${botId}, NULL, NULL, 'admin', 'onboarding', ${outcome}, ${ONBOARDING_PENDING_REF})
      ON CONFLICT (bot_id, kind, ref) WHERE ref IS NOT NULL
      DO UPDATE SET at = excluded.at, subject = excluded.subject, outcome = excluded.outcome
    `;
  });

  const attemptOnboarding = Effect.fnUntraced(function* (bot: Bot) {
    if (!bot.enabled || bot.brainPath === undefined) return;
    const state = yield* readOnboardingState(bot.id).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("checking bot onboarding state failed; skipping attempt", {
              botId: bot.id,
              cause,
            }).pipe(Effect.as(undefined)),
      ),
    );
    if (state === undefined) return;
    if (state !== "unsettled") {
      yield* updateOnboardingAudit(bot.id, state === "completed" ? "ok" : "suppressed").pipe(
        Effect.ignore,
      );
      return;
    }
    // A new bot greets its owner first; creating or editing it never fails on a provider that can't run yet.
    const woken = yield* wake({
      botId: bot.id,
      channel: BOT_T3_CHANNEL,
      conversationKey: ONBOARDING_CONVERSATION_KEY,
      wakeId: ONBOARDING_WAKE_ID,
      asker: BotThreads.T3_OWNER_ASKER,
      text: BotWorkspace.onboardingMessage(bot.name, {
        kind: bot.kind,
        hasMission: bot.instructions.trim() !== "",
      }),
    }).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("bot onboarding wake skipped", { botId: bot.id, cause }).pipe(
              Effect.andThen(updateOnboardingAudit(bot.id, "failed").pipe(Effect.ignore)),
              Effect.as(false),
            ),
      ),
    );
    if (woken) {
      yield* updateOnboardingAudit(bot.id, "ok").pipe(Effect.ignore);
    }
  });

  const recoverPendingOnboarding = Effect.fnUntraced(
    function* () {
      if (Option.isNone(workspace)) return;
      const currentSettings = yield* settings.getSettings.pipe(Effect.option);
      if (Option.isNone(currentSettings) || !currentSettings.value.botsEnabled) return;
      const rows = yield* sql<BotRow>`
        SELECT bot.*, NULL AS latest_thread_id
        FROM bot
        WHERE bot.enabled = 1
          AND EXISTS (
            SELECT 1 FROM bot_audit a
            WHERE a.bot_id = bot.bot_id
              AND a.kind = 'admin'
              AND a.subject = 'onboarding'
              AND a.ref = ${ONBOARDING_PENDING_REF}
              AND a.outcome IN ('pending', 'failed')
          )
          AND NOT EXISTS (
            SELECT 1 FROM bot_audit a
            WHERE a.bot_id = bot.bot_id
              AND a.kind = 'wake'
              AND a.ref = 'bot-wake:' || bot.bot_id || ':' || ${ONBOARDING_WAKE_ID}
              AND a.outcome = 'ok'
          )
        ORDER BY bot.created_at, bot.bot_id
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of rows) {
        const decoded = yield* decodeRow(row).pipe(Effect.option);
        if (Option.isSome(decoded) && decoded.value.brainPath !== undefined) {
          yield* attemptOnboarding(decoded.value);
        }
      }
    },
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("recovering pending bot onboarding failed", { cause }),
    ),
  );

  const message: BotService["Service"]["message"] = Effect.fn("BotService.message")(
    function* (input) {
      return yield* wake({
        botId: input.botId,
        channel: BOT_T3_CHANNEL,
        conversationKey: input.conversationKey ?? (yield* uuid),
        asker: BotThreads.T3_OWNER_ASKER,
        text: input.text,
      });
    },
  );

  const wakeOwnerThread: BotService["Service"]["wakeOwnerThread"] = Effect.fn(
    "BotService.wakeOwnerThread",
  )(function* (input) {
    const rows = yield* sql<{ readonly conversation_key: string }>`
      SELECT c.conversation_key ${ownerChats} AND c.bot_id = ${input.botId}
      ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(failed("Could not read the bot's conversations.", input.botId)),
    );
    return yield* wake({
      botId: input.botId,
      channel: BOT_T3_CHANNEL,
      conversationKey: rows[0]?.conversation_key ?? "main",
      asker: input.asker,
      text: input.text,
      wakeId: input.wakeId,
    });
  });

  const runProactiveNow: BotService["Service"]["runProactiveNow"] = Effect.fn(
    "BotService.runProactiveNow",
  )(function* (input) {
    yield* requireEnabledInSettings;
    const bot = yield* getBot(input.botId);
    if (!bot.enabled) return yield* fail("bot-disabled", "This bot is turned off.", bot.id);
    const behaviours = yield* sql<{ readonly behaviours_json: string }>`
      SELECT behaviours_json FROM bot_behaviour WHERE bot_id = ${bot.id}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap((rows) => decodeBehaviours(rows[0]?.behaviours_json ?? "{}")),
      Effect.mapError(failed("Could not read the bot's behaviours.", bot.id)),
    );
    const instruction =
      behaviours.proactive.instruction.trim() || BotBehaviourRunner.DEFAULT_PROACTIVE_INSTRUCTION;
    const now = yield* DateTime.now;
    const { threadId } = yield* wake({
      botId: bot.id,
      channel: BotThreads.BOT_PROACTIVE_CHANNEL,
      conversationKey: BotBehaviourRunner.PROACTIVE_CONVERSATION_KEY,
      asker: BotThreads.AUTOMATED_OWNER_ASKER,
      text: BotBehaviourRunner.proactiveWakeText(instruction, bot.name, now),
      wakeId: `behaviour:proactive:manual:${yield* uuid}`,
      origin: "behaviour",
    });
    yield* sql`
      UPDATE bot_behaviour SET last_proactive_at = ${DateTime.formatIso(now)}
      WHERE bot_id = ${bot.id}
    `.pipe(Effect.mapError(failed("Could not record the proactive run.", bot.id)));
    return { threadId };
  });

  const respond = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly requestId: RuntimeRequestId;
    readonly decision: ProviderApprovalDecision;
    readonly commandId: CommandId;
  }) {
    yield* botThreads.grantAnswer(input.threadId, input.requestId, input.commandId);
    yield* engine.dispatch({
      type: "runtime-request.respond",
      commandId: input.commandId,
      threadId: input.threadId,
      requestId: input.requestId,
      decision: input.decision,
    });
  });

  const answerApproval: BotService["Service"]["answerApproval"] = Effect.fn(
    "BotService.answerApproval",
  )(function* (input) {
    yield* requireEnabledInSettings;
    const policy = yield* botThreads
      .forThread(input.threadId)
      .pipe(Effect.mapError(failed("Could not read the bot thread.")));
    if (policy === undefined) return yield* fail("not-found", "Not a bot thread.");
    const turnAsker = yield* botThreads
      .askerForRequest(input.threadId, input.requestId)
      .pipe(Effect.mapError(failed("Could not read who asked.", policy.botId)));
    if (!sameAsker(turnAsker, input.asker)) {
      yield* audit({
        botId: policy.botId,
        kind: "approval",
        subject: `request:${input.requestId}`,
        outcome: "refused-not-asker",
        asker: input.asker,
      }).pipe(Effect.ignore);
      return yield* fail(
        "invalid",
        "Only the person who asked can answer this request.",
        policy.botId,
      );
    }
    const choice = input.decision === "accept" ? input.writeWindow : undefined;
    if (choice !== undefined && choice !== "once") {
      // Decided from the bot as it is now, never from a mark the turn or the client carried.
      const bot = yield* getBot(policy.botId);
      if (
        !BotAccessList.mayOpenWriteWindow(bot, input.asker) ||
        !BotWriteWindows.offeredWriteWindows(bot.access?.maxWriteWindow).includes(choice)
      ) {
        return yield* fail(
          "invalid",
          "Only an operator can allow writes for a while, and only up to the owner's limit.",
          policy.botId,
        );
      }
      // A window opens only with the Yes that answers a live question, never a late click.
      const request = yield* projections
        .getRuntimeRequest(input.threadId, input.requestId)
        .pipe(Effect.mapError(failed("Could not read the request.", policy.botId)));
      if (request?.status !== "pending") {
        return yield* fail("invalid", "This request was already answered.", policy.botId);
      }
    }
    const { writeWindow: _writeWindow, ...answer } = input;
    yield* respond({
      ...answer,
      commandId: CommandId.make(`bot-answer:${input.threadId}:${input.requestId}`),
    }).pipe(Effect.mapError(failed("Could not answer the request.", policy.botId)));
    if (choice === undefined || choice === "once") return;
    const grant = yield* windows.open({
      botId: policy.botId,
      asker: turnAsker,
      choice,
      threadId: input.threadId,
      requestId: input.requestId,
    });
    if (grant === undefined) return;
    yield* audit({
      botId: policy.botId,
      kind: "approval",
      subject: `window:${grant.id}:${choice}`,
      outcome: "window-opened",
      asker: turnAsker,
      ref: `${grant.id}:opened`,
    }).pipe(Effect.mapError(failed("Could not record the write window.", policy.botId)));
    yield* tellWindow({ _tag: "opened", grant });
  });

  const publicGrant = ({
    askerKey: _key,
    asker: _asker,
    threadId: _thread,
    requestId: _request,
    expiresAtMillis: _expires,
    ...grant
  }: BotWriteWindows.OpenWriteGrant) => grant;

  const writeGrants: BotService["Service"]["writeGrants"] = Effect.fn("BotService.writeGrants")(
    function* (input) {
      yield* requireEnabledInSettings;
      yield* getBot(input.botId);
      return { grants: (yield* windows.list(input.botId)).map(publicGrant) };
    },
  );

  const endWriteGrant: BotService["Service"]["endWriteGrant"] = Effect.fn(
    "BotService.endWriteGrant",
  )(function* (input) {
    yield* requireEnabledInSettings;
    yield* getBot(input.botId);
    const asker = input.asker;
    const open = (yield* windows.list(input.botId)).find((grant) => grant.id === input.grantId);
    if (
      open !== undefined &&
      asker !== undefined &&
      open.askerKey !== BotWriteWindows.writeWindowAskerKey(asker)
    ) {
      return yield* fail("invalid", "Only the person it's for can end this window.", input.botId);
    }
    yield* endWindows(
      input.botId,
      (grant) => grant.id === input.grantId,
      asker === undefined ? "revoked-by-owner" : "ended-by-holder",
    );
    return { grants: (yield* windows.list(input.botId)).map(publicGrant) };
  });

  const timeOutLater = Effect.fnUntraced(function* (
    botId: BotId,
    threadId: ThreadId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    const key = `${threadId}\n${request.id}`;
    const first = yield* Ref.modify(scheduledTimeouts, (current) =>
      current.has(key) ? [false, current] : [true, new Set(current).add(key)],
    );
    if (!first) return;
    const deadline = DateTime.addDuration(request.createdAt, BOT_APPROVAL_TIMEOUT);
    const now = yield* DateTime.now;
    const remaining = Duration.max(
      Duration.millis(DateTime.toEpochMillis(deadline) - DateTime.toEpochMillis(now)),
      Duration.zero,
    );
    yield* Effect.forkDetach(
      Effect.sleep(remaining).pipe(
        Effect.andThen(projections.getRuntimeRequest(threadId, request.id)),
        Effect.flatMap((current) =>
          current?.status !== "pending"
            ? Effect.void
            : respond({
                threadId,
                requestId: request.id,
                decision: "decline",
                commandId: CommandId.make(`bot-timeout:${threadId}:${request.id}`),
              }).pipe(
                Effect.andThen(
                  audit({
                    botId,
                    kind: "approval",
                    subject: `request:${request.id}`,
                    outcome: "timed-out",
                    ref: `${request.id}:timeout`,
                  }),
                ),
              ),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("declining an unanswered bot approval failed", {
            threadId,
            requestId: request.id,
            cause,
          }),
        ),
        Effect.ensuring(
          Ref.update(scheduledTimeouts, (current) => {
            const next = new Set(current);
            next.delete(key);
            return next;
          }),
        ),
      ),
    );
  });

  const isHeldRequest = (request: OrchestrationV2RuntimeRequest) =>
    request.kind !== "user_input" && request.kind !== "auth_refresh";

  /**
   * Sends a bot's answer back to the thread whose `t3_bot_message` asked for it, once. The reply
   * carries no route of its own, so it never bounces back by itself.
   */
  const replyToBotCaller = Effect.fnUntraced(function* (
    turn: {
      readonly botId: BotId;
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly userMessageId: MessageId;
    },
    answer: { readonly text: string },
  ) {
    const { botId, threadId, runId } = turn;
    const asker = yield* botThreads.askerForMessage(threadId, turn.userMessageId);
    const { hop, replyThreadId } = BotThreads.parseBotAskerRoute(asker);
    if (replyThreadId === undefined || replyThreadId === threadId) return;
    if (answer.text.trim() === "" || parseSilentRoutineReply(answer.text).silent) return;
    const replier = yield* botThreads.forThread(threadId);
    if (replier === undefined) return;
    const replyBot = yield* botThreads.forThread(replyThreadId);
    if (replyBot !== undefined && !replyBot.enabled) return;
    if (replyBot !== undefined && hop >= BotThreads.MAX_BOT_HOPS) {
      yield* Effect.logDebug("bot reply not delivered: hop limit reached", {
        threadId,
        replyThreadId,
        hop,
      });
      return;
    }
    if ((yield* projections.findThread(replyThreadId)) === null) return;
    const at = yield* nowIso;
    const inserted = yield* sql<{ readonly audit_id: number }>`
      INSERT OR IGNORE INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${at}, ${botId}, NULL, ${BotThreads.BOT_CHANNEL}, 'reply',
        ${`thread:${replyThreadId}`}, 'posted', ${runId})
      RETURNING audit_id
    `;
    if (inserted.length === 0) return;
    const replierName = replier.name.trim() || botId;
    const messageId = MessageId.make(`bot-reply:${botId}:${runId}`);
    yield* Effect.gen(function* () {
      if (replyBot !== undefined) {
        // An answer from a turn the owner started, between two of their personal bots, keeps
        // that standing in the caller's thread.
        const ownerRooted =
          replier.kind === "personal" &&
          replyBot.kind === "personal" &&
          BotThreads.ownerStarted(asker);
        const replyAsker: BotAsker = {
          channel: BotThreads.BOT_CHANNEL,
          id: BotThreads.formatBotAskerId(botId, hop + 1),
          displayName: replierName,
          ...(ownerRooted ? { ownerRooted: true as const } : {}),
        };
        yield* sql`
          INSERT OR IGNORE INTO bot_turn (message_id, bot_id, thread_id, asker_json, created_at)
          VALUES (${messageId}, ${replyBot.botId}, ${replyThreadId}, ${encodeAsker(replyAsker)},
            ${at})
        `;
      }
      yield* engine.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`bot-reply:${botId}:${runId}`),
        threadId: replyThreadId,
        messageId,
        text: `[Reply from ${replierName} (${botId})]:\n\n${answer.text}`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        senderThreadId: threadId,
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("delivering a bot's reply to its caller failed", {
          threadId,
          replyThreadId,
          cause,
        }).pipe(
          Effect.andThen(
            sql`UPDATE bot_audit SET outcome = 'failed'
              WHERE bot_id = ${botId} AND kind = 'reply' AND ref = ${runId}`,
          ),
        ),
      ),
    );
  });

  /** Posts a completed run's last answer to its conversation's channel, once. */
  const postAnswer = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const rows = yield* sql<{
      readonly bot_id: string;
      readonly channel: string;
      readonly conversation_key: string;
    }>`
      SELECT bot_id, channel, conversation_key FROM bot_conversation
      WHERE thread_id = ${threadId}
    `.pipe(NodeSqliteClient.readOnly);
    const conversation = rows[0];
    if (conversation === undefined || conversation.channel === BOT_T3_CHANNEL) return;
    const channel = channels.get(conversation.channel);
    if (channel === undefined && conversation.channel !== BotThreads.BOT_CHANNEL) return;
    const { runs, messages, turnItems } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "messages", "turnItems"],
      {
        runIds: [runId],
        messageRunIds: [runId],
        messageRoles: ["assistant"],
        turnItemRunId: runId,
        turnItemTypes: ["dynamic_tool"],
      },
    );
    const run = runs.find((candidate) => candidate.id === runId);
    if (run?.status !== "completed") return;
    if (messages.some((message) => message.streaming)) return;
    const answer = extractBotRunReply({ turnItems, messages, prefer: "assistant" });
    if (answer === undefined) return;
    const botId = BotId.make(conversation.bot_id);
    if (channel === undefined) {
      yield* replyToBotCaller({ botId, threadId, runId, userMessageId: run.userMessageId }, answer);
      return;
    }
    // A built-in behaviour's turn that found nothing worth saying stays in the bot's thread.
    const suppressed =
      parseSilentRoutineReply(answer.text).silent &&
      run.userMessageId.startsWith(`bot-wake:${botId}:behaviour:`);
    // The audit row is the once-only marker: a replayed or repeated update posts nothing.
    const at = yield* nowIso;
    const inserted = yield* sql<{ readonly audit_id: number }>`
      INSERT OR IGNORE INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${at}, ${botId}, NULL, ${conversation.channel}, 'reply',
        ${`thread:${threadId}`}, ${suppressed ? "suppressed" : "posted"}, ${runId})
      RETURNING audit_id
    `;
    if (inserted.length === 0 || suppressed) return;
    // Unreadable, the reply still says a bot posted it, just not for whom.
    const asker = yield* botThreads
      .askerForMessage(threadId, run.userMessageId)
      .pipe(Effect.orElseSucceed(() => undefined));
    const wakePrefix = `bot-wake:${botId}:`;
    yield* channel
      .reply({
        botId,
        conversationKey: conversation.conversation_key,
        threadId,
        text: answer.text,
        ...(run.userMessageId.startsWith(wakePrefix)
          ? { wakeId: run.userMessageId.slice(wakePrefix.length) }
          : {}),
        ...(asker === undefined ? {} : { asker }),
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("posting a bot's reply to its channel failed", { cause }).pipe(
            Effect.andThen(
              sql`UPDATE bot_audit SET outcome = 'failed'
                WHERE bot_id = ${botId} AND kind = 'reply' AND ref = ${runId}`,
            ),
          ),
        ),
      );
  });

  /** Asks the turn's asker once, when the request is pending and its card is projected. */
  const askIfDescribed = Effect.fnUntraced(function* (
    botId: BotId,
    threadId: ThreadId,
    requestId: RuntimeRequestId,
  ) {
    const context = yield* projections.getRuntimeResponseContext(threadId, requestId);
    const { request, item, node } = context;
    if (request === undefined || request.status !== "pending" || !isHeldRequest(request)) return;
    if (item?.type !== "approval_request") return;
    const asker = yield* botThreads.askerForRequest(threadId, requestId);
    const channel = channels.get(asker.channel);
    if (channel === undefined) return;
    const at = yield* nowIso;
    // The once-only marker; like every audit row it holds no message text.
    const inserted = yield* sql<{ readonly audit_id: number }>`
      INSERT OR IGNORE INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
      VALUES (${at}, ${botId}, ${askerRef(asker)}, ${asker.channel}, 'approval',
        ${`request:${request.id}:${request.kind}`}, 'posted', ${`${request.id}:posted`})
      RETURNING audit_id
    `;
    if (inserted.length === 0) return;
    const parentNodeId = node?.parentNodeId ?? null;
    const toolName =
      parentNodeId === null
        ? undefined
        : (yield* projections.getThreadRecords(threadId, ["turnItems"], {
            turnItemNodeIds: [parentNodeId],
          })).turnItems.flatMap((candidate) =>
            candidate.type === "dynamic_tool" && candidate.toolName !== null
              ? [candidate.toolName]
              : [],
          )[0];
    // An operator's Yes may also open a write window; anyone else answers Yes or No.
    const bot = yield* findBot(botId).pipe(Effect.orElseSucceed(() => undefined));
    const offered =
      bot !== undefined && BotAccessList.mayOpenWriteWindow(bot, asker)
        ? BotWriteWindows.offeredWriteWindows(bot.access?.maxWriteWindow)
        : [];
    yield* channel
      .askApproval({
        botId,
        asker,
        threadId,
        request,
        summary: approvalSummary(item.prompt, toolName),
        ...(offered.length > 1 ? { writeWindows: offered } : {}),
      })
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("asking a bot's asker for approval failed", { cause }),
        ),
      );
  });

  const writeThreadNotice = Effect.fnUntraced(function* (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly signal: string;
    readonly title: string;
    readonly message: string;
    readonly level: "info" | "warning" | "error";
  }) {
    if (Option.isNone(eventSink) || Option.isNone(ids)) return;
    const now = yield* DateTime.now;
    yield* eventSink.value.write({
      events: [
        {
          id: yield* ids.value.allocate.event({ threadId: input.threadId }),
          type: "turn-item.updated",
          threadId: input.threadId,
          runId: input.runId,
          occurredAt: now,
          payload: {
            id: ids.value.derive.runSignalTurnItem({ runId: input.runId, signal: input.signal }),
            threadId: input.threadId,
            runId: input.runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: input.title,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "system_notice",
            message: input.message,
            level: input.level,
          },
        },
      ],
    });
  });

  /** The bot's primary then its usable fallbacks, and a display name for each instance. */
  const failoverChainFor = Effect.fnUntraced(function* (bot: Bot) {
    const { instances, nameOf } = yield* listFailoverInstances({
      registry: providerInstances,
      adapters,
      named: [
        bot.modelSelection.instanceId,
        ...(bot.fallbackModelSelections ?? []).map((selection) => selection.instanceId),
      ],
    });
    const chain = botFailoverChain({
      primary: bot.modelSelection,
      fallbacks: bot.fallbackModelSelections,
      instances,
      requiresBotToolPolicy: bot.kind === "team",
    });
    return { chain, nameOf };
  });

  const readFailoverRecords = (threadId: ThreadId, messageRunIds: ReadonlyArray<RunId>) =>
    projections.getThreadRecords(threadId, ["runs", "turnItems", "messages"], {
      turnItemTypes: ["error"],
      messageRunIds,
      messageRoles: ["user"],
    });

  // A bot whose provider hit a limit moves to its next provider and resends the turn there.
  const failOverOnLimit = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const policy = yield* botThreads.forThread(threadId);
    if (policy === undefined) return;
    const bot = yield* findBot(policy.botId);
    if (bot === undefined || !bot.enabled) return;
    const records = yield* readFailoverRecords(threadId, [runId]);
    const run = records.runs.find((candidate) => candidate.id === runId);
    if (run?.status !== "failed") return;
    // Only the thread's latest turn; a later one already moved on.
    if (records.runs.some((other) => other.ordinal > run.ordinal)) return;
    const limit = providerLimitFromFailure(latestRootProviderFailure(run, records.turnItems));
    if (limit === null) return;
    const { chain, nameOf } = yield* failoverChainFor(bot);
    const decision = chooseFailover({
      chain,
      currentInstanceId: run.providerInstanceId,
      blocks: providerBlocksFromRuns(records),
      nowMs: DateTime.toEpochMillis(yield* DateTime.now),
    });
    if (decision.type === "none") return;
    const ref = `failover:${run.id}`;
    if (decision.type === "all_blocked") {
      yield* writeThreadNotice({
        threadId,
        runId: run.id,
        signal: "bot-failover",
        title: "Every provider is limited",
        message: allBlockedNotice(decision.earliestResetMs),
        level: "warning",
      });
      yield* audit({
        botId: bot.id,
        kind: "admin",
        subject: "provider-failover",
        outcome: "all-blocked",
        ref,
      });
      return;
    }
    const fromName = nameOf(run.providerInstanceId);
    const toName = nameOf(decision.to.instanceId);
    const summary = failoverNotice({ fromName, toName, limit });
    const originalText =
      records.messages.find((message) => message.id === run.userMessageId)?.text ?? "";
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`bot-failover:${run.id}`),
      messageId: MessageId.make(`bot-failover:${run.id}`),
      threadId,
      text: failoverContinuationText({ fromName, toName, limit, originalText }),
      attachments: [],
      modelSelection: decision.to,
      stopBackgroundWork: true,
      notification: {
        source: { kind: "system" },
        outcome: "updated",
        summary,
        detail: summary,
      },
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
    });
    yield* audit({
      botId: bot.id,
      kind: "admin",
      subject: "provider-failover",
      outcome: `${run.providerInstanceId}->${decision.to.instanceId}`,
      ref,
    });
  });

  /**
   * At a turn boundary, the model the bot's thread should move to: a higher-priority provider
   * whose limit has lifted, or the model set in the bot's settings since the last turn.
   */
  const switchBackSelection = Effect.fnUntraced(function* (bot: Bot, threadId: ThreadId) {
    const records = yield* readFailoverRecords(threadId, []);
    const latest = records.runs
      .filter((run) => run.status !== "queued")
      .reduce<(typeof records.runs)[number] | undefined>(
        (best, run) => (best === undefined || run.ordinal > best.ordinal ? run : best),
        undefined,
      );
    if (latest === undefined) return undefined;
    const primary = bot.modelSelection;
    const onPrimaryInstance = latest.providerInstanceId === primary.instanceId;
    if (onPrimaryInstance && latest.modelSelection.model === primary.model) return undefined;
    const blocks = providerBlocksFromRuns(records);
    const { chain, nameOf } = yield* failoverChainFor(bot);
    const selection = onPrimaryInstance
      ? primary
      : chooseSwitchBack({
          chain,
          currentInstanceId: latest.providerInstanceId,
          blocks,
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
        });
    if (selection === undefined) return undefined;
    const fromName = nameOf(latest.providerInstanceId);
    const toName = nameOf(selection.instanceId);
    // A provider that hit a limit on this thread is coming back; otherwise the settings changed.
    return blocks.has(selection.instanceId)
      ? {
          selection,
          fromRunId: latest.id,
          title: "Switched back",
          notice: switchBackNotice({ fromName, toName }),
          subject: "provider-switch-back",
          outcome: `${latest.providerInstanceId}->${selection.instanceId}`,
        }
      : {
          selection,
          fromRunId: latest.id,
          title: "Model changed",
          notice: `Now using ${toName} (${selection.model}), as set in this bot's settings.`,
          subject: "provider-settings-applied",
          outcome: `${latest.providerInstanceId}:${latest.modelSelection.model}->${selection.instanceId}:${selection.model}`,
        };
  });

  // Runs for every domain event; most return after one indexed lookup.
  const handle: BotService["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "runtime-request.updated") {
        const policy = yield* botThreads.forThread(event.threadId);
        if (policy === undefined || !isHeldRequest(event.payload)) return;
        const request = event.payload;
        if (request.status === "pending") {
          const asker = yield* botThreads.askerForRequest(event.threadId, request.id);
          yield* audit({
            botId: policy.botId,
            kind: "approval",
            subject: `request:${request.id}:${request.kind}`,
            outcome: "asked",
            asker,
            ref: `${request.id}:asked`,
          });
          yield* timeOutLater(policy.botId, event.threadId, request);
          yield* askIfDescribed(policy.botId, event.threadId, request.id);
          return;
        }
        yield* audit({
          botId: policy.botId,
          kind: "approval",
          subject: `request:${request.id}:${request.kind}`,
          outcome: request.decision ?? request.status,
          ref: `${request.id}:${request.status}`,
        });
        return;
      }
      // Providers report a request before the card describing it; the question waits for both.
      if (event.type === "turn-item.updated" && event.payload.type === "approval_request") {
        const policy = yield* botThreads.forThread(event.threadId);
        if (policy === undefined) return;
        yield* askIfDescribed(policy.botId, event.threadId, event.payload.requestId);
        return;
      }
      // A bot answers once per finished turn; its working messages stay in the bot thread. The run
      // can complete before its last message stops streaming, so whichever comes last posts.
      if (event.type === "run.updated") {
        // A model call per turn; the event stream must not wait on it.
        if (Option.isSome(activity)) {
          yield* Effect.forkIn(activity.value.observe(event), serviceScope);
        }
        if (event.payload.status === "completed")
          yield* postAnswer(event.threadId, event.payload.id);
        if (event.payload.status === "failed") {
          yield* failOverOnLimit(event.threadId, event.payload.id).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("bot provider failover failed", {
                threadId: event.threadId,
                cause,
              }),
            ),
          );
        }
        return;
      }
      if (event.type === "message.updated") {
        const message = event.payload;
        if (message.role === "assistant" && !message.streaming && message.runId !== null) {
          yield* postAnswer(event.threadId, message.runId);
        }
        return;
      }
      if (event.type === "turn-item.updated") {
        const item = event.payload;
        if (!AUDITED_TOOL_ITEMS.has(item.type)) return;
        if (item.status !== "completed" && item.status !== "failed") return;
        const policy = yield* botThreads.forThread(event.threadId);
        if (policy === undefined) return;
        const refusal =
          item.status === "failed" && item.type === "dynamic_tool"
            ? gatewayRefusal(item.output)
            : undefined;
        yield* audit({
          botId: policy.botId,
          kind: "tool",
          subject:
            item.type === "dynamic_tool" ? `dynamic_tool:${item.toolName ?? "unknown"}` : item.type,
          outcome: refusal === undefined ? item.status : `refused:${refusal}`,
          ref: item.id,
        });
      }
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("recording a bot event failed", { threadId: event.threadId, cause }),
        ),
      ),
  );

  // A restart must not leave a held request open past its deadline.
  const sweepPending = Effect.fnUntraced(function* () {
    for (const threadId of yield* conversationThreadIds()) {
      const policy = yield* botThreads.forThread(threadId);
      if (policy === undefined) continue;
      if ((yield* projections.findThread(threadId)) === null) continue;
      const { runtimeRequests } = yield* projections.getThreadRecords(
        threadId,
        ["runtimeRequests"],
        { runtimeRequestStatuses: ["pending"] },
      );
      for (const request of runtimeRequests) {
        if (isHeldRequest(request)) yield* timeOutLater(policy.botId, threadId, request);
      }
    }
  });

  /** Best effort, alongside the behaviour sweep: scratch files expire after about an hour. */
  const pruneScratchFolders = Effect.fnUntraced(
    function* () {
      if (Option.isNone(workspace)) return;
      const rows = yield* sql<BotRow>`
        SELECT bot.*, NULL AS latest_thread_id FROM bot
      `.pipe(NodeSqliteClient.readOnly);
      for (const row of rows) {
        const bot = yield* decodeRow(row).pipe(Effect.option);
        if (Option.isSome(bot) && bot.value.brainPath !== undefined) {
          yield* workspace.value.pruneScratch(bot.value.brainPath);
        }
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("pruning bots' scratch folders failed", { cause }),
    ),
  );

  const start: BotService["Service"]["start"] = Effect.fn("BotService.start")(function* () {
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, handle).pipe(
        Effect.catchCause((cause) => Effect.logWarning("bot event stream failed", { cause })),
      ),
    );
    if (Option.isSome(behaviourRunner)) {
      const runner = behaviourRunner.value;
      yield* forkParked(
        runner
          .sweep(wake)
          .pipe(
            Effect.andThen(pruneScratchFolders()),
            Effect.repeat(Schedule.spaced(BEHAVIOUR_SWEEP_INTERVAL)),
          ),
      );
    }
    // After the subscription, so a request opened during the sweep is still seen.
    yield* forkParked(
      sweepPending().pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("sweeping held bot approvals failed", { cause }),
        ),
      ),
    );
    yield* forkParked(recoverPendingOnboarding());
  });

  return BotService.of({
    list,
    upsert,
    setEnabled,
    answerOwnerGatewayOffer,
    answerConfigureTruHubOffer,
    answerFullAccessOffer,
    delete: remove,
    wake,
    message,
    wakeOwnerThread,
    runProactiveNow,
    answerApproval,
    writeGrants,
    endWriteGrant,
    brainFiles,
    brainFileRead,
    brainFileWrite,
    start,
    handle,
  });
});

export const layer = Layer.effect(BotService, make);
