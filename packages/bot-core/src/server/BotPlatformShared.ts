import {
  BOT_PLATFORM_PUSH_CHANNELS,
  type BotId,
  type BotPlatformPushEvent,
  type BotProfile,
  type BotSession,
  type BotTrackedWorkerState,
  type BotUsageRecordItem,
  type ThreadId,
  type TurnId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";

import { writeBotCredentialFile } from "../credentials.ts";
import { BOT_MCP_ENDPOINT_PATH, BOT_WORKSPACE_DIR_MODE } from "../constants.ts";
import {
  mintBotMcpToken,
  verifyBotMcpToken,
  type BotSystemMcpRuntime,
} from "../mcp/BotSystemMcp.ts";
import { buildBotSystemNote as buildStaticBotSystemNote } from "../registry/BotRegistryService.ts";
import * as BotCockpitServiceModule from "../cockpit/BotCockpitService.ts";
import * as BotDecisionServiceModule from "../decisions/BotDecisionService.ts";
import * as BotLoopServiceModule from "../loops/BotLoopService.ts";
import * as BotMemoryServiceModule from "../memory/BotMemoryService.ts";
import * as BotMemoryReviewerModule from "../memory/BotMemoryReviewer.ts";
import * as BotRegistryServiceModule from "../registry/BotRegistryService.ts";
import * as BotSessionServiceModule from "../sessions/BotSessionService.ts";
import * as BotMcpConnectionsServiceModule from "../mcp/BotMcpConnectionsService.ts";
import * as BotUsageLogServiceModule from "../telemetry/BotUsageLogService.ts";

export { mintBotMcpToken, verifyBotMcpToken };

export class BotPlatformConfig extends Context.Service<
  BotPlatformConfig,
  {
    readonly stateDir: string;
    readonly loopbackPort: number;
  }
>()("@t3tools/bot-core/server/BotPlatformShared/BotPlatformConfig") {}

export const layerConfig = (input: { readonly stateDir: string; readonly loopbackPort: number }) =>
  Layer.succeed(BotPlatformConfig, input);

export class BotPlatformEventBus extends Context.Service<
  BotPlatformEventBus,
  {
    readonly publish: (event: BotPlatformPushEvent) => Effect.Effect<void>;
    readonly subscribe: Stream.Stream<BotPlatformPushEvent>;
  }
>()("@t3tools/bot-core/server/BotPlatformShared/BotPlatformEventBus") {}

export const layerEventBus = Layer.effect(
  BotPlatformEventBus,
  Effect.gen(function* () {
    const pubSub = yield* PubSub.unbounded<BotPlatformPushEvent>();
    return BotPlatformEventBus.of({
      publish: Effect.fn("BotPlatformEventBus.publish")((event: BotPlatformPushEvent) =>
        PubSub.publish(pubSub, event).pipe(Effect.asVoid),
      ),
      subscribe: Stream.fromPubSub(pubSub),
    });
  }),
);

export type BotWorkspaceSnapshotFn = (botId: BotId) => Effect.Effect<string | null>;

/**
 * Late-bound registry allowing `BotPlatformServer` (which has live `ProjectService` and
 * `ProjectionStoreV2`) to supply compact `<t3_workspace>` ambient snapshots to `BotPlatformHooks`
 * without introducing a circular layer dependency.
 */
export class BotWorkspaceContextRegistry extends Context.Service<
  BotWorkspaceContextRegistry,
  {
    readonly register: (provider: BotWorkspaceSnapshotFn) => Effect.Effect<void>;
    readonly snapshotForBot: BotWorkspaceSnapshotFn;
  }
>()("@t3tools/bot-core/server/BotPlatformShared/BotWorkspaceContextRegistry") {}

export const layerWorkspaceContextRegistry = Layer.effect(
  BotWorkspaceContextRegistry,
  Effect.gen(function* () {
    const ref = yield* Ref.make<BotWorkspaceSnapshotFn | null>(null);
    return BotWorkspaceContextRegistry.of({
      register: Effect.fn("BotWorkspaceContextRegistry.register")(
        (provider: BotWorkspaceSnapshotFn) => Ref.set(ref, provider),
      ),
      snapshotForBot: Effect.fn("BotWorkspaceContextRegistry.snapshotForBot")(function* (
        botId: BotId,
      ) {
        const provider = yield* Ref.get(ref);
        return provider === null ? null : yield* provider(botId);
      }),
    });
  }),
);

export class BotPlatformMasterSecretError extends Schema.TaggedError<BotPlatformMasterSecretError>()(
  "BotPlatformMasterSecretError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Failed to load the bot MCP master secret.";
  }
}

