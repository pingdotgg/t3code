// @effect-diagnostics effectFnOpportunity:off catchToIgnore:off anyUnknownInErrorContext:off -- thin RPC boundary delegates ownership of domain errors and keeps wrappers deliberately uniform.
import {
  BotPlatformError,
  CommandId,
  isProviderAvailable,
  ProjectId,
  ProviderInstanceId,
  type BotPlatformPushEvent,
  type BotPlatformRpcSchemas,
  type BotTrigger,
  type BotUsageRecordItem,
  type ModelSelection,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  BotPlatformEventBus,
  BotWorkspaceContextRegistry,
  makeBotSystemMcpRuntime,
} from "@t3tools/bot-core/server/BotPlatformShared";
import * as BotCockpitServiceModule from "@t3tools/bot-core/cockpit/BotCockpitService";
import * as BotDecisionServiceModule from "@t3tools/bot-core/decisions/BotDecisionService";
import * as BotLoopServiceModule from "@t3tools/bot-core/loops/BotLoopService";
import * as BotRegistryServiceModule from "@t3tools/bot-core/registry/BotRegistryService";
import * as BotSessionServiceModule from "@t3tools/bot-core/sessions/BotSessionService";
import * as BotMemoryServiceModule from "@t3tools/bot-core/memory/BotMemoryService";
import * as BotMemoryReviewerModule from "@t3tools/bot-core/memory/BotMemoryReviewer";
import * as BotMcpConnectionsServiceModule from "@t3tools/bot-core/mcp/connections";
import * as BotUsageLogServiceModule from "@t3tools/bot-core/telemetry/BotUsageLogService";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Stream from "effect/Stream";

import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ServerConfig from "../config.ts";
import {
  formatBotWorkspaceContextBlock,
  makeBotT3AppBridge,
  type BotT3AppBridge,
} from "./BotT3AppBridge.ts";
import { BOT_T3_CODE_SERVICE_KEY, type BotSystemMcpRuntime } from "@t3tools/bot-core/mcp/system";

const BOT_SESSION_ALLOWED_DRIVERS: ReadonlySet<string> = new Set([
  "claudeAgent",
  "antigravity",
  "pi",
  "acpRegistry",
]);

// Automatic fallback stays on native bot engines; local ACP harnesses are opt-in per bot so
// bots never silently fall back onto unisolated remote ACP registry coding CLIs.
const BOT_SESSION_FALLBACK_DRIVER_RANK: Readonly<Record<string, number>> = {
  claudeAgent: 0,
  antigravity: 1,
  pi: 2,
};

const FALLBACK_BOT_MODEL_SELECTION: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-haiku-5-5",
};

const isEnabledBotModelSelection = (
  selection: ModelSelection,
  snapshots: ReadonlyArray<ServerProvider>,
): boolean => {
  if (snapshots.length === 0) return true;
  const match = snapshots.find((snapshot) => snapshot.instanceId === selection.instanceId);
  if (match === undefined) return false;
  return BOT_SESSION_ALLOWED_DRIVERS.has(match.driver) && match.enabled === true;
};

/**
 * Resolves the model selection for a new bot session. Prefers the active thread's current model
 * (when the user switched models in the composer), then the bot profile's saved model, then the
 * highest-ranked enabled bot engine (Claude Code -> Antigravity -> Pi -> local ACP harness, never Codex).
 */
export const resolveBotSessionModelSelection = (
  preferred: ModelSelection | null,
  snapshots: ReadonlyArray<ServerProvider>,
  activeThreadModel: ModelSelection | null = null,
):
  | { readonly ok: true; readonly modelSelection: ModelSelection }
  | { readonly ok: false; readonly detail: string } => {
  if (activeThreadModel !== null && isEnabledBotModelSelection(activeThreadModel, snapshots)) {
    return { ok: true, modelSelection: activeThreadModel };
  }

  if (preferred !== null && isEnabledBotModelSelection(preferred, snapshots)) {
    return { ok: true, modelSelection: preferred };
  }

  const enabledCandidates = snapshots
    .filter(
      (snapshot) =>
        Object.hasOwn(BOT_SESSION_FALLBACK_DRIVER_RANK, snapshot.driver) &&
        snapshot.enabled === true &&
        isProviderAvailable(snapshot),
    )
    .toSorted(
      (left, right) =>
        (BOT_SESSION_FALLBACK_DRIVER_RANK[left.driver] ?? 99) -
        (BOT_SESSION_FALLBACK_DRIVER_RANK[right.driver] ?? 99),
    );

  for (const snapshot of enabledCandidates) {
    const model =
      snapshot.models.find((entry) => entry.isLegacy !== true && entry.slug.trim().length > 0) ??
      snapshot.models.find((entry) => entry.slug.trim().length > 0);
    if (model !== undefined) {
      return {
        ok: true,
        modelSelection: {
          instanceId: snapshot.instanceId,
          model: model.slug,
        },
      };
    }
  }

  if (snapshots.length > 0) {
    return {
      ok: false,
      detail:
        "No bot engine (Claude Code, Antigravity, Pi, or a local ACP harness) is enabled in Settings. Enable one to start a session.",
    };
  }
  return { ok: true, modelSelection: FALLBACK_BOT_MODEL_SELECTION };
};

const isBotPlatformError = Schema.is(BotPlatformError);

