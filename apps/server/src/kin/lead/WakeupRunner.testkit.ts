import * as ProviderSessionManager from "../../orchestration-v2/ProviderSessionManager.ts";
import type {
  ChatAttachment,
  KinAttachment,
  OrchestrationV2DomainEvent,
  ThreadId,
} from "@t3tools/contracts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";
import { EnvironmentId } from "@t3tools/contracts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import {
  KinAgentId,
  KinEvent,
  KinOrgId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  TurnItemId,
  type ProviderApprovalDecision,
  type RuntimeMode,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import * as KinChatRepository from "../chat/KinChatRepository.ts";
import * as KinIdentity from "../chat/KinIdentity.ts";
import * as Writer from "../memory/MemoryWriter.ts";
import * as Memory from "../memory/Memory.ts";
import * as Budget from "./KinBudget.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import * as Hub from "../chat/KinChatHub.ts";
import * as WakeupRunner from "./WakeupRunner.ts";
import { fingerprintPrompt } from "./sessionCarry.ts";
import * as KinStop from "./KinStop.ts";
import * as KinLeadRegistry from "./KinLeadRegistry.ts";
import * as KinEventQueue from "./KinEventQueue.ts";
import * as KinIssuedTokens from "../mcp/KinIssuedTokens.ts";
import { recordAudience, turnAudience, turnChat } from "./Audience.ts";
import { quoteLines } from "./quote.ts";
import {
  CARRIED_TURN_NOTE,
  KinLeadPrompt,
  KinLeadPromptError,
  PROMPT_HEADINGS,
  QUOTE_LABELS,
  renderSessionDelta,
  type KinLeadPromptInput,
} from "./LeadPrompt.ts";
import { KinTurnContent } from "./turn/content.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";

export const orgId = KinOrgId.make("org");
export const agentId = KinAgentId.make("lead");
const timestamp = "2026-11-08T00:00:00.000Z";
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeEvent = Schema.decodeSync(KinEvent);
/** The lead's own model in this harness. */
export const selection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-4-6",
};
const project = {
  id: ProjectId.make("kin:org"),
  title: "Avalon Flow · Org",
  workspaceRoot: "/private/tmp",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: selection,
  defaultThreadEnvMode: null,
  scripts: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: timestamp,
  updatedAt: timestamp,
  deletedAt: null,
};
const defaultDatabase = KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
type Database = NonNullable<
  NonNullable<Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]>["databaseLayer"]
>;
export const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_orgs VALUES ('org', 'Org', ${timestamp})`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at) VALUES ('owner', 'org', 'owner', 'Owner', ${timestamp})`;
  yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at) VALUES ('lead', 'org', 'Lead', 'lead', 'owner', ${timestamp})`;
  yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, last_seq, created_at) VALUES ('owner-chat', 'org', 'team_group', 0, ${timestamp})`;
  const models = yield* encodeJson(selection);
  yield* sql`INSERT INTO kin_leads (agent_id, org_id, name, level_since, models_json, worker_projects_json, owner_chat_id) VALUES ('lead', 'org', 'Lead', 0, ${models}, '[]', 'owner-chat')`;
});
export const event = (id: string) => {
  const built = decodeEvent({
    _tag: "routine",
    orgId,
    agentId,
    eventId: id,
    receivedAt: timestamp,
    dedupeKey: id,
    provenance: { _tag: "system" },
    routine: "owner_check",
  });
  if (built._tag !== "routine") throw new Error("Expected a routine event.");
  return built;
};

/** One tool call by the running turn (`work`), back once T3 has recorded it. */
export const toolCall = Effect.fn("test.toolCall")(function* (
  work: Queue.Queue<void>,
  threadId: ThreadId,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const afterSequence = yield* threads.getThreadEventSequence(threadId);
  yield* Queue.offer(work, undefined);
  yield* threads
    .streamStoredEventsFrom({ threadId, afterSequence, eventType: "turn-item.updated" })
    .pipe(
      Stream.filter(
        ({ event }) => event.type === "turn-item.updated" && event.payload.type === "dynamic_tool",
      ),
      Stream.take(1),
      Stream.runDrain,
    );
});
// A human message in the lead's lane, the chat its notices and replies go to.
export const laneMessage = (
  id: string,
  chatId = "owner-chat",
  personId = "owner",
  memberId = "owner-member",
) =>
  decodeEvent({
    _tag: "chat.message",
    orgId,
    agentId,
    eventId: id,
    receivedAt: "2026-11-08T00:00:00.000Z",
    dedupeKey: id,
    provenance: { _tag: "human", personId, memberId },
    chatId,
    messageId: id,
  });