export const loadBotMcpMasterSecret = Effect.fn("BotPlatform.loadMasterSecret")(function* (
  stateDir: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const filePath = path.join(stateDir, "bot-mcp-secret");
  const existing = yield* fileSystem.readFileString(filePath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)),
    Effect.mapError((cause) => new BotPlatformMasterSecretError({ cause })),
  );
  if (existing !== null && existing.trim().length >= 32) return existing.trim();
  const secret = (yield* random.uuidV4()) + (yield* random.uuidV4());
  yield* fileSystem
    .makeDirectory(stateDir, { recursive: true })
    .pipe(Effect.mapError((cause) => new BotPlatformMasterSecretError({ cause })));
  yield* writeBotCredentialFile({ filePath, contents: `${secret.replaceAll("-", "")}\n` }).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
    Effect.mapError((cause) => new BotPlatformMasterSecretError({ cause })),
  );
  return secret.replaceAll("-", "");
});

export type BotExecutionEngine = "claude" | "antigravity" | "pi" | "acp";

export interface BotSessionIsolationConfig {
  readonly engine: BotExecutionEngine;
  readonly botId: BotId;
  readonly threadId: ThreadId;
  readonly environment: Readonly<Record<string, string>>;
  readonly claudeConfigDir?: string;
  readonly profileDirectory?: string;
  readonly strictMcpConfig: boolean;
  readonly settingSources: ReadonlyArray<string>;
  readonly systemPromptAppend: string;
  readonly mcpServer: {
    readonly name: string;
    readonly type: "http";
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  };
}