const rpcError = (error: unknown) =>
  isBotPlatformError(error)
    ? error
    : new BotPlatformError({
        detail: error instanceof Error ? error.message : String(error),
      });
const mapRpcError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(rpcError));
const publish = (events: BotPlatformEventBus["Service"], type: BotPlatformPushEvent["type"]) =>
  events.publish({ type });

// Webhook keys are trigger credentials; they never cross the RPC boundary in either direction.
const McpToolProposedActionSchema = Schema.fromJsonString(
  Schema.Struct({
    serviceKey: Schema.String,
    toolName: Schema.String,
    arguments: Schema.optional(Schema.Unknown),
  }),
);
const decodeMcpToolProposedAction = Schema.decodeUnknownOption(McpToolProposedActionSchema);

const redactTriggerKey = (trigger: BotTrigger): BotTrigger => ({ ...trigger, webhookKey: null });

export class BotPlatformServer extends Context.Service<
  BotPlatformServer,
  {
    readonly botsList: (
      input: typeof BotPlatformRpcSchemas.botsList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.botsList.output.Type, BotPlatformError>;
    readonly botsCreate: (
      input: typeof BotPlatformRpcSchemas.botsCreate.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.botsCreate.output.Type, BotPlatformError>;
    readonly botsUpdate: (
      input: typeof BotPlatformRpcSchemas.botsUpdate.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.botsUpdate.output.Type, BotPlatformError>;
    readonly botsDelete: (
      input: typeof BotPlatformRpcSchemas.botsDelete.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.botsDelete.output.Type, BotPlatformError>;
    readonly botsSetRosterPrefs: (
      input: typeof BotPlatformRpcSchemas.botsSetRosterPrefs.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.botsSetRosterPrefs.output.Type,
      BotPlatformError
    >;
    readonly botsSetPrimary: (
      input: typeof BotPlatformRpcSchemas.botsSetPrimary.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.botsSetPrimary.output.Type, BotPlatformError>;
    readonly sectionsList: (
      input: typeof BotPlatformRpcSchemas.sectionsList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.sectionsList.output.Type, BotPlatformError>;
    readonly sectionsCreate: (
      input: typeof BotPlatformRpcSchemas.sectionsCreate.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.sectionsCreate.output.Type, BotPlatformError>;
    readonly sectionsUpdate: (
      input: typeof BotPlatformRpcSchemas.sectionsUpdate.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.sectionsUpdate.output.Type, BotPlatformError>;
    readonly sectionsDelete: (
      input: typeof BotPlatformRpcSchemas.sectionsDelete.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.sectionsDelete.output.Type, BotPlatformError>;
    readonly projectBindingsSet: (
      input: typeof BotPlatformRpcSchemas.projectBindingsSet.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.projectBindingsSet.output.Type,
      BotPlatformError
    >;
    readonly projectBindingsList: (
      input: typeof BotPlatformRpcSchemas.projectBindingsList.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.projectBindingsList.output.Type,
      BotPlatformError
    >;
    readonly sessionsGetMainConversation: (
      input: typeof BotPlatformRpcSchemas.sessionsGetMainConversation.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.sessionsGetMainConversation.output.Type,
      BotPlatformError
    >;
    readonly sessionsStartNewSession: (
      input: typeof BotPlatformRpcSchemas.sessionsStartNewSession.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.sessionsStartNewSession.output.Type,
      BotPlatformError
    >;
    readonly sessionsList: (
      input: typeof BotPlatformRpcSchemas.sessionsList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.sessionsList.output.Type, BotPlatformError>;
    readonly sessionsSearchHistory: (
      input: typeof BotPlatformRpcSchemas.sessionsSearchHistory.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.sessionsSearchHistory.output.Type,
      BotPlatformError
    >;
    readonly memoryList: (
      input: typeof BotPlatformRpcSchemas.memoryList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.memoryList.output.Type, BotPlatformError>;
    readonly memoryCreate: (
      input: typeof BotPlatformRpcSchemas.memoryCreate.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.memoryCreate.output.Type, BotPlatformError>;
    readonly memoryUpdate: (
      input: typeof BotPlatformRpcSchemas.memoryUpdate.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.memoryUpdate.output.Type, BotPlatformError>;
    readonly memoryPause: (
      input: typeof BotPlatformRpcSchemas.memoryPause.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.memoryPause.output.Type, BotPlatformError>;
    readonly memoryRestore: (
      input: typeof BotPlatformRpcSchemas.memoryRestore.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.memoryRestore.output.Type, BotPlatformError>;
    readonly memoryForget: (
      input: typeof BotPlatformRpcSchemas.memoryForget.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.memoryForget.output.Type, BotPlatformError>;
    readonly memoryRecall: (
      input: typeof BotPlatformRpcSchemas.memoryRecall.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.memoryRecall.output.Type, BotPlatformError>;
    readonly memoryGetReviewSettings: (
      input: typeof BotPlatformRpcSchemas.memoryGetReviewSettings.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.memoryGetReviewSettings.output.Type,
      BotPlatformError
    >;
    readonly memorySetReviewSettings: (
      input: typeof BotPlatformRpcSchemas.memorySetReviewSettings.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.memorySetReviewSettings.output.Type,
      BotPlatformError
    >;
    readonly connectionsList: (
      input: typeof BotPlatformRpcSchemas.connectionsList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.connectionsList.output.Type, BotPlatformError>;
    readonly connectionsAdd: (
      input: typeof BotPlatformRpcSchemas.connectionsAdd.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.connectionsAdd.output.Type, BotPlatformError>;
    readonly connectionsRefresh: (
      input: typeof BotPlatformRpcSchemas.connectionsRefresh.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.connectionsRefresh.output.Type,
      BotPlatformError
    >;
    readonly connectionsRemove: (
      input: typeof BotPlatformRpcSchemas.connectionsRemove.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.connectionsRemove.output.Type,
      BotPlatformError
    >;
    readonly connectionsSetBotSwitch: (
      input: typeof BotPlatformRpcSchemas.connectionsSetBotSwitch.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.connectionsSetBotSwitch.output.Type,
      BotPlatformError
    >;
    readonly signInStart: (
      input: typeof BotPlatformRpcSchemas.signInStart.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.signInStart.output.Type, BotPlatformError>;
    readonly signInOpen: (
      input: typeof BotPlatformRpcSchemas.signInOpen.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.signInOpen.output.Type, BotPlatformError>;
    readonly signInFinish: (
      input: typeof BotPlatformRpcSchemas.signInFinish.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.signInFinish.output.Type, BotPlatformError>;
    readonly signInCancel: (
      input: typeof BotPlatformRpcSchemas.signInCancel.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.signInCancel.output.Type, BotPlatformError>;
    readonly signInRestart: (
      input: typeof BotPlatformRpcSchemas.signInRestart.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.signInRestart.output.Type, BotPlatformError>;
    readonly signInList: (
      input: typeof BotPlatformRpcSchemas.signInList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.signInList.output.Type, BotPlatformError>;
    readonly botsMarkRead: (
      input: typeof BotPlatformRpcSchemas.botsMarkRead.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.botsMarkRead.output.Type, BotPlatformError>;
    readonly cockpitRead: (
      input: typeof BotPlatformRpcSchemas.cockpitRead.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.cockpitRead.output.Type, BotPlatformError>;
    readonly stateList: (
      input: typeof BotPlatformRpcSchemas.stateList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.stateList.output.Type, BotPlatformError>;
    readonly stateSet: (
      input: typeof BotPlatformRpcSchemas.stateSet.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.stateSet.output.Type, BotPlatformError>;
    readonly stateDelete: (
      input: typeof BotPlatformRpcSchemas.stateDelete.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.stateDelete.output.Type, BotPlatformError>;
    readonly decisionsList: (
      input: typeof BotPlatformRpcSchemas.decisionsList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.decisionsList.output.Type, BotPlatformError>;
    readonly decisionsResolve: (
      input: typeof BotPlatformRpcSchemas.decisionsResolve.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.decisionsResolve.output.Type, BotPlatformError>;
    readonly autonomyGetPolicy: (
      input: typeof BotPlatformRpcSchemas.autonomyGetPolicy.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.autonomyGetPolicy.output.Type,
      BotPlatformError
    >;
    readonly autonomySetPolicy: (
      input: typeof BotPlatformRpcSchemas.autonomySetPolicy.input.Type,
    ) => Effect.Effect<
      typeof BotPlatformRpcSchemas.autonomySetPolicy.output.Type,
      BotPlatformError
    >;
    readonly triggersList: (
      input: typeof BotPlatformRpcSchemas.triggersList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.triggersList.output.Type, BotPlatformError>;
    readonly triggersCreate: (
      input: typeof BotPlatformRpcSchemas.triggersCreate.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.triggersCreate.output.Type, BotPlatformError>;
    readonly triggersUpdate: (
      input: typeof BotPlatformRpcSchemas.triggersUpdate.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.triggersUpdate.output.Type, BotPlatformError>;
    readonly triggersDelete: (
      input: typeof BotPlatformRpcSchemas.triggersDelete.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.triggersDelete.output.Type, BotPlatformError>;
    readonly triggersRunNow: (
      input: typeof BotPlatformRpcSchemas.triggersRunNow.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.triggersRunNow.output.Type, BotPlatformError>;
    readonly workersList: (
      input: typeof BotPlatformRpcSchemas.workersList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.workersList.output.Type, BotPlatformError>;
    readonly loopRunsList: (
      input: typeof BotPlatformRpcSchemas.loopRunsList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.loopRunsList.output.Type, BotPlatformError>;
    readonly usageRecord: (
      input: typeof BotPlatformRpcSchemas.usageRecord.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.usageRecord.output.Type, BotPlatformError>;
    readonly usageList: (
      input: typeof BotPlatformRpcSchemas.usageList.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.usageList.output.Type, BotPlatformError>;
    readonly usageSummary: (
      input: typeof BotPlatformRpcSchemas.usageSummary.input.Type,
    ) => Effect.Effect<typeof BotPlatformRpcSchemas.usageSummary.output.Type, BotPlatformError>;
    readonly subscribe: Stream.Stream<BotPlatformPushEvent>;
    readonly botMcpRuntime: BotSystemMcpRuntime;
    readonly t3AppBridge: BotT3AppBridge;
  }
>()("t3/botPlatform/BotPlatformServer") {}

export const layer = Layer.effect(
  BotPlatformServer,
  Effect.gen(function* () {
    const registry = yield* BotRegistryServiceModule.BotRegistryService;
    const sessions = yield* BotSessionServiceModule.BotSessionService;
    const cockpit = yield* BotCockpitServiceModule.BotCockpitService;
    const decisions = yield* BotDecisionServiceModule.BotDecisionService;
    const loops = yield* BotLoopServiceModule.BotLoopService;
    const memory = yield* BotMemoryServiceModule.BotMemoryService;
    const reviewer = yield* BotMemoryReviewerModule.BotMemoryReviewer;
    const connections = yield* BotMcpConnectionsServiceModule.BotMcpConnectionsService;
    const events = yield* BotPlatformEventBus;
    const projectsOption = yield* Effect.serviceOption(ProjectService.ProjectService);
    const providerRegistryOption = yield* Effect.serviceOption(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
    );
    const launchThreadOption = yield* Effect.serviceOption(ThreadLaunchService.ThreadLaunchService);
    const threadProjectionsOption = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
    const mcpSessionsOption = yield* Effect.serviceOption(McpSessionRegistry.McpSessionRegistry);
    const workspaceContextRegistryOption = yield* Effect.serviceOption(BotWorkspaceContextRegistry);
    const usageLogOption = yield* Effect.serviceOption(BotUsageLogServiceModule.BotUsageLogService);
    // Telemetry is strictly observational: best-effort writes that never block or fail an RPC.
    const trackUsage = (event: BotUsageRecordItem) =>
      usageLogOption._tag === "Some" ? usageLogOption.value.recordBestEffort(event) : Effect.void;
    const config = yield* ServerConfig.ServerConfig;
    const random = yield* SecureRandom.SecureRandom;
    const serverScope = yield* Effect.scope;
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    yield* connections.expireStaleCards(nowIso).pipe(
      Effect.tap(() => publish(events, "signInCardChanged")),
      Effect.catchCause(() => Effect.void),
    );
    yield* decisions.expireStaleDecisions(nowIso).pipe(
      Effect.tap((expired) => (expired > 0 ? publish(events, "decisionsChanged") : Effect.void)),
      Effect.catchCause(() => Effect.void),
    );
    const tick = Effect.gen(function* () {
      const at = DateTime.formatIso(yield* DateTime.now);
      const expired = yield* connections.expireStaleCards(at);
      if (expired > 0) yield* publish(events, "signInCardChanged");
      const expiredDecisions = yield* decisions.expireStaleDecisions(at);
      if (expiredDecisions > 0) yield* publish(events, "decisionsChanged");
      const botList = yield* registry.listBots();
      const maxRunsPerDayByBot = new Map<string, number>();
      for (const bot of botList.bots) {
        const policy = yield* decisions.getAutonomyPolicy({ botId: bot.id });
        maxRunsPerDayByBot.set(bot.id, policy.maxRunsPerDay);
      }
      const claimed = yield* loops.claimDueTriggers({
        nowIso: at,
        maxRunsPerDayByBot: (botId) =>
          maxRunsPerDayByBot.get(botId) ?? BotDecisionServiceModule.DEFAULT_MAX_RUNS_PER_DAY,
      });
      if (claimed.length > 0) {
        yield* publish(events, "loopsChanged");
        yield* trackUsage({
          surface: "server",
          category: "loop",
          eventType: "loop.due_claimed",
          payload: { count: claimed.length },
        });
      }
      yield* reviewer.evaluateDueBots(at);
    }).pipe(Effect.catchCause(() => Effect.void));
    yield* Effect.repeat(tick, Schedule.spaced("30 seconds")).pipe(Effect.forkScoped);

    const t3AppBridge = makeBotT3AppBridge({
      registry,
      sessions,
      port: config.port,
      ...(projectsOption._tag === "Some" ? { projects: projectsOption.value } : {}),
      ...(threadProjectionsOption._tag === "Some"
        ? {
            threads: {
              getShellSnapshot: () =>
                threadProjectionsOption.value.getShellSnapshot({ location: "active" }),
              countPendingRequests: (threadId) =>
                threadProjectionsOption.value
                  .getThreadRecords(threadId, ["runtimeRequests"], {
                    runtimeRequestStatuses: ["pending"],
                  })
                  .pipe(
                    Effect.map((records) => records.runtimeRequests.length),
                    Effect.orElseSucceed(() => 0),
                  ),
            },
          }
        : {}),
      ...(mcpSessionsOption._tag === "Some" ? { mcpSessions: mcpSessionsOption.value } : {}),
    });

    if (workspaceContextRegistryOption._tag === "Some") {
      yield* workspaceContextRegistryOption.value.register((botId) =>
        t3AppBridge.workContext({ botId }).pipe(
          Effect.map(formatBotWorkspaceContextBlock),
          Effect.orElseSucceed(() => null),
        ),
      );
    }

    const userActor = { author: "user" as const, via: "app" as const };
    const botsChanged = publish(events, "botsChanged");
    const memoryChanged = publish(events, "memoryChanged");
    const connectionsChanged = publish(events, "connectionsChanged");
    const signInCardChanged = publish(events, "signInCardChanged");
    const cockpitChanged = publish(events, "cockpitChanged");
    const decisionsChanged = publish(events, "decisionsChanged");
    const loopsChanged = publish(events, "loopsChanged");

    const service = BotPlatformServer.of({
      botsList: () => mapRpcError(registry.listBots()),
      botsCreate: (input) =>
        mapRpcError(
          registry.createBot(input).pipe(
            Effect.tap(() => botsChanged),
            Effect.tap((result) =>
              trackUsage({
                surface: "server",
                category: "bot",
                eventType: "bot.created",
                botId: result.bot.id,
              }),
            ),
          ),
        ),
      botsUpdate: (input) =>
        mapRpcError(
          registry.updateBot(input).pipe(
            Effect.tap(() => botsChanged),
            Effect.tap(() =>
              trackUsage({
                surface: "server",
                category: "bot",
                eventType: "bot.updated",
                botId: input.botId,
              }),
            ),
          ),
        ),
      botsDelete: (input) =>
        mapRpcError(
          registry.deleteBot(input).pipe(
            Effect.tap(() => botsChanged),
            Effect.tap(() =>
              trackUsage({
                surface: "server",
                category: "bot",
                eventType: "bot.deleted",
                botId: input.botId,
              }),
            ),
          ),
        ),
      botsSetRosterPrefs: (input) =>
        mapRpcError(registry.setRosterPrefs(input).pipe(Effect.tap(() => botsChanged))),
      botsSetPrimary: (input) =>
        mapRpcError(registry.setPrimary(input).pipe(Effect.tap(() => botsChanged))),
      sectionsList: () => mapRpcError(registry.listSections()),
      sectionsCreate: (input) =>
        mapRpcError(registry.createSection(input).pipe(Effect.tap(() => botsChanged))),
      sectionsUpdate: (input) =>
        mapRpcError(registry.updateSection(input).pipe(Effect.tap(() => botsChanged))),
      sectionsDelete: (input) =>
        mapRpcError(registry.deleteSection(input).pipe(Effect.tap(() => botsChanged))),
      projectBindingsSet: (input) =>
        mapRpcError(registry.setProjectBindings(input).pipe(Effect.tap(() => botsChanged))),
      projectBindingsList: (input) => mapRpcError(registry.listProjectBindings(input)),
      sessionsGetMainConversation: (input) => mapRpcError(sessions.getMainConversation(input)),
      sessionsStartNewSession: (input) =>
        mapRpcError(
          Effect.gen(function* () {
            const bot = yield* registry.getBot(input.botId);
            const conversation = yield* sessions.getMainConversation({ botId: input.botId });
            const existingMain =
              conversation.sessions.find((s) => s.id === conversation.activeSessionId) ??
              conversation.sessions.at(-1);
            const existingLiveThread =
              existingMain !== undefined && threadProjectionsOption._tag === "Some"
                ? yield* threadProjectionsOption.value
                    .findThread(existingMain.threadId)
                    .pipe(Effect.orElseSucceed(() => null))
                : null;

            // Fast in-place path: keep one continuous thread, rotate to a new bot_sessions row in
            // SQLite, arm freshContext for the next turn, and run memory review in the background.
            if (
              existingMain !== undefined &&
              existingLiveThread !== null &&
              existingLiveThread.deletedAt === null
            ) {
              if (existingMain.endedAt === null && existingMain.pendingFreshContext === true) {
                return { session: existingMain, endedSession: null };
              }
              const result = yield* sessions.startNewSession({
                botId: input.botId,
                threadId: existingMain.threadId,
                title: input.title,
                markPendingFreshContext: true,
              });
              yield* memory
                .markContextReset(existingMain.threadId)
                .pipe(Effect.ignoreCause({ log: true }));
              if (result.endedSession !== null) {
                yield* reviewer
                  .triggerImmediateReview({
                    botId: input.botId,
                    threadId: result.endedSession.threadId,
                  })
                  .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(serverScope));
              }
              yield* trackUsage({
                surface: "server",
                category: "bot",
                eventType: "bot.session_started",
                botId: input.botId,
                sessionId: result.session.id,
                threadId: result.session.threadId,
                // Engine metadata only; prompts never enter usage telemetry.
                payload:
                  bot.modelSelection === null
                    ? {}
                    : {
                        instanceId: bot.modelSelection.instanceId,
                        model: bot.modelSelection.model,
                      },
              });
              yield* botsChanged;
              return result;
            }

            if (projectsOption._tag !== "Some") {
              return yield* new BotPlatformError({ detail: "Project service is unavailable." });
            }
            if (launchThreadOption._tag !== "Some") {
              return yield* new BotPlatformError({
                detail: "Thread launch service is unavailable.",
              });
            }
            const snapshots: ReadonlyArray<ServerProvider> =
              providerRegistryOption._tag === "Some"
                ? yield* providerRegistryOption.value.listInstances.pipe(
                    Effect.flatMap((instances) =>
                      Effect.forEach(instances, (instance) =>
                        instance.snapshot.getSnapshot.pipe(Effect.option),
                      ),
                    ),
                    Effect.map((items) =>
                      items.flatMap((item) => (item._tag === "Some" ? [item.value] : [])),
                    ),
                    Effect.orElseSucceed(() => [] as ReadonlyArray<ServerProvider>),
                  )
                : [];
            const resolvedModel = resolveBotSessionModelSelection(bot.modelSelection, snapshots);
            if (!resolvedModel.ok) {
              return yield* new BotPlatformError({ detail: resolvedModel.detail });
            }
            if (
              bot.modelSelection !== null &&
              (bot.modelSelection.instanceId !== resolvedModel.modelSelection.instanceId ||
                bot.modelSelection.model !== resolvedModel.modelSelection.model)
            ) {
              yield* registry
                .updateBot({ botId: bot.id, modelSelection: resolvedModel.modelSelection })
                .pipe(Effect.ignoreCause({ log: true }));
            }
            // Main bot sessions always live in the bot's own dedicated `project:bot:<id>` project,
            // never inside a user project bound for work context.
            const dedicatedProjectId = ProjectId.make(`project:bot:${bot.id}`);
            const bootstrapped = yield* projectsOption.value.bootstrap({
              commandId: CommandId.make(`bot-project:${yield* random.uuidV4()}`),
              projectId: dedicatedProjectId,
              title: `Bot: ${bot.name}`,
              workspaceRoot: bot.workspacePath,
              createWorkspaceRootIfMissing: true,
              defaultModelSelection: resolvedModel.modelSelection,
              scripts: [],
              trackedFolders: [],
            });
            const launched = yield* launchThreadOption.value
              .launch({
                commandId: CommandId.make(`bot-session:${yield* random.uuidV4()}`),
                projectId: bootstrapped.project.id,
                title: `${bot.name} session`,
                modelSelection: resolvedModel.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                workspaceStrategy: { type: "root" },
                createdBy: "system",
                creationSource: "server",
                generateTitle: false,
              })
              .pipe(
                Effect.mapError((error) =>
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  error._tag === "ThreadManagementProviderInstanceDisabledError"
                    ? new BotPlatformError({
                        detail: `Engine "${resolvedModel.modelSelection.instanceId}" is disabled in Settings. Enable it in Settings or switch this bot's engine in Bot details.`,
                      })
                    : error,
                ),
              );
            const result = yield* sessions.startNewSession({
              botId: input.botId,
              threadId: launched.threadId,
              title: input.title,
            });
            if (result.endedSession !== null) {
              yield* reviewer
                .triggerImmediateReview({
                  botId: input.botId,
                  threadId: result.endedSession.threadId,
                })
                .pipe(Effect.ignoreCause({ log: true }), Effect.forkIn(serverScope));
            }
            yield* trackUsage({
              surface: "server",
              category: "bot",
              eventType: "bot.session_started",
              botId: input.botId,
              sessionId: result.session.id,
              threadId: result.session.threadId,
              // Engine metadata only; prompts never enter usage telemetry.
              payload: {
                instanceId: resolvedModel.modelSelection.instanceId,
                model: resolvedModel.modelSelection.model,
              },
            });
            yield* botsChanged;
            return result;
          }),
        ),
      sessionsList: (input) => mapRpcError(sessions.listSessions(input)),
      sessionsSearchHistory: (input) => mapRpcError(sessions.searchHistory(input)),
      memoryList: (input) => mapRpcError(memory.listFacts(input)),
      memoryCreate: (input) =>
        mapRpcError(
          memory.createFact(input, userActor).pipe(
            Effect.map((fact) => ({ fact })),
            Effect.tap(() => memoryChanged),
          ),
        ),
      memoryUpdate: (input) =>
        mapRpcError(
          memory.updateFact(input, userActor).pipe(
            Effect.map((fact) => ({ fact })),
            Effect.tap(() => memoryChanged),
          ),
        ),
      memoryPause: (input) =>
        mapRpcError(
          memory.pauseFact(input, userActor).pipe(
            Effect.map((fact) => ({ fact })),
            Effect.tap(() => memoryChanged),
          ),
        ),
      memoryRestore: (input) =>
        mapRpcError(
          memory.restoreFact(input, userActor).pipe(
            Effect.map((fact) => ({ fact })),
            Effect.tap(() => memoryChanged),
          ),
        ),
      memoryForget: (input) =>
        mapRpcError(
          memory.forgetFact(input, userActor).pipe(
            Effect.map((fact) => ({ fact })),
            Effect.tap(() => memoryChanged),
          ),
        ),
      memoryRecall: (input) => mapRpcError(memory.recallFacts(input)),
      memoryGetReviewSettings: (input) => mapRpcError(memory.getReviewSettings(input)),
      memorySetReviewSettings: (input) =>
        mapRpcError(memory.setReviewSettings(input).pipe(Effect.tap(() => memoryChanged))),
      connectionsList: (input) => mapRpcError(connections.listConnections(input)),
      connectionsAdd: (input) =>
        mapRpcError(
          connections.addConnection(input).pipe(
            Effect.map((connection) => ({ connection })),
            Effect.tap(() => connectionsChanged),
          ),
        ),
      connectionsRefresh: (input) =>
        mapRpcError(
          connections.refreshConnection(input).pipe(
            Effect.map((connection) => ({ connection })),
            Effect.tap(() => connectionsChanged),
          ),
        ),
      connectionsRemove: (input) =>
        mapRpcError(
          connections.removeConnection(input).pipe(
            Effect.as({ connectionId: input.connectionId }),
            Effect.tap(() => connectionsChanged),
          ),
        ),
      connectionsSetBotSwitch: (input) =>
        mapRpcError(
          connections.setBotSwitch(input).pipe(
            Effect.map((botSwitch) => ({ switch: botSwitch })),
            Effect.tap(() => connectionsChanged),
          ),
        ),
      signInStart: (input) =>
        mapRpcError(
          connections.startSignIn(input).pipe(
            Effect.map((card) => ({ card })),
            Effect.tap(() => signInCardChanged),
          ),
        ),
      signInOpen: (input) => mapRpcError(connections.openSignIn(input)),
      signInFinish: (input) =>
        mapRpcError(
          connections.finishSignIn(input).pipe(
            Effect.map((card) => ({ card })),
            Effect.tap(() => signInCardChanged),
          ),
        ),
      signInCancel: (input) =>
        mapRpcError(
          connections.cancelSignIn(input).pipe(
            Effect.map((card) => ({ card })),
            Effect.tap(() => signInCardChanged),
          ),
        ),
      signInRestart: (input) =>
        mapRpcError(
          connections.restartSignIn(input).pipe(
            Effect.map((card) => ({ card })),
            Effect.tap(() => signInCardChanged),
          ),
        ),
      signInList: (input) =>
        mapRpcError(
          Effect.gen(function* () {
            // Expire here too, or this read would hide the expiry from the next tick's push.
            const expired = yield* connections.expireStaleCards(
              DateTime.formatIso(yield* DateTime.now),
            );
            if (expired > 0) yield* signInCardChanged;
            return { cards: yield* connections.listSignInCards(input) };
          }),
        ),
      botsMarkRead: (input) =>
        mapRpcError(
          registry.setUnread({ botId: input.botId, unread: false }).pipe(
            Effect.tap(() => botsChanged),
            Effect.tap(() =>
              trackUsage({
                surface: "server",
                category: "bot",
                eventType: "bot.marked_read",
                botId: input.botId,
              }),
            ),
          ),
        ),
      cockpitRead: (input) =>
        mapRpcError(
          Effect.gen(function* () {
            const bot = yield* registry.getBot(input.botId);
            const snapshot = yield* cockpit.readAppSnapshot({
              botId: input.botId,
              workspacePath: bot.workspacePath,
            });
            yield* trackUsage({
              surface: "server",
              category: "cockpit",
              eventType: "cockpit.read",
              botId: input.botId,
              payload: { hasApp: snapshot.hasApp, stateCount: snapshot.state.length },
            });
            return snapshot;
          }),
        ),
      stateList: (input) => mapRpcError(cockpit.listState(input)),
      stateSet: (input) =>
        mapRpcError(
          cockpit.setState({ ...input, updatedBy: "user" }).pipe(
            Effect.map((entry) => ({ entry })),
            Effect.tap(() => cockpitChanged),
            Effect.tap(() =>
              trackUsage({
                surface: "server",
                category: "cockpit",
                eventType: "cockpit.state_set",
                botId: input.botId,
                payload: { key: input.key, updatedBy: "user" },
              }),
            ),
          ),
        ),
      stateDelete: (input) =>
        mapRpcError(
          cockpit.deleteState(input).pipe(
            Effect.map((deleted) => ({ botId: input.botId, key: input.key, deleted })),
            Effect.tap(() => cockpitChanged),
            Effect.tap(() =>
              trackUsage({
                surface: "server",
                category: "cockpit",
                eventType: "cockpit.state_deleted",
                botId: input.botId,
                payload: { key: input.key },
              }),
            ),
          ),
        ),
      decisionsList: (input) =>
        mapRpcError(
          Effect.gen(function* () {
            // Expire here too, or this read would hide the expiry from the next tick's push.
            const expired = yield* decisions.expireStaleDecisions(
              DateTime.formatIso(yield* DateTime.now),
            );
            if (expired > 0) yield* decisionsChanged;
            return yield* decisions.listDecisions(input);
          }),
        ),
      decisionsResolve: (input) =>
        mapRpcError(
          Effect.gen(function* () {
            const result = yield* decisions.resolveDecision(input);
            yield* decisionsChanged;
            yield* botsChanged;
            yield* trackUsage({
              surface: "server",
              category: "decision",
              eventType: "decision.resolved",
              botId: result.decision.botId,
              ...(result.decision.threadId === null ? {} : { threadId: result.decision.threadId }),
              payload: {
                resolution: input.resolution,
                state: result.decision.state,
                promotedActionClass: result.promotedActionClass,
                risk: result.decision.risk,
                actionKind: result.decision.actionKind,
              },
            });
            // When the user approves a gated external MCP tool call, execute it immediately once.
            if (
              (input.resolution === "approve" || input.resolution === "approve_auto") &&
              result.decision.actionKind === "mcp_tool"
            ) {
              const parsed = decodeMcpToolProposedAction(result.decision.proposedActionJson);
              if (
                parsed._tag === "Some" &&
                parsed.value.serviceKey.trim().length > 0 &&
                parsed.value.serviceKey !== BOT_T3_CODE_SERVICE_KEY &&
                parsed.value.toolName.trim().length > 0
              ) {
                const claimed = yield* decisions
                  .markExecuted({ decisionId: result.decision.id })
                  .pipe(Effect.orElseSucceed(() => false));
                if (claimed) {
                  const callResult = yield* Effect.result(
                    connections.callToolForBot({
                      botId: result.decision.botId,
                      serviceKey: parsed.value.serviceKey,
                      toolName: parsed.value.toolName,
                      arguments: parsed.value.arguments,
                    }),
                  );
                  yield* trackUsage({
                    surface: "server",
                    category: "decision",
                    eventType: "decision.executed",
                    botId: result.decision.botId,
                    ...(result.decision.threadId === null
                      ? {}
                      : { threadId: result.decision.threadId }),
                    outcome: callResult._tag === "Success" ? "ok" : "error",
                    payload: {
                      serviceKey: parsed.value.serviceKey,
                      toolName: parsed.value.toolName,
                    },
                  });
                }
              }
            }
            return result;
          }),
        ),
      autonomyGetPolicy: (input) =>
        mapRpcError(decisions.getAutonomyPolicy(input).pipe(Effect.map((policy) => ({ policy })))),
      autonomySetPolicy: (input) =>
        mapRpcError(
          decisions.setAutonomyPolicy(input).pipe(
            Effect.map((policy) => ({ policy })),
            Effect.tap(() => decisionsChanged),
            Effect.tap((result) =>
              trackUsage({
                surface: "server",
                category: "autonomy",
                eventType: "autonomy.policy_updated",
                botId: input.botId,
                payload: {
                  level: result.policy.level,
                  maxRunsPerDay: result.policy.maxRunsPerDay,
                },
              }),
            ),
          ),
        ),
      triggersList: (input) =>
        mapRpcError(
          loops
            .listTriggers(input)
            .pipe(Effect.map((result) => ({ triggers: result.triggers.map(redactTriggerKey) }))),
        ),
      triggersCreate: (input) =>
        mapRpcError(
          Effect.gen(function* () {
            // Webhook triggers need a credential; mint one server-side when the caller omits it.
            const generatedKey =
              input.webhookKey === undefined && input.kind === "webhook"
                ? yield* random.uuidV4()
                : undefined;
            const webhookKey = (input.webhookKey ??
              generatedKey ??
              null) as BotTrigger["webhookKey"];
            const trigger = yield* loops.createTrigger({ ...input, webhookKey });
            yield* loopsChanged;
            yield* trackUsage({
              surface: "server",
              category: "loop",
              eventType: "loop.trigger_created",
              botId: input.botId,
              payload: { kind: trigger.kind },
            });
            return { trigger: redactTriggerKey(trigger) };
          }),
        ),
      triggersUpdate: (input) =>
        mapRpcError(
          loops.updateTrigger(input).pipe(
            Effect.map((trigger) => ({ trigger: redactTriggerKey(trigger) })),
            Effect.tap(() => loopsChanged),
            Effect.tap(({ trigger }) =>
              trackUsage({
                surface: "server",
                category: "loop",
                eventType: "loop.trigger_updated",
                botId: trigger.botId,
              }),
            ),
          ),
        ),
      triggersDelete: (input) =>
        mapRpcError(
          loops.deleteTrigger(input).pipe(
            Effect.as({ triggerId: input.triggerId }),
            Effect.tap(() => loopsChanged),
            Effect.tap(() =>
              trackUsage({
                surface: "server",
                category: "loop",
                eventType: "loop.trigger_deleted",
                payload: { triggerId: input.triggerId },
              }),
            ),
          ),
        ),
      triggersRunNow: (input) =>
        mapRpcError(
          Effect.gen(function* () {
            const policy = yield* decisions.getAutonomyPolicy({ botId: input.botId });
            const result = yield* loops.runNow({
              botId: input.botId,
              ...(input.triggerId === undefined ? {} : { triggerId: input.triggerId }),
              nowIso: DateTime.formatIso(yield* DateTime.now),
              maxRunsPerDay: policy.maxRunsPerDay,
            });
            yield* loopsChanged;
            yield* trackUsage({
              surface: "server",
              category: "loop",
              eventType: "loop.trigger_run_now",
              botId: input.botId,
              payload: { status: result.run.status },
            });
            return { run: result.run };
          }),
        ),
      workersList: (input) =>
        mapRpcError(loops.listTrackedWorkers(input).pipe(Effect.map((workers) => ({ workers })))),
      loopRunsList: (input) => mapRpcError(loops.listLoopRuns(input)),
      usageRecord: (input) =>
        usageLogOption._tag === "Some"
          ? mapRpcError(usageLogOption.value.recordBatch(input))
          : Effect.fail(new BotPlatformError({ detail: "Usage logging is unavailable." })),
      usageList: (input) =>
        usageLogOption._tag === "Some"
          ? mapRpcError(usageLogOption.value.listEvents(input))
          : Effect.fail(new BotPlatformError({ detail: "Usage logging is unavailable." })),
      usageSummary: (input) =>
        usageLogOption._tag === "Some"
          ? mapRpcError(usageLogOption.value.summarize(input))
          : Effect.fail(new BotPlatformError({ detail: "Usage logging is unavailable." })),
      subscribe: events.subscribe,
      botMcpRuntime: makeBotSystemMcpRuntime({
        memory,
        sessions,
        registry,
        connections,
        cockpit,
        decisions,
        loops,
        events,
        workContext: t3AppBridge.workContext,
        ...(usageLogOption._tag === "Some" ? { usageLog: usageLogOption.value } : {}),
      }),
      t3AppBridge,
    });
    return service;
  }),
);