export const run = Effect.fn("test.run")(function* () {
  const runner = yield* WakeupRunner.WakeupRunner;
  const fiber = yield* runner.runOnce(orgId, agentId).pipe(Effect.forkChild);
  yield* TestClock.adjust("20 seconds");
  return fiber;
});
export const seedDirectChats = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const chat of ["direct", "other-direct"])
    yield* sql`INSERT INTO kin_chats (chat_id, org_id, kind, direct_key, last_seq, created_at)
      VALUES (${chat}, 'org', 'direct', ${`owner:${chat}`}, 0, '2026-11-08T00:00:00.000Z')`;
});
/** The owner's stored message behind a lane event, so only the owner reads the turn. */
export const ownerSays = Effect.fn("test.ownerSays")(function* (id: string, chatId = "owner-chat") {
  const sql = yield* SqlClient.SqlClient;
  const at = "2026-11-08T00:00:00.000Z";
  yield* sql`INSERT OR IGNORE INTO kin_chat_members (member_id, org_id, chat_id, principal_kind, person_id, role, joined_at)
    VALUES (${`${chatId}-owner`}, 'org', ${chatId}, 'person', 'owner', 'owner', ${at})`;
  yield* sql`INSERT OR IGNORE INTO kin_messages (message_id, org_id, chat_id, seq, author_kind,
      author_person_id, author_member_id, author_role, kind, body, mentions_json, status, created_at)
    VALUES (${id}, 'org', ${chatId},
      (SELECT COALESCE(MAX(seq), 0) + 1 FROM kin_messages WHERE chat_id = ${chatId}), 'human', 'owner',
      ${`${chatId}-owner`}, 'owner', 'text', 'Invented question', '[]', 'posted', ${at})`;
  return laneMessage(id, chatId, "owner", `${chatId}-owner`);
});
export const wake = Effect.fn("test.wake")(function* (id: string, chatId = "direct") {
  yield* (yield* KinEventQueue.KinEventQueue).enqueue(yield* ownerSays(id, chatId));
  yield* Fiber.join(yield* run());
});