export const buildBotSessionIsolationConfig = (input: {
  readonly bot: BotProfile;
  readonly threadId: ThreadId;
  readonly engine: BotExecutionEngine;
  readonly masterSecret: string;
  readonly loopbackPort: number;
  readonly stateDir: string;
  readonly connectedServiceNames?: ReadonlyArray<string>;
  readonly boundProjectHints?: ReadonlyArray<string>;
}): BotSessionIsolationConfig => {
  const token = mintBotMcpToken(input.masterSecret, input.bot.id);
  const url = `http://127.0.0.1:${input.loopbackPort}${BOT_MCP_ENDPOINT_PATH}`;
  const systemPromptAppend = [
    input.bot.instructions.trim(),
    buildStaticBotSystemNote(
      input.bot,
      input.connectedServiceNames ?? [],
      input.boundProjectHints ?? [],
    ),
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
  return {
    engine: input.engine,
    botId: input.bot.id,
    threadId: input.threadId,
    // Preserve engine OAuth credentials (host ~/.claude/.credentials.json or macOS Keychain for
    // Claude; T3's private authenticated GEMINI_HOME for Antigravity) while disabling auto-memory,
    // host settings/plugins/CLAUDE.md, and host MCP servers.
    environment:
      input.engine === "claude"
        ? {
            CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
          }
        : {},
    // /bot/mcp is the only allowed MCP server for both engines, so strict config always applies.
    strictMcpConfig: true,
    settingSources: [],
    systemPromptAppend,
    mcpServer: {
      name: "t3-bot-platform",
      type: "http",
      url,
      headers: { authorization: `Bearer ${token}` },
    },
  };
};

export type BotPlatformHooksError =
  | BotSessionServiceModule.BotSessionError
  | BotRegistryServiceModule.BotRegistryError
  | BotMemoryServiceModule.BotMemoryServiceError
  | BotMemoryReviewerModule.BotMemoryReviewerError
  | BotMcpConnectionsServiceModule.BotMcpConnectionsError
  | BotLoopServiceModule.BotLoopError
  | BotPlatformMasterSecretError;

/**
 * Maps an orchestration run status to the tracked-worker milestone a bot cares about: a run
 * parked on a pending runtime request is `waiting_approval`; terminal statuses pass through.
 */
export const workerMilestoneStateFromRunStatus = (status: string): BotTrackedWorkerState | null =>
  status === "waiting"
    ? "waiting_approval"
    : status === "completed" || status === "failed" || status === "cancelled"
      ? status
      : null;

export class BotPlatformHooks extends Context.Service<
  BotPlatformHooks,
  {
    readonly sessionForThread: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<BotSession>, BotPlatformHooksError>;
    readonly isolationForThread: (input: {
      readonly threadId: ThreadId;
      readonly engine: BotExecutionEngine;
    }) => Effect.Effect<BotSessionIsolationConfig | null, BotPlatformHooksError>;
    readonly turnMemoryContext: (
      threadId: ThreadId,
    ) => Effect.Effect<
      import("../memory/BotMemoryService.ts").BotMemoryTurnContext | null,
      BotPlatformHooksError
    >;
    readonly markContextReset: (threadId: ThreadId) => Effect.Effect<void, BotPlatformHooksError>;
    readonly consumePendingFreshContext: (
      threadId: ThreadId,
    ) => Effect.Effect<boolean, BotPlatformHooksError>;
    readonly recordCompletedTurn: (input: {
      readonly threadId: ThreadId;
      readonly turnId: TurnId;
      readonly userText: string;
      readonly assistantText: string;
      readonly occurredAt?: string;
      readonly hidden?: boolean;
    }) => Effect.Effect<void, BotPlatformHooksError>;
    readonly recordWorkerThreadMilestone: (input: {
      readonly threadId: ThreadId;
      readonly state: BotTrackedWorkerState;
      readonly summary?: string | undefined;
      readonly occurredAt?: string | undefined;
    }) => Effect.Effect<void, BotPlatformHooksError>;
  }
>()("@t3tools/bot-core/server/BotPlatformShared/BotPlatformHooks") {}

export const layerHooks = Layer.effect(
  BotPlatformHooks,
  Effect.gen(function* () {
    const sessions = yield* BotSessionServiceModule.BotSessionService;
    const registry = yield* BotRegistryServiceModule.BotRegistryService;
    const memory = yield* BotMemoryServiceModule.BotMemoryService;
    const reviewer = yield* BotMemoryReviewerModule.BotMemoryReviewer;
    const connections = yield* BotMcpConnectionsServiceModule.BotMcpConnectionsService;
    const loops = yield* BotLoopServiceModule.BotLoopService;
    const eventsOption = yield* Effect.serviceOption(BotPlatformEventBus);
    const workspaceContextOption = yield* Effect.serviceOption(BotWorkspaceContextRegistry);
    const usageLogOption = yield* Effect.serviceOption(BotUsageLogServiceModule.BotUsageLogService);
    const trackUsage = (event: BotUsageRecordItem) =>
      usageLogOption._tag === "Some" ? usageLogOption.value.recordBestEffort(event) : Effect.void;
    const config = yield* BotPlatformConfig;
    const masterSecret = yield* loadBotMcpMasterSecret(config.stateDir);
    const lastWorkspaceSnapshotByThread = new Map<ThreadId, string>();

    const sessionForThread: BotPlatformHooks["Service"]["sessionForThread"] = (threadId) =>
      sessions.getSessionByThreadId(threadId);

    const boundProjects = Effect.fnUntraced(function* (botId: BotId) {
      const bindings = yield* registry.listProjectBindings({ botId });
      return bindings.bindings
        .map((binding) => binding.projectId)
        .filter((projectId) => !projectId.startsWith("project:bot:"));
    });

    const isolationForThread: BotPlatformHooks["Service"]["isolationForThread"] = Effect.fn(
      "BotPlatformHooks.isolationForThread",
    )(function* (input) {
      const session = yield* sessions.getSessionByThreadId(input.threadId);
      if (Option.isNone(session) || session.value.kind === "review") return null;
      const bot = yield* registry.getBot(session.value.botId);
      const connected = yield* connections
        .listConnections({ botId: bot.id })
        .pipe(Effect.orElseSucceed(() => ({ connections: [], switches: [] })));
      const enabled = new Set(
        connected.switches.filter((entry) => entry.enabled).map((entry) => entry.connectionId),
      );
      const focusProjects = (yield* boundProjects(bot.id)).filter(
        (projectId) => !projectId.startsWith("project:bot:"),
      );
      return buildBotSessionIsolationConfig({
        bot,
        threadId: input.threadId,
        engine: input.engine,
        masterSecret,
        loopbackPort: config.loopbackPort,
        stateDir: config.stateDir,
        connectedServiceNames: connected.connections
          .filter((connection) => enabled.has(connection.id))
          .map((connection) => connection.name),
        boundProjectHints: focusProjects,
      });
    });

    const turnMemoryContext: BotPlatformHooks["Service"]["turnMemoryContext"] = Effect.fn(
      "BotPlatformHooks.turnMemoryContext",
    )(function* (threadId) {
      const session = yield* sessions.getSessionByThreadId(threadId);
      if (Option.isNone(session) || session.value.kind === "review") return null;
      const memoryContext = yield* memory.buildTurnMemoryContext({
        threadId,
        botId: session.value.botId,
        boundProjectIds: yield* boundProjects(session.value.botId),
      });
      const workspaceSnapshot = Option.isSome(workspaceContextOption)
        ? yield* workspaceContextOption.value
            .snapshotForBot(session.value.botId)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
      let workspaceDelta: string | null = null;
      if (
        workspaceSnapshot !== null &&
        workspaceSnapshot.trim().length > 0 &&
        lastWorkspaceSnapshotByThread.get(threadId) !== workspaceSnapshot
      ) {
        lastWorkspaceSnapshotByThread.set(threadId, workspaceSnapshot);
        workspaceDelta = workspaceSnapshot;
      }
      if (memoryContext === null && workspaceDelta === null) return null;
      const combinedText = [workspaceDelta, memoryContext?.text]
        .filter((part): part is string => part !== null && part !== undefined && part.length > 0)
        .join("\n\n");
      if (memoryContext !== null) {
        return {
          ...memoryContext,
          text: combinedText,
        };
      }
      return {
        kind: "update" as const,
        text: combinedText,
        factCount: 0,
        omittedEssentialCount: 0,
        omittedSearchableCount: 0,
      };
    });

    const recordCompletedTurn: BotPlatformHooks["Service"]["recordCompletedTurn"] = Effect.fn(
      "BotPlatformHooks.recordCompletedTurn",
    )(function* (input) {
      if (input.hidden === true) return;
      const session = yield* sessions.getSessionByThreadId(input.threadId);
      if (Option.isNone(session) || session.value.kind === "review") return;
      const occurredAt = input.occurredAt ?? DateTime.formatIso(yield* DateTime.now);
      if (input.userText.trim().length > 0) {
        yield* sessions.indexHistoryTurn({
          sessionId: session.value.id,
          botId: session.value.botId,
          role: "user",
          text: input.userText,
          occurredAt,
        });
      }
      if (input.assistantText.trim().length > 0) {
        yield* sessions.indexHistoryTurn({
          sessionId: session.value.id,
          botId: session.value.botId,
          role: "assistant",
          text: input.assistantText,
          occurredAt,
        });
      }
      yield* reviewer.enqueueTurn({
        botId: session.value.botId,
        threadId: input.threadId,
        turnId: input.turnId,
        userText: input.userText,
        assistantText: input.assistantText,
        occurredAt,
      });
      // Character counts only; message bodies never enter usage telemetry.
      yield* trackUsage({
        surface: "server",
        category: "turn",
        eventType: "turn.completed",
        botId: session.value.botId,
        sessionId: session.value.id,
        threadId: input.threadId,
        occurredAt,
        payload: {
          userChars: input.userText.length,
          assistantChars: input.assistantText.length,
        },
      });
      // A turn may author or update <workspace>/app/index.html on disk without calling bot_state.
      if (Option.isSome(eventsOption)) {
        yield* eventsOption.value.publish({ type: "cockpitChanged" });
      }
    });

    return BotPlatformHooks.of({
      sessionForThread,
      isolationForThread,
      turnMemoryContext,
      markContextReset: Effect.fn("BotPlatformHooks.markContextReset")(function* (
        threadId: ThreadId,
      ) {
        lastWorkspaceSnapshotByThread.delete(threadId);
        yield* memory.markContextReset(threadId);
      }),
      consumePendingFreshContext: Effect.fn("BotPlatformHooks.consumePendingFreshContext")(
        function* (threadId: ThreadId) {
          const consumed = yield* sessions.consumePendingFreshContext(threadId);
          if (consumed && Option.isSome(eventsOption)) {
            yield* eventsOption.value.publish({ type: "botsChanged" });
          }
          return consumed;
        },
      ),
      recordCompletedTurn,
      recordWorkerThreadMilestone: Effect.fn("BotPlatformHooks.recordWorkerThreadMilestone")(
        function* (input) {
          // Worker threads are ordinary non-bot threads; a bot's own session thread never
          // produces worker milestones.
          const session = yield* sessions.getSessionByThreadId(input.threadId);
          if (Option.isSome(session)) return;
          const delivered = yield* loops.recordWorkerMilestone({
            workerThreadId: input.threadId,
            state: input.state,
            ...(input.summary === undefined ? {} : { summary: input.summary }),
            nowIso: input.occurredAt ?? DateTime.formatIso(yield* DateTime.now),
          });
          if (delivered.length === 0) return;
          for (const worker of delivered) {
            yield* trackUsage({
              surface: "server",
              category: "worker",
              eventType: "worker.milestone",
              botId: worker.botId,
              threadId: input.threadId,
              occurredAt: input.occurredAt,
              payload: { state: input.state },
            });
          }
          if (input.state === "waiting_approval" || input.state === "failed") {
            for (const worker of delivered) {
              yield* registry.setUnread({ botId: worker.botId, unread: true });
            }
          }
          if (Option.isNone(eventsOption)) return;
          yield* eventsOption.value.publish({ type: "loopsChanged" });
          if (input.state === "waiting_approval" || input.state === "failed") {
            yield* eventsOption.value.publish({ type: "botsChanged" });
          }
        },
      ),
    });
  }),
);

class BotMcpInvalidInputError extends Schema.TaggedError<BotMcpInvalidInputError>()(
  "BotMcpInvalidInputError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}
const failInvalidInput = (message: string) =>
  Effect.fail(new BotMcpInvalidInputError({ detail: message }));

const memoryKind = (value: string | undefined) =>
  value === undefined
    ? Effect.succeed("journal" as const)
    : value === "profile" || value === "journal"
      ? Effect.succeed(value)
      : failInvalidInput("kind must be profile or journal");
const memoryScope = (value: string | undefined) =>
  value === undefined
    ? Effect.succeed("bot" as const)
    : value === "shared" || value === "bot" || value === "project"
      ? Effect.succeed(value)
      : failInvalidInput("scope must be shared, bot, or project");

const READ_ONLY_SERVICE_TOOL =
  /^(get|list|read|search|fetch|query|describe|inspect|find|check)[_-]/i;
const SENSITIVE_READ_DOMAIN = /(secret|credential|key|token|password|auth|pii)/i;
const HIGH_RISK_SERVICE_TOOL =
  /(delete|remove|drop|destroy|refund|charge|pay|purchase|buy|spend|transfer|wire|payout|invoice|bill|subscribe|cancel[_-]?subscription|send|publish|post|tweet|email|broadcast|merge|deploy|release|revoke|grant)/i;

const encodeProposedServiceAction = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const resolveActiveMainThreadId = (
  sessions: BotSessionServiceModule.BotSessionService["Service"] | undefined,
  botId: BotId,
) =>
  sessions === undefined
    ? Effect.succeed<ThreadId | undefined>(undefined)
    : sessions.getMainConversation({ botId }).pipe(
        Effect.map((conversation) => {
          const active = conversation.sessions.find(
            (session) => session.id === conversation.activeSessionId,
          );
          return active?.threadId;
        }),
        Effect.orElseSucceed((): ThreadId | undefined => undefined),
      );

/**
 * Server-side execution gate for external `bot_service_call` tools: safe reads run freely, while
 * sensitive reads and mutating/spending calls require policy approval or a one-time approved grant.
 */
export const makeAuthorizeServiceCall = (
  decisions: BotDecisionServiceModule.BotDecisionService["Service"],
  options?: {
    readonly registry?: BotRegistryServiceModule.BotRegistryService["Service"] | undefined;
    readonly sessions?: BotSessionServiceModule.BotSessionService["Service"] | undefined;
    readonly events?: BotPlatformEventBus["Service"] | undefined;
  },
) =>
  Effect.fn("BotPlatform.authorizeServiceCall")(function* ({
    botId,
    serviceKey,
    toolName,
    arguments: toolArgs,
  }: Parameters<NonNullable<BotSystemMcpRuntime["authorizeServiceCall"]>>[0]) {
    const actionClass = `mcp:${serviceKey}:${toolName}`.toLowerCase();
    const readOnly = READ_ONLY_SERVICE_TOOL.test(toolName);
    if (readOnly && !SENSITIVE_READ_DOMAIN.test(actionClass)) {
      return { allowed: true as const };
    }
    const policy = yield* decisions.getAutonomyPolicy({ botId });
    const risk = readOnly
      ? ("low" as const)
      : HIGH_RISK_SERVICE_TOOL.test(toolName)
        ? ("high" as const)
        : ("medium" as const);
    const evaluation = BotDecisionServiceModule.evaluateAutonomyDecision({
      policy,
      actionClass,
      risk,
    });
    if (evaluation.autoExecute) {
      return { allowed: true as const };
    }
    const approvedGrant = yield* decisions.consumeApprovedGrant({ botId, actionClass });
    if (Option.isSome(approvedGrant)) {
      return { allowed: true as const };
    }
    const existingPending = yield* decisions.findPendingByActionClass({ botId, actionClass });
    if (Option.isSome(existingPending)) {
      return {
        allowed: false as const,
        reason: evaluation.reason,
        decisionId: existingPending.value.id,
      };
    }
    const proposedActionJson = encodeProposedServiceAction({
      serviceKey,
      toolName,
      ...(toolArgs === undefined ? {} : { arguments: toolArgs }),
    });
    const activeThreadId = yield* resolveActiveMainThreadId(options?.sessions, botId);
    const created = yield* decisions.proposeDecision({
      botId,
      ...(activeThreadId === undefined ? {} : { threadId: activeThreadId }),
      actionClass: actionClass as never,
      actionKind: "mcp_tool",
      title: `Run ${serviceKey}.${toolName}` as never,
      summary: evaluation.reason,
      evidence: [`Service: ${serviceKey}`, `Tool: ${toolName}`],
      proposedActionJson,
      risk,
    });
    if (options?.events !== undefined) {
      yield* options.events.publish({ type: "decisionsChanged" });
    }
    if (options?.registry !== undefined) {
      yield* options.registry.setUnread({ botId, unread: true }).pipe(Effect.ignore);
      if (options.events !== undefined) {
        yield* options.events.publish({ type: "botsChanged" });
      }
    }
    return {
      allowed: false as const,
      reason: evaluation.reason,
      decisionId: created.id,
    };
  });

export const makeBotSystemMcpRuntime = (input: {
  readonly memory: BotMemoryServiceModule.BotMemoryService["Service"];
  readonly sessions: BotSessionServiceModule.BotSessionService["Service"];
  readonly registry: BotRegistryServiceModule.BotRegistryService["Service"];
  readonly connections: BotMcpConnectionsServiceModule.BotMcpConnectionsService["Service"];
  readonly cockpit?: BotCockpitServiceModule.BotCockpitService["Service"];
  readonly decisions?: BotDecisionServiceModule.BotDecisionService["Service"];
  readonly loops?: BotLoopServiceModule.BotLoopService["Service"];
  readonly events?: BotPlatformEventBus["Service"];
  readonly workContext?: BotSystemMcpRuntime["workContext"];
  readonly usageLog?: BotUsageLogServiceModule.BotUsageLogService["Service"];
}): BotSystemMcpRuntime => ({
  memoryRecall: ({ botId, query, limit }) =>
    input.memory.recallFacts({
      botId,
      ...(query === undefined ? {} : { query: query as never }),
      ...(limit === undefined ? {} : { limit: limit as never }),
    }),
  memorySave: Effect.fn("memorySave")(function* ({ botId, text, kind, scope }) {
    const fact = yield* input.memory.createFact(
      {
        botId,
        kind: (yield* memoryKind(kind)) as "journal" | "profile",
        scope: (yield* memoryScope(scope)) as "shared" | "bot" | "project",
        tier: "essential",
        text: text as never,
      },
      { author: "bot", via: "chat", botId },
    );
    yield* input.events?.publish({ type: "memoryChanged" }) ?? Effect.void;
    return fact;
  }),
  memoryForget: ({ botId, factId }) =>
    input.memory
      .forgetFact({ factId: factId as never }, { author: "bot", via: "chat", botId })
      .pipe(Effect.tap(() => input.events?.publish({ type: "memoryChanged" }) ?? Effect.void)),
  historySearch: ({ botId, query, limit }) =>
    input.sessions.searchHistory({
      botId,
      query: query as never,
      ...(limit === undefined ? {} : { limit: limit as never }),
    }),
  about: Effect.fn("about")(function* ({ botId }) {
    const bot = yield* input.registry.getBot(botId);
    const conversation = yield* input.sessions.getMainConversation({ botId });
    return {
      bot,
      activeSessionId: conversation.activeSessionId,
      workspacePath: bot.workspacePath,
      platform: "t3-code-bot-platform",
    };
  }),
  connectionList: ({ botId }) => input.connections.listConnections({ botId }),
  connectionAdd: ({ botId, serviceKey, name, serverUrl }) =>
    input.connections
      .addConnection({
        serviceKey: serviceKey as never,
        name: name as never,
        serverUrl: serverUrl as never,
        enabledBotIds: [botId],
      })
      .pipe(Effect.tap(() => input.events?.publish({ type: "connectionsChanged" }) ?? Effect.void)),
  connectionSignIn: ({ botId, connectionId, threadId }) =>
    input.connections
      .startSignIn({
        connectionId: connectionId as never,
        botId,
        ...(threadId === undefined ? {} : { threadId: threadId as never }),
      })
      .pipe(Effect.tap(() => input.events?.publish({ type: "signInCardChanged" }) ?? Effect.void)),
  connectionRemove: ({ connectionId }) =>
    input.connections
      .removeConnection({ connectionId: connectionId as never })
      .pipe(Effect.tap(() => input.events?.publish({ type: "connectionsChanged" }) ?? Effect.void)),
  ...(input.cockpit === undefined
    ? {}
    : {
        stateList: ({ botId, prefix }) =>
          input.cockpit!.listState({
            botId,
            ...(prefix === undefined ? {} : { prefix: prefix as never }),
          }),
        stateSet: ({ botId, key, valueJson }) =>
          input
            .cockpit!.setState({ botId, key: key as never, valueJson, updatedBy: "bot" })
            .pipe(
              Effect.tap(() => input.events?.publish({ type: "cockpitChanged" }) ?? Effect.void),
            ),
        stateDelete: ({ botId, key }) =>
          input
            .cockpit!.deleteState({ botId, key: key as never })
            .pipe(
              Effect.tap(() => input.events?.publish({ type: "cockpitChanged" }) ?? Effect.void),
            ),
      }),
  ...(input.decisions === undefined
    ? {}
    : {
        authorizeServiceCall: makeAuthorizeServiceCall(input.decisions, {
          registry: input.registry,
          sessions: input.sessions,
          events: input.events,
        }),
        decisionPropose: Effect.fn("decisionPropose")(function* ({
          botId,
          actionClass,
          actionKind,
          title,
          summary,
          evidence,
          proposedActionJson,
          risk,
        }) {
          const activeThreadId = yield* resolveActiveMainThreadId(input.sessions, botId);
          const decision = yield* input.decisions!.proposeDecision({
            botId,
            ...(activeThreadId === undefined ? {} : { threadId: activeThreadId }),
            actionClass: actionClass as never,
            actionKind: (actionKind ?? "custom") as never,
            title: title as never,
            summary,
            ...(evidence === undefined ? {} : { evidence }),
            proposedActionJson,
            risk: (risk ?? "medium") as never,
          });
          yield* input.events?.publish({ type: "decisionsChanged" }) ?? Effect.void;
          if (decision.state === "pending") {
            yield* input.registry.setUnread({ botId, unread: true });
            yield* input.events?.publish({ type: "botsChanged" }) ?? Effect.void;
          }
          yield* (
            input.usageLog?.recordBestEffort({
              surface: "mcp",
              category: "decision",
              eventType: "decision.proposed",
              botId,
              payload: {
                actionClass,
                actionKind: actionKind ?? "custom",
                risk: risk ?? "medium",
                state: decision.state,
              },
            }) ?? Effect.void
          );
          return decision;
        }),
        decisionList: ({ botId, state, limit }) =>
          input.decisions!.listDecisions({
            botId,
            ...(state === undefined ? {} : { state: state as never }),
            ...(limit === undefined ? {} : { limit: limit as never }),
          }),
      }),
  ...(input.loops === undefined
    ? {}
    : {
        triggerList: ({ botId }) => input.loops!.listTriggers({ botId }),
        triggerCreate: ({
          botId,
          name,
          kind,
          enabled,
          prompt,
          everyMinutes,
          timeOfDay,
          weekdays,
          cooldownSeconds,
        }) =>
          input
            .loops!.createTrigger({
              botId,
              name: name as never,
              kind: kind as never,
              ...(enabled === undefined ? {} : { enabled }),
              prompt: prompt as never,
              ...(everyMinutes === undefined ? {} : { everyMinutes: everyMinutes as never }),
              ...(timeOfDay === undefined ? {} : { timeOfDay: timeOfDay as never }),
              ...(weekdays === undefined ? {} : { weekdays }),
              ...(cooldownSeconds === undefined
                ? {}
                : { cooldownSeconds: cooldownSeconds as never }),
            })
            .pipe(Effect.tap(() => input.events?.publish({ type: "loopsChanged" }) ?? Effect.void)),
        triggerUpdate: ({
          triggerId,
          name,
          enabled,
          prompt,
          everyMinutes,
          timeOfDay,
          weekdays,
          cooldownSeconds,
        }) =>
          input
            .loops!.updateTrigger({
              triggerId: triggerId as never,
              ...(name === undefined ? {} : { name: name as never }),
              ...(enabled === undefined ? {} : { enabled }),
              ...(prompt === undefined ? {} : { prompt: prompt as never }),
              ...(everyMinutes === undefined ? {} : { everyMinutes: everyMinutes as never }),
              ...(timeOfDay === undefined ? {} : { timeOfDay: timeOfDay as never }),
              ...(weekdays === undefined ? {} : { weekdays }),
              ...(cooldownSeconds === undefined
                ? {}
                : { cooldownSeconds: cooldownSeconds as never }),
            })
            .pipe(Effect.tap(() => input.events?.publish({ type: "loopsChanged" }) ?? Effect.void)),
        triggerDelete: ({ triggerId }) =>
          input
            .loops!.deleteTrigger({ triggerId: triggerId as never })
            .pipe(Effect.tap(() => input.events?.publish({ type: "loopsChanged" }) ?? Effect.void)),
        workerTrack: ({ botId, workerThreadId, projectId, purpose }) =>
          input
            .loops!.trackWorkerThread({
              botId,
              workerThreadId: workerThreadId as never,
              ...(projectId === undefined ? {} : { projectId: projectId as never }),
              purpose: purpose as never,
            })
            .pipe(Effect.tap(() => input.events?.publish({ type: "loopsChanged" }) ?? Effect.void)),
        workerList: ({ botId, activeOnly }) =>
          input.loops!.listTrackedWorkers({
            botId,
            ...(activeOnly === undefined ? {} : { activeOnly }),
          }),
      }),
  ...(input.workContext === undefined ? {} : { workContext: input.workContext }),
});

export const botWorkspaceMode = BOT_WORKSPACE_DIR_MODE;
export const botPlatformPushChannels = BOT_PLATFORM_PUSH_CHANNELS;