export const seedCarry = Effect.gen(function* () {
  yield* seed;
  yield* seedDirectChats;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`UPDATE kin_orgs SET name = 'Tidewater Freight' WHERE org_id = ${orgId}`;
  yield* sql`UPDATE kin_people SET display_name = 'Rhea', access = 'owner' WHERE org_id = ${orgId}`;
  yield* sql`INSERT INTO kin_people (org_id, person_id, handle, display_name, access, created_at)
    VALUES (${orgId}, 'meera', 'meera', 'Meera', 'co_owner', '2026-11-26'),
      (${orgId}, 'zoya', 'zoya', 'Zoya', 'member', '2026-11-26')`;
  yield* sql`UPDATE kin_leads SET owner_chat_id = 'direct' WHERE org_id = ${orgId}`;
  yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, created_at)
    VALUES (${orgId}, 'clients', 'Clients', 'CL', 0)`;
  yield* sql`INSERT INTO kin_records (org_id, record_id, key, register_id, title, owner_kind,
    owner_id, created_by_kind, origin_key, created_at, updated_at)
    VALUES (${orgId}, 'harborview', 'CL-7', 'clients', 'Harborview Cold Storage',
      'person', 'owner', 'person', 'harborview', 0, 0),
      (${orgId}, 'depot', 'CL-8', 'clients', 'Pier Depot',
        'person', 'owner', 'person', 'depot', 0, 0)`;
  return sql;
});
export const harborviewChanged = Effect.fn("test.harborviewChanged")(function* (count = 1) {
  const sql = yield* SqlClient.SqlClient;
  for (let i = 1; i <= count; i++)
    yield* sql`INSERT INTO kin_record_changes
      (org_id, record_id, rev, at, actor_kind, actor_id, via, kind, fields_json)
      VALUES (${orgId}, ${i % 2 === 1 ? "harborview" : "depot"}, ${i}, ${yield* Clock.currentTimeMillis},
        'person', 'meera', 'owner', 'updated',
        ${yield* encodeJson(
          Array.from({ length: count === 1 ? 1 : 30 }, (_, field) => ({
            field: `term ${field}`,
            to: `Net 15 ${"warehouse ".repeat(70)}`,
          })),
        )})`;
});

type HarnessOptions = {
  readonly sharedWith?: ReadonlyArray<ThreadId>;
  readonly releaseEntered?: Deferred.Deferred<void>;
  readonly releaseHold?: Deferred.Deferred<void>;
  readonly releaseDone?: Deferred.Deferred<void>;
  readonly hold?: Deferred.Deferred<void>;
  readonly entered?: Deferred.Deferred<void>;
  readonly failed?: boolean;
  readonly beforeTurn?: ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"];
  readonly replyText?: string;
  readonly toolOutputs?:
    | ReadonlyArray<{ readonly tool: string; readonly output: string }>
    | ((threadId: ThreadId) => ReadonlyArray<{ readonly tool: string; readonly output: string }>);
  readonly turnText?: (input: KinLeadPromptInput) => string | undefined;
  readonly recentChat?: boolean;
  /** The failed turn's failure code, as an adapter names it. */
  readonly failureCode?: string;
  /** The failed turn's failure text; a full disk names itself here. */
  readonly failureMessage?: string;
  readonly writer?: Layer.Layer<Writer.MemoryWriter, never, SqlClient.SqlClient>;
  readonly piUsage?: boolean;
  readonly cacheWrites?: ReadonlyMap<number, number>;
  readonly compactsOn?: number;
  readonly prepare?: Memory.Memory["Service"]["prepareWakeup"];
  readonly memoryChanges?: Pick<Memory.Memory["Service"], "changedItems" | "standingChange">;
  /** Reads a memory item; by default no item exists. */
  readonly readItem?: Memory.Memory["Service"]["readItemQuietly"];
  /** Each turn opens a command approval and ends only once it is answered. */
  readonly approval?: Deferred.Deferred<ProviderApprovalDecision | undefined>;
  readonly runtimeModes?: Array<RuntimeMode>;
  /** What the prompt names as this turn's files, and what each provider turn was handed. */
  readonly attachments?: ReadonlyArray<KinAttachment>;
  readonly turnAttachments?: Array<ReadonlyArray<ChatAttachment>>;
  /** `false` registers the fake provider as the default Codex instance instead of Claude. */
  readonly claude?: boolean;
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  /** Runtime requests are opened with this capability instead of `live`. */
  readonly requestCapability?: "not_resumable";
  /** Each turn stays open until it is interrupted, then ends `interrupted`. */
  readonly untilInterrupted?: boolean | ((runOrdinal: number) => boolean);
  readonly holdInterrupt?: Deferred.Deferred<void>;
  /** Replaces the in-memory database, for example with a file in a state directory. */
  readonly database?: Database;
  /** Runs inside each turn before it completes, as the provider's tool calls would. */
  readonly onTurn?: (input: { readonly threadId: ThreadId }) => Effect.Effect<void>;
  /** Each turn reports itself running, then completes only once this does. */
  readonly holdRunning?:
    | Deferred.Deferred<void>
    | ((runOrdinal: number) => Deferred.Deferred<void> | undefined);
  /** Each item is one tool call a running turn makes (`holdRunning`, `untilInterrupted`). */
  readonly work?: Queue.Queue<void>;
  /** Messages the provider received as steers into a running turn. */
  readonly providerSteers?: Queue.Queue<{ readonly runId: string; readonly messageId: string }>;
  /** Runs as the provider takes a steer; failing it fails the steer, as a rejecting provider would. */
  readonly onSteer?: (input: {
    readonly runId: string;
    readonly providerTurnId: string;
  }) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>;
  /** Building steer text fails, so no steer reaches the thread. */
  readonly steerFails?: boolean;
  /** Completes when the runner builds steer text, under the lock its send holds. */
  readonly steering?: Deferred.Deferred<void>;
  /** Every prompt the runner builds, in order. */
  readonly prompts?: Array<KinLeadPromptInput>;
  readonly standingRules?: () => string;
  readonly includeRulebook?: boolean;
  readonly standingParts?: () => ReadonlyArray<string>;
  readonly memoryIndex?: () => string;
  /** Called on every `readyLeads` pass the runner makes. */
  readonly onReadyLeads?: () => void;
  readonly afterSteerClaim?: Effect.Effect<void>;
  /** The project id bootstrap returns, read on each call. */
  readonly projectId?: () => ProjectId;
  /**
   * The real project service on the harness database instead of one fixed project; each turn
   * runs in its project's root, offered here when the turn resolves it.
   */
  readonly realProjects?: Queue.Queue<string | null>;
  /** Each thread a whole-history projection read was made of, in order. */
  readonly wholeThreadReads?: Array<ThreadId>;
  /** Called each time the runner subscribes to T3's domain events. */
  readonly onDomainSubscribe?: () => void;
  /** More of T3's events the runner hears, as if a turn outside the fake provider made them. */
  readonly domainEvents?: Queue.Queue<OrchestrationV2DomainEvent>;
  /** Replaces turn-content preparation, the last step before a wake is dispatched. */
  readonly prepareContent?: KinTurnContent["Service"]["prepare"];
};

export function harness(options: HarnessOptions = {}) {
  return harnessWith(options, Layer.empty);
}

export function harnessWith<A, E, R>(options: HarnessOptions, extra: Layer.Layer<A, E, R>) {
  // Only the runner's own reads count: T3's launch reads the thread it just created.
  const counted = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.map(ThreadManagement.ThreadManagementService, (service) => ({
      ...service,
      getThreadProjection: (threadId: ThreadId) =>
        Effect.sync(() => options.wholeThreadReads?.push(threadId)).pipe(
          Effect.andThen(service.getThreadProjection(threadId)),
        ),
      streamDomainEvents: Stream.unwrap(
        Effect.sync(() => {
          options.onDomainSubscribe?.();
          return options.domainEvents === undefined
            ? service.streamDomainEvents
            : Stream.merge(service.streamDomainEvents, Stream.fromQueue(options.domainEvents));
        }),
      ),
    })),
  );
  return WakeupRunner.layer.pipe(
    Layer.provide(counted),
    Layer.provideMerge(extra),
    Layer.provideMerge(orchestrationHarness(options)),
  );
}

/** The fake-provider orchestration stack without the wake-up runner. */
export function orchestrationHarness(options: HarnessOptions = {}) {
  const { stack, kin, database } = parts(options);
  return Layer.mergeAll(kin, stack).pipe(
    Layer.provideMerge(database),
    Layer.provide(NodeCrypto.layer),
  );
}

function parts(options: HarnessOptions) {
  const database: Database = options.database ?? defaultDatabase;
  let nativeOrdinal = 0;
  const claude = options.claude ?? true;
  const driver = ProviderDriverKind.make(claude ? "claudeAgent" : "codex");
  const instanceId = ProviderInstanceId.make(claude ? "claudeAgent" : "codex");
  const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (session) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        // Buffered as a real adapter's are, so a turn's events wait for T3's session pump to read them.
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const open = new Map<
          string,
          Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0]
        >();
        let toolCalls = 0;
        // The turn's tool calls, one per item `work` gives, while `live` says it is still open.
        const working = (
          input: Parameters<ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"]>[0],
          providerTurnId: ProviderTurnId,
          live: () => boolean,
        ) =>
          Effect.gen(function* () {
            while (options.work !== undefined) {
              yield* Queue.take(options.work);
              if (!live()) return;
              const time = yield* DateTime.now;
              const n = ++toolCalls;
              yield* Queue.offer(events, {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make(`tool-${providerTurnId}-${n}`),
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: input.rootNodeId,
                  providerThreadId: input.providerThread.id,
                  providerTurnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: input.runOrdinal * 1000 + n,
                  status: "completed",
                  title: null,
                  startedAt: time,
                  completedAt: time,
                  updatedAt: time,
                  type: "dynamic_tool",
                  toolName: "fixture_tool",
                  input: {},
                },
              });
            }
            return yield* Effect.never;
          });
        const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId,
          driver,
          providerSessionId: session.providerSessionId,
          providerSession: {
            id: session.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/private/tmp",
            model: selection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: (input) =>
            Effect.sync(() => ({
              id: ProviderThreadId.make(`native-${++nativeOrdinal}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: session.providerSessionId,
              appThreadId: input.threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native-${nativeOrdinal}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              contextUsage: null,
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            })),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: Effect.fn("test.startTurn")(function* (input) {
            if (options.beforeTurn !== undefined) yield* options.beforeTurn(input);
            options.runtimeModes?.push(input.runtimePolicy.runtimeMode);
            options.turnAttachments?.push(input.message?.attachments ?? []);
            if (options.entered !== undefined) yield* Deferred.succeed(options.entered, undefined);
            if (options.hold !== undefined) yield* Deferred.await(options.hold);
            if (options.onTurn !== undefined) yield* options.onTurn({ threadId: input.threadId });
            const time = yield* DateTime.now;
            // Turn ids are unique across threads, as a real provider's are.
            const id = ProviderTurnId.make(`turn-${input.threadId}-${input.runOrdinal}`);
            if (!options.piUsage)
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id,
                  providerThreadId: input.providerThread.id,
                  nodeId: input.rootNodeId,
                  runAttemptId: input.attemptId,
                  nativeTurnRef: null,
                  ordinal: input.runOrdinal,
                  status: "running",
                  startedAt: time,
                  completedAt: null,
                  tokenUsage: {
                    usedTokens: 22,
                    inputTokens: 18,
                    cachedInputTokens: 4,
                    outputTokens: 4,
                    updatedAt: DateTime.formatIso(time),
                  },
                  turnTokenUsage: {
                    usageScope: "main_agent",
                    usageStatus: "partial",
                    hasSubagents: false,
                    inputTokens: 18,
                    cachedInputTokens: 4,
                    outputTokens: 4,
                  },
                },
              });
            if (
              typeof options.untilInterrupted === "function"
                ? options.untilInterrupted(input.runOrdinal)
                : options.untilInterrupted
            ) {
              open.set(id, input);
              if (options.work !== undefined)
                yield* working(input, id, () => open.has(id)).pipe(Effect.forkDetach);
              return;
            }
            if (options.approval !== undefined)
              yield* Queue.offer(events, {
                type: "runtime_request.updated",
                driver,
                threadId: input.threadId,
                runtimeRequest: {
                  id: RuntimeRequestId.make(`request-${input.runOrdinal}`),
                  nodeId: input.rootNodeId,
                  providerTurnId: null,
                  nativeRequestRef: null,
                  kind: "command",
                  status: "pending",
                  responseCapability:
                    options.requestCapability === "not_resumable"
                      ? { type: "not_resumable", reason: "Fixture process stopped" }
                      : { type: "live", providerSessionId: session.providerSessionId },
                  createdAt: time,
                  resolvedAt: null,
                },
              });
            const finish = Effect.gen(function* () {
              const outputs =
                typeof options.toolOutputs === "function"
                  ? options.toolOutputs(input.threadId)
                  : options.toolOutputs;
              for (const [offset, result] of (outputs ?? []).entries())
                yield* Queue.offer(events, {
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    id: TurnItemId.make(`output:${id}:${offset}`),
                    threadId: input.threadId,
                    runId: input.runId,
                    nodeId: input.rootNodeId,
                    providerThreadId: input.providerThread.id,
                    providerTurnId: id,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: input.runOrdinal * 100 + offset,
                    status: "completed",
                    title: null,
                    startedAt: time,
                    completedAt: time,
                    updatedAt: time,
                    type: "dynamic_tool",
                    toolName: result.tool,
                    input: {},
                    output: result.output,
                  },
                });
              if (options.compactsOn === input.runOrdinal) {
                const turnItem: Extract<OrchestrationV2TurnItem, { type: "compaction" }> = {
                  id: TurnItemId.make(`compact:${id}`),
                  threadId: input.threadId,
                  runId: input.runId,
                  nodeId: input.rootNodeId,
                  providerThreadId: input.providerThread.id,
                  providerTurnId: id,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: input.runOrdinal * 100 + 99,
                  status: "completed",
                  title: null,
                  startedAt: time,
                  completedAt: time,
                  updatedAt: time,
                  type: "compaction",
                  driver,
                };
                yield* Queue.offer(events, { type: "turn_item.updated", driver, turnItem });
              }
              if (options.replyText !== undefined)
                yield* Queue.offer(events, {
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    id: TurnItemId.make(`reply:${id}`),
                    threadId: input.threadId,
                    runId: input.runId,
                    nodeId: input.rootNodeId,
                    providerThreadId: input.providerThread.id,
                    providerTurnId: id,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: input.runOrdinal * 100,
                    status: "completed",
                    title: null,
                    startedAt: time,
                    completedAt: time,
                    updatedAt: time,
                    type: "assistant_message",
                    messageId: MessageId.make(`reply:${id}`),
                    text: options.replyText,
                    streaming: false,
                  },
                });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id,
                  providerThreadId: input.providerThread.id,
                  nodeId: input.rootNodeId,
                  runAttemptId: input.attemptId,
                  nativeTurnRef: null,
                  ordinal: input.runOrdinal,
                  status: options.failed ? "failed" : "completed",
                  startedAt: time,
                  completedAt: time,
                  ...(options.piUsage
                    ? {}
                    : {
                        turnTokenUsage: {
                          usageScope: "main_agent",
                          usageStatus: "complete",
                          hasSubagents: false,
                          ...(options.cacheWrites === undefined
                            ? {}
                            : {
                                cacheCreationTokens: options.cacheWrites.get(input.runOrdinal) ?? 0,
                              }),
                          inputTokens: 20,
                          cachedInputTokens: 5,
                          outputTokens: 10,
                        },
                      }),
                  tokenUsage: {
                    usedTokens: 30,
                    inputTokens: 2,
                    cachedInputTokens: options.piUsage ? 100 : 1,
                    outputTokens: 6,
                    updatedAt: DateTime.formatIso(time),
                  },
                },
              });
              yield* Queue.offer(events, {
                type: "turn.terminal",
                driver,
                providerThreadId: input.providerThread.id,
                providerTurnId: id,
                runOrdinal: input.runOrdinal,
                ...(options.failed
                  ? {
                      status: "failed" as const,
                      failureItemOrdinal: 1,
                      failure: {
                        class: "provider_error" as const,
                        message: options.failureMessage ?? "Fixture provider failure",
                        code: options.failureCode ?? null,
                        retryable: false,
                      },
                    }
                  : { status: "completed" as const, failure: null }),
                threadDisposition: "reusable",
              });
            });
            const holdRunning =
              typeof options.holdRunning === "function"
                ? options.holdRunning(input.runOrdinal)
                : options.holdRunning;
            if (holdRunning !== undefined)
              return yield* Deferred.await(holdRunning).pipe(
                Effect.raceFirst(working(input, id, () => true)),
                Effect.andThen(finish),
                Effect.forkDetach,
              );
            if (options.approval === undefined) return yield* finish;
            yield* Deferred.await(options.approval).pipe(Effect.andThen(finish), Effect.forkDetach);
          }),
          compactThread: (input) => runtime.startTurn(input),
          steerTurn: (input) =>
            (
              options.onSteer?.({ runId: input.runId, providerTurnId: input.providerTurnId }) ??
              Effect.void
            ).pipe(
              Effect.andThen(
                options.providerSteers === undefined
                  ? Effect.void
                  : Queue.offer(options.providerSteers, {
                      runId: input.runId,
                      messageId: input.message.messageId,
                    }).pipe(Effect.asVoid),
              ),
            ),
          interruptTurn: Effect.fn("test.interruptTurn")(function* ({ providerTurnId }) {
            const turn = open.get(providerTurnId);
            if (turn === undefined) return;
            if (options.holdInterrupt !== undefined) yield* Deferred.await(options.holdInterrupt);
            open.delete(providerTurnId);
            const time = yield* DateTime.now;
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: providerTurnId,
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.runOrdinal,
                status: "interrupted",
                startedAt: time,
                completedAt: time,
              },
            });
            yield* Queue.offer(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: turn.providerThread.id,
              providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "interrupted",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
          respondToRuntimeRequest: (response) =>
            options.approval === undefined
              ? Effect.void
              : Deferred.succeed(options.approval, response.decision).pipe(Effect.asVoid),
          readThreadSnapshot: () => Effect.die("unused snapshot"),
          rollbackThread: () => Effect.die("unused rollback"),
          forkThread: () => Effect.die("unused fork"),
        };
        return runtime;
      }),
  };
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    { name: "kin-wakeup" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: database,
      ...(options.realProjects === undefined
        ? {}
        : {
            projectCwd: (cwd: string | null) =>
              Queue.offer(options.realProjects!, cwd).pipe(Effect.asVoid),
          }),
    },
  );
  const settings = ServerSettings.layerTest(options.settings);
  const receipts = CommandReceiptStore.layer.pipe(Layer.provide(database));
  const sharedWith = options.sharedWith;
  const management = ThreadManagement.layer.pipe(
    Layer.updateService(ProviderSessionManager.ProviderSessionManagerV2, (sessions) => ({
      ...sessions,
      otherWorkingThreads:
        sharedWith === undefined ? sessions.otherWorkingThreads : () => Effect.succeed(sharedWith),
      releaseUnlessBusy: Effect.fn("test.releaseUnlessBusy")(function* (input) {
        if (options.releaseEntered !== undefined)
          yield* Deferred.succeed(options.releaseEntered, undefined);
        if (options.releaseHold !== undefined) yield* Deferred.await(options.releaseHold);
        const released = yield* sessions.releaseUnlessBusy(input);
        if (options.releaseDone !== undefined)
          yield* Deferred.succeed(options.releaseDone, undefined);
        return released;
      }),
    })),
    Layer.provide(Layer.mergeAll(orchestration, settings, receipts)),
  );
  const current = () =>
    options.projectId === undefined ? project : { ...project, id: options.projectId() };
  const projectLayer =
    options.realProjects !== undefined
      ? RuntimeLayer.layerProjectService.pipe(
          Layer.provide(
            ProjectEnrichmentService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
                    resolve: () => Effect.succeed(null),
                  }),
                  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({
                    invalidate: () => Effect.void,
                    resolvePath: () => Effect.succeed(null),
                  }),
                ),
              ),
            ),
          ),
          Layer.provide(
            Layer.mergeAll(
              WorkspacePaths.layer,
              ThreadCommandExecutor.layer,
              settings,
              database,
              ServerConfig.layerTest(process.cwd(), { prefix: "kin-wakeup-projects-" }),
            ),
          ),
          Layer.provide(NodeServices.layer),
        )
      : Layer.mock(ProjectService.ProjectService)({
          bootstrap: () => Effect.sync(() => ({ project: current(), created: true })),
          update: () => Effect.sync(current),
          getById: () => Effect.sync(() => Option.some(current())),
          getByWorkspaceRoot: () => Effect.sync(() => Option.some(current())),
        });
  const external = Layer.mergeAll(
    projectLayer,
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
    Layer.mock(CheckpointStore.CheckpointStore)({ isGitRepository: () => Effect.succeed(false) }),
    Layer.mock(GitWorkflow.GitWorkflowService)({ currentBranch: () => Effect.succeed(null) }),
    // Native schedules are exercised in triggers/scheduledTasks.test.ts.
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    Layer.mock(TextGeneration.TextGeneration)({}),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: () => Effect.succeed({ status: "no-script" }),
    }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/private/tmp",
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () => Effect.succeedNone,
    }),
    // A lead's thread is never a multi-repository task folder.
    Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    ProviderRegistryMock.layer(),
    settings,
  );
  const launch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        external,
        management,
        receipts,
        orchestration,
        IdAllocator.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(database)),
        NodeServices.layer,
      ),
    ),
  );
  const queueLayer =
    options.onReadyLeads === undefined && options.afterSteerClaim === undefined
      ? KinEventQueue.layer
      : Layer.effect(
          KinEventQueue.KinEventQueue,
          Effect.map(KinEventQueue.KinEventQueue, (queue) => ({
            ...queue,
            readyLeads: (orgId: Parameters<typeof queue.readyLeads>[0]) =>
              Effect.sync(() => options.onReadyLeads?.()).pipe(
                Effect.andThen(queue.readyLeads(orgId)),
              ),
            steer: (input) =>
              queue.steer(input).pipe(Effect.tap(() => options.afterSteerClaim ?? Effect.void)),
          })),
        ).pipe(Layer.provide(KinEventQueue.layer));
  const kin = Layer.mergeAll(
    queueLayer,
    // As in production, the runner reads chats and cards (`WakeupRunner.staleStart`).
    KinChatRepository.layer,
    KinStop.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          KinEventQueue.layer,
          Hub.layer.pipe(Layer.provideMerge(KinChatRepository.layer)),
        ),
      ),
    ),
    Budget.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          MemoryCache.layer,
          KinEventQueue.layer,
          Hub.layer.pipe(Layer.provideMerge(KinChatRepository.layer)),
        ),
      ),
    ),
    KinLeadRegistry.layer,
    KinIdentity.KinIdentity.layer.pipe(
      Layer.provide(KinChatRepository.layer),
      Layer.provide(
        Layer.succeed(KinIdentity.KinIdentityConfig, {
          orgName: "Org",
          ownerHandle: "owner",
          ownerDisplayName: "Owner",
        }),
      ),
    ),
    Layer.effect(
      KinLeadPrompt,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const build = Effect.fn("test.buildLeadPrompt")(
          function* (input: KinLeadPromptInput) {
            yield* recordAudience(input, yield* turnAudience(input));
            input.observePrompt?.(
              fingerprintPrompt(
                options.standingParts?.() ?? ["invented standing"],
                options.memoryIndex?.() ?? "invented index",
              ),
            );
            options.prompts?.push(input);
            return "Wake up";
          },
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.orDie,
        );
        return KinLeadPrompt.of({
          build,
          inspectStanding: () =>
            Effect.sync(
              () =>
                fingerprintPrompt(options.standingParts?.() ?? ["invented standing"], undefined)
                  .standing,
            ),
          buildSession: Effect.fn("test.buildLeadSession")(function* (input) {
            const full = yield* build(input);
            const index = yield* encodeJson(options.memoryIndex?.() ?? "invented index").pipe(
              Effect.orDie,
            );
            const recent = options.recentChat
              ? yield* Effect.gen(function* () {
                  const chatId = (yield* turnChat(input))?.chatId ?? null;
                  return yield* sql<{ seq: number; changeSeq: number; body: string }>`
                    SELECT seq, change_seq AS "changeSeq", body FROM kin_messages
                    WHERE org_id = ${input.orgId} AND chat_id = ${chatId} AND (author_agent_id = ${input.agentId} OR author_kind = 'human')
                      AND status = 'posted' ORDER BY seq`;
                }).pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.orDie)
              : [];
            const sections = {
              header: "Tidewater Freight",
              ...(recent.length === 0
                ? {}
                : {
                    recentChat: `${PROMPT_HEADINGS.recentChat}

${quoteLines(
  QUOTE_LABELS.recentChat,
  recent.map(({ body }) => body),
)}`,
                  }),
            };
            return {
              full:
                options.includeRulebook &&
                (yield* turnAudience(input).pipe(
                  Effect.provideService(SqlClient.SqlClient, sql),
                  Effect.orDie,
                )) === "owner_only"
                  ? `# Standing rules\n\n${options.standingRules?.() ?? "invented standing"}\n\n${full}`
                  : full,
              message: options.turnText?.(input) ?? "Tidewater message",
              confinedDelta: () => sections.header,
              standing: "Tidewater standing",
              standingRules: options.standingRules?.() ?? "invented standing",
              standingKey: "tidewater",
              confinedStandingKey: (options.standingParts?.() ?? ["Tidewater standing"]).join("\n"),
              sections,
              index,
              delta:
                input.previous === undefined
                  ? "Tidewater Freight"
                  : options.memoryIndex === undefined && !options.recentChat
                    ? `${CARRIED_TURN_NOTE}

Tidewater Freight`
                    : renderSessionDelta(
                        {
                          sections,
                          index,
                          recentChatSeqs: recent.map(({ seq }) => seq),
                          recentChatChangeSeqs: recent.map(({ changeSeq }) => changeSeq),
                        },
                        input.previous,
                      ).delta,
              indexChanged: 0,
              compactInstructions: "",
              workChanges: undefined,
              fullWorkChanges: undefined,
            };
          }),
          steer: (input) =>
            (options.steering === undefined
              ? Effect.void
              : Deferred.succeed(options.steering, undefined).pipe(Effect.asVoid)
            ).pipe(
              Effect.andThen(
                options.steerFails
                  ? Effect.fail(
                      new KinLeadPromptError({
                        orgId: input.orgId,
                        reason: "Fixture steer failure",
                      }),
                    )
                  : Effect.succeed("Steered"),
              ),
            ),
          attachments: () => Effect.succeed(options.attachments ?? []),
        });
      }),
    ),
    Layer.succeed(
      KinTurnContent,
      KinTurnContent.of({ prepare: options.prepareContent ?? Effect.succeed }),
    ),
    Layer.mock(Memory.Memory)({
      prepareWakeup:
        options.prepare ??
        (() =>
          Effect.succeed({
            head: "abc",
            indexAsOf: DateTime.makeUnsafe(timestamp),
            read: "/private/tmp",
          })),
      checkoutPaths: () => Effect.succeed({ writer: "/private/tmp", read: "/private/tmp" }),
      ensureCheckouts: () => Effect.succeed({ writer: "/private/tmp", read: "/private/tmp" }),
      rememberPublished: () => Effect.die("Unused"),
      readRulesBook: () => Effect.die("Unused"),
      readRules: () => Effect.sync(() => options.standingRules?.() ?? "invented standing"),
      standingChange:
        options.memoryChanges?.standingChange ??
        (() => Clock.currentTimeMillis.pipe(Effect.map((at) => ({ at })))),
      ...(options.memoryChanges?.changedItems === undefined
        ? {}
        : { changedItems: options.memoryChanges.changedItems }),
      readPromptSnapshot: () =>
        Effect.succeed({ rules: "rules", index: "index", items: [], bodies: new Map() }),
      readItemQuietly:
        options.readItem ?? ((orgId, id) => Effect.fail(new Memory.MemoryNotFound({ orgId, id }))),
    }),
  );
  const stack = Layer.mergeAll(
    launch,
    management,
    projectLayer,
    orchestration,
    settings,
    Layer.effect(
      KinIssuedTokens.KinIssuedTokens,
      Effect.map(KinIssuedTokens.make, (tokens) => tokens.service),
    ),
    McpSessionRegistry.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          Layer.mock(HttpServer.HttpServer)({
            address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
          }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("test")),
          }),
        ),
      ),
    ),
  );
  return {
    database,
    stack,
    kin: Layer.merge(kin, (options.writer ?? Layer.empty).pipe(Layer.provide(database))),
  };
}
