import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  BotId,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type BotUpsertInput,
  DEFAULT_BOT_CONFIGURE_TRUHUB,
  DEFAULT_BOT_OWNER_GATEWAY,
} from "@t3tools/contracts/bots";
import {
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BotChannel from "./BotChannel.ts";
import * as BotGateway from "./BotGateway.ts";
import * as BotBehaviourRunner from "./BotBehaviourRunner.ts";
import * as Kev from "./Kev.ts";
import * as KevBinding from "./KevBinding.ts";
import * as ProactiveGate from "./ProactiveGate.ts";
import * as BotService from "./BotService.ts";
import * as BotThreads from "./BotThreads.ts";
import * as BotWorkspace from "./BotWorkspace.ts";
import * as BotWriteWindows from "./BotWriteWindows.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { allBlockedNotice, formatResetTime } from "../provider/ProviderFailover.ts";

const projectId = ProjectId.make("project-1");
const botsProjectId = ProjectId.make("project-bots");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const botInput = (overrides: Partial<BotUpsertInput> = {}): BotUpsertInput => ({
  name: "Helper",
  kind: "personal",
  instructions: "Answer briefly.",
  modelSelection: { instanceId: claude, model: "claude-haiku-4-5" },
  runtimeMode: "full-access",
  projectId,
  workspaceStrategy: { type: "root" },
  toolPolicy: { mcpServers: [], allow: ["Read"], deny: [] },
  wake: { mentions: true, directMessages: true, routines: false },
  enabled: true,
  ...overrides,
});

const relayAsker = { channel: "team-relay", id: "person-1", displayName: "Pat" };

interface World {
  readonly sql: SqlClient.SqlClient;
  readonly launches: Ref.Ref<Array<ThreadLaunchService.ThreadLaunchInput>>;
  readonly commands: Ref.Ref<Array<OrchestrationV2ServerCommand>>;
  readonly threads: Ref.Ref<Set<ThreadId>>;
  readonly activeRuns: Ref.Ref<Set<ThreadId>>;
  readonly requests: Ref.Ref<Map<RuntimeRequestId, OrchestrationV2RuntimeRequest>>;
  readonly runMessage: Ref.Ref<string | undefined>;
  /** Another wake is starting the thread: it is not visible yet and its launch replays. */
  readonly launchRace: Ref.Ref<boolean>;
  /** Simulates a thread launch failure before or after creating the thread projection. */
  readonly failLaunch: Ref.Ref<"none" | "before-thread" | "after-thread">;
  /** Simulates a projection read failure when checking whether onboarding already happened. */
  readonly failProjectionRead: Ref.Ref<"none" | "messages-by-id" | "thread-records">;
  /** Interrupts `upsert` right after the bot transaction commits, before onboarding runs. */
  readonly interruptOnBotSaved: Ref.Ref<boolean>;
  /** Message ids already accepted per thread (`threadId\nmessageId`). */
  readonly sentMessages: Ref.Ref<Set<string>>;
  /** Emits each completed launch so startup recovery tests wait deterministically. */
  readonly launchQueue: Queue.Queue<ThreadLaunchService.ThreadLaunchInput>;
  /** What the test channel ("team-relay") was told: replies and bot changes. */
  readonly told: Ref.Ref<Array<string>>;
  /** The thread's projected messages, as the run's final answer is read from them. */
  readonly messages: Ref.Ref<Array<Record<string, unknown>>>;
  /** The approval card's item and the tool call it belongs to, once projected. */
  readonly approvalItems: Ref.Ref<Array<Record<string, unknown>>>;
  /** A bot thread's runs, error items and user messages, as provider failover reads them. */
  readonly failoverRecords: Ref.Ref<FailoverRecords | null>;
  /** System notices written into threads. */
  readonly notices: Ref.Ref<Array<string>>;
}

interface FailoverRecords {
  readonly runs: ReadonlyArray<Record<string, unknown>>;
  readonly turnItems: ReadonlyArray<Record<string, unknown>>;
  readonly messages: ReadonlyArray<Record<string, unknown>>;
}

const makeWorld = Effect.gen(function* () {
  return {
    sql: yield* SqlClient.SqlClient,
    launches: yield* Ref.make<Array<ThreadLaunchService.ThreadLaunchInput>>([]),
    commands: yield* Ref.make<Array<OrchestrationV2ServerCommand>>([]),
    threads: yield* Ref.make(new Set<ThreadId>()),
    activeRuns: yield* Ref.make(new Set<ThreadId>()),
    requests: yield* Ref.make(new Map<RuntimeRequestId, OrchestrationV2RuntimeRequest>()),
    runMessage: yield* Ref.make<string | undefined>(undefined),
    launchRace: yield* Ref.make(false),
    failLaunch: yield* Ref.make<"none" | "before-thread" | "after-thread">("none"),
    failProjectionRead: yield* Ref.make<"none" | "messages-by-id" | "thread-records">("none"),
    interruptOnBotSaved: yield* Ref.make(false),
    sentMessages: yield* Ref.make(new Set<string>()),
    launchQueue: yield* Queue.unbounded<ThreadLaunchService.ThreadLaunchInput>(),
    told: yield* Ref.make<Array<string>>([]),
    messages: yield* Ref.make<Array<Record<string, unknown>>>([]),
    approvalItems: yield* Ref.make<Array<Record<string, unknown>>>([]),
    failoverRecords: yield* Ref.make<FailoverRecords | null>(null),
    notices: yield* Ref.make<Array<string>>([]),
  } satisfies World;
});

const projectionLayer = (world: World) =>
  Layer.mock(ProjectionStore.ProjectionStoreV2)({
    findThread: (threadId) =>
      Effect.gen(function* () {
        if (yield* Ref.get(world.launchRace)) return null;
        return (yield* Ref.get(world.threads)).has(threadId) ? ({ id: threadId } as never) : null;
      }),
    getMessagesById: (threadId, messageIds) =>
      Effect.gen(function* () {
        if ((yield* Ref.get(world.failProjectionRead)) === "messages-by-id") {
          return yield* Effect.fail(new Error("Projection getMessagesById unavailable.") as never);
        }
        const sent = yield* Ref.get(world.sentMessages);
        return new Map(
          messageIds
            .filter((id) => sent.has(`${threadId}\n${id}`))
            .map((id) => [id, { id, threadId } as never]),
        );
      }),
    getThreadRecords: ((
      threadId: ThreadId,
      fields: ReadonlyArray<string>,
      filter?: ProjectionStore.ProjectionRecordFilter,
    ) =>
      Effect.gen(function* () {
        if ((yield* Ref.get(world.failProjectionRead)) === "thread-records") {
          return yield* Effect.fail(new Error("Projection getThreadRecords unavailable.") as never);
        }
        const failover = yield* Ref.get(world.failoverRecords);
        if (failover !== null && fields.includes("runs") && fields.includes("turnItems")) {
          return {
            runs: failover.runs,
            turnItems: failover.turnItems,
            messages: fields.includes("messages") ? failover.messages : [],
            runtimeRequests: [],
          };
        }
        const active = (yield* Ref.get(world.activeRuns)).has(threadId);
        const messageId = yield* Ref.get(world.runMessage);
        const requests = [...(yield* Ref.get(world.requests)).values()];
        return {
          runs: fields.includes("runs")
            ? (filter?.runIds ?? [RunId.make("run-1")]).map((id) => ({
                id,
                status: active ? "running" : "completed",
                userMessageId: messageId,
              }))
            : [],
          runtimeRequests: requests.filter((request) => request.status === "pending"),
          messages: fields.includes("messages")
            ? (yield* Ref.get(world.messages)).filter(
                (message) =>
                  message.threadId === threadId &&
                  (filter?.messageRunIds === undefined ||
                    filter.messageRunIds.includes(message.runId as RunId)) &&
                  (filter?.messageRoles === undefined ||
                    filter.messageRoles.includes(message.role as never)),
              )
            : [],
          turnItems: fields.includes("turnItems")
            ? (yield* Ref.get(world.approvalItems)).filter(
                (item) =>
                  filter?.turnItemNodeIds === undefined ||
                  filter.turnItemNodeIds.includes(item.nodeId as NodeId),
              )
            : [],
        };
      })) as never,
    getRuntimeResponseContext: (_threadId, requestId) =>
      Effect.gen(function* () {
        const items = yield* Ref.get(world.approvalItems);
        return {
          request: (yield* Ref.get(world.requests)).get(requestId),
          node: { runId: RunId.make("run-1"), parentNodeId: NodeId.make("tool-node") } as never,
          item: items.find(
            (item) => item.type === "approval_request" && item.requestId === requestId,
          ) as never,
          session: undefined,
        };
      }),
    getRuntimeRequest: (_threadId, requestId) =>
      Ref.get(world.requests).pipe(Effect.map((requests) => requests.get(requestId))),
  });

/** The secret store's files, by name; shared so a test can look at what was written. */
const secretFiles = new Map<string, Uint8Array>();

const serviceLayer = (
  world: World,
  options: {
    readonly botsEnabled?: boolean;
    readonly settingsServers?: ReadonlyArray<string>;
    /** T3's home: bots without a project get brain folders in it. */
    readonly baseDir?: string;
  } = {},
) => {
  const projections = projectionLayer(world);
  const brains =
    options.baseDir === undefined
      ? Layer.empty
      : BotWorkspace.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(options.baseDir, options.baseDir)),
          Layer.provide(
            Layer.mock(ProjectService.ProjectService)({
              bootstrap: () =>
                Effect.succeed({ project: { id: botsProjectId }, created: false } as never),
            }),
          ),
          Layer.provideMerge(NodeServices.layer),
          Layer.provide(NodeCrypto.layer),
        );
  return BotService.layer.pipe(
    Layer.provideMerge(BotWriteWindows.layer),
    Layer.provideMerge(BotGateway.layer),
    Layer.provideMerge(BotThreads.layer),
    Layer.provide(brains),
    Layer.provide(
      Layer.mergeAll(
        McpProviderSessions.layer,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("no requests")),
        ),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: (name) => Effect.sync(() => Option.fromNullishOr(secretFiles.get(name))),
          set: (name, value) => Effect.sync(() => void secretFiles.set(name, value)),
          remove: (name) => Effect.sync(() => void secretFiles.delete(name)),
        }),
      ),
    ),
    Layer.provide(
      Layer.mergeAll(
        projections,
        ServerSettings.layerTest({
          botsEnabled: options.botsEnabled ?? true,
          mcpServers: Object.fromEntries(
            (options.settingsServers ?? []).map((name) => [
              name,
              {
                enabled: true,
                transport: { type: "http", url: "https://own.example.test", headers: [] },
              },
            ]),
          ),
        }),
        BotBehaviourRunner.layer.pipe(
          Layer.provide(
            ProactiveGate.layer.pipe(
              Layer.provide(Layer.merge(Kev.layer, KevBinding.layer)),
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make(() => Effect.die("no requests")),
                  ),
                  projections,
                  ServerSettings.layerTest(),
                  Layer.mock(ServerSecretStore.ServerSecretStore)({
                    get: () => Effect.succeedNone,
                  }),
                ),
              ),
            ),
          ),
        ),
        Layer.sync(BotChannel.BotChannels, () =>
          BotChannel.makeRegistry([
            {
              id: "team-relay",
              reply: (input) =>
                Ref.update(world.told, (all) => [
                  ...all,
                  `reply:${input.conversationKey}:${input.wakeId}:${input.text}:for ${input.asker?.displayName ?? "?"}`,
                ]),
              askApproval: (input) =>
                Ref.update(world.told, (all) => [
                  ...all,
                  `ask:${input.summary ?? ""}${
                    input.writeWindows === undefined
                      ? ""
                      : ` windows:${input.writeWindows.join(",")}`
                  }`,
                ]),
              writeWindowChanged: (change) =>
                Ref.update(world.told, (all) => [
                  ...all,
                  `window:${change._tag}:${change.grant.displayName}:${change.grant.choice}${
                    change._tag === "ended" ? `:${change.reason}` : ""
                  }`,
                ]),
              linkToThread: (threadId) => `/env/${threadId}`,
              botChanged: (change) =>
                Effect.gen(function* () {
                  if (change._tag === "deleted") {
                    yield* Ref.update(world.told, (all) => [...all, "deleted"]);
                    return;
                  }
                  if (yield* Ref.get(world.interruptOnBotSaved)) {
                    return yield* Effect.interrupt;
                  }
                  yield* Ref.update(world.told, (all) => [
                    ...all,
                    `saved:${change.bot.enabled ? "on" : "off"}`,
                  ]);
                }),
            },
          ]),
        ),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({
          launch: (input) =>
            Effect.gen(function* () {
              // Like the real launcher: reusing a thread needs an empty thread that already exists.
              if (
                input.reuseExistingThread === true &&
                !(yield* Ref.get(world.threads)).has(input.threadId!)
              ) {
                return yield* new ThreadLaunchService.ThreadLaunchError({
                  operation: "update-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId: input.threadId,
                  cause: new Error("No orchestration projection exists for this thread."),
                });
              }
              const failure = yield* Ref.get(world.failLaunch);
              if (failure === "before-thread") {
                return yield* new ThreadLaunchService.ThreadLaunchError({
                  operation: "create-thread",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId: input.threadId,
                  cause: new Error("Provider unavailable."),
                });
              }
              yield* world.sql`
                INSERT OR IGNORE INTO orchestration_v2_projection_threads
                  (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                   created_at, updated_at, payload_json)
                VALUES (${input.threadId!}, ${input.projectId}, ${input.title}, 'claudeAgent',
                  ${input.runtimeMode}, ${input.interactionMode}, '2026-01-01', '2026-01-01', '{}')
              `.pipe(Effect.orDie);
              if (failure === "after-thread") {
                yield* Ref.update(world.threads, (all) => new Set(all).add(input.threadId!));
                return yield* new ThreadLaunchService.ThreadLaunchError({
                  operation: "dispatch-message",
                  commandId: input.commandId,
                  projectId: input.projectId,
                  threadId: input.threadId,
                  cause: new Error("Initial message dispatch failed."),
                });
              }
              if (
                input.initialMessage?.messageId !== undefined &&
                !(yield* Ref.get(world.launchRace))
              ) {
                const key = `${input.threadId!}\n${input.initialMessage.messageId}`;
                yield* Ref.update(world.sentMessages, (all) => new Set(all).add(key));
              }
            }).pipe(
              Effect.andThen(Ref.update(world.launches, (all) => [...all, input])),
              Effect.andThen(Ref.update(world.threads, (all) => new Set(all).add(input.threadId!))),
              Effect.andThen(Queue.offer(world.launchQueue, input)),
              Effect.andThen(Ref.get(world.launchRace)),
              Effect.map((resumed) => ({
                threadId: input.threadId!,
                projection: {} as never,
                resumed,
              })),
            ),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: (command) =>
            Ref.update(world.commands, (all) => [...all, command]).pipe(
              Effect.andThen(
                command.type === "message.dispatch"
                  ? Ref.update(world.sentMessages, (all) =>
                      new Set(all).add(`${command.threadId}\n${command.messageId}`),
                    )
                  : Effect.void,
              ),
              Effect.as({ sequence: 1 } as never),
            ),
          streamDomainEvents: Stream.empty,
        }),
        Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
          get: (instanceId) =>
            Effect.succeed({
              getCapabilities: () =>
                Effect.succeed({
                  toolPolicy: { enforcement: instanceId === claude ? "native" : "none" },
                } as never),
            } as never),
        }),
        Layer.mock(EventSink.EventSinkV2)({
          write: (input) =>
            Ref.update(world.notices, (all) => [
              ...all,
              ...input.events.flatMap((event) =>
                event.type === "turn-item.updated" && event.payload.type === "system_notice"
                  ? [event.payload.message]
                  : [],
              ),
            ]).pipe(Effect.as({ committed: true } as never)),
        }),
        Layer.mock(IdAllocator.IdAllocatorV2)({
          allocate: { event: () => Effect.succeed("event-1" as never) } as never,
          derive: {
            runSignalTurnItem: ({ runId, signal }: { runId: string; signal: string }) =>
              `turn-item:${runId}:${signal}`,
          } as never,
        }),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(projections),
  );
};

const pendingRequest = (id: string): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make(id),
  nodeId: NodeId.make("node-1"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "command",
  status: "pending",
  responseCapability: { type: "live", providerSessionId: "session-1" as never },
  createdAt: DateTime.makeUnsafe(0),
  resolvedAt: null,
});

const auditRows = (botId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly kind: string;
      readonly subject: string;
      readonly outcome: string;
      readonly asker: string | null;
    }>`SELECT kind, subject, outcome, asker FROM bot_audit WHERE bot_id = ${botId} ORDER BY audit_id`;
  });

const run = <A, E>(
  world: World,
  body: Effect.Effect<
    A,
    E,
    | BotService.BotService
    | BotThreads.BotThreads
    | BotWriteWindows.BotWriteWindows
    | SqlClient.SqlClient
  >,
  options?: Parameters<typeof serviceLayer>[1],
) => body.pipe(Effect.provide(serviceLayer(world, options)));

it.layer(SqlitePersistence.layerMemory)("BotService", (it) => {
  it.effect("refuses every call while the Labs flag is off", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const exit = yield* run(
        world,
        Effect.gen(function* () {
          return yield* (yield* BotService.BotService).list();
        }),
        { botsEnabled: false },
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      assert.include(JSON.stringify(exit), "disabled-in-settings");
    }),
  );

  it.effect("saves a bot, lists it, and audits the change without its instructions", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const input = botInput({ avatar: "ember", avatarColor: "honey" });
          const { bot } = yield* bots.upsert(input);
          assert.strictEqual(bot.rulesRev, 1);
          const edit = botInput({ id: bot.id, instructions: "Be kind." });
          const edited = yield* bots.upsert(edit);
          assert.strictEqual(edited.bot.rulesRev, 2);
          assert.strictEqual(edited.bot.avatar, "ember");
          const rename = { ...edit, name: "Renamed", avatar: "moss" as const };
          assert.strictEqual((yield* bots.upsert(rename)).bot.rulesRev, 2);
          const { bots: listed } = yield* bots.list();
          assert.deepStrictEqual(
            listed.map((entry) => [entry.name, entry.avatar, entry.avatarColor]),
            [["Renamed", "moss", "honey"]],
          );
          const reset = yield* bots.upsert({ ...rename, avatarColor: null });
          assert.isUndefined(reset.bot.avatarColor);
          assert.notInclude(JSON.stringify(yield* auditRows(bot.id)), "Be kind");
          yield* bots.delete({ id: bot.id });
          assert.lengthOf((yield* bots.list()).bots, 0);
        }),
      );
    }),
  );

  it.effect("stores a bot's character, keeps it when left out, and clears it on null", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(
            botInput({ avatar: "pip", avatarCharacter: "sprout-2" }),
          );
          assert.strictEqual(bot.avatarCharacter, "sprout-2");
          const kept = yield* bots.upsert(botInput({ id: bot.id, name: "Renamed" }));
          assert.strictEqual(kept.bot.avatarCharacter, "sprout-2");
          assert.deepStrictEqual(
            (yield* bots.list()).bots.map((entry) => [entry.avatar, entry.avatarCharacter]),
            [["pip", "sprout-2"]],
          );
          const cleared = yield* bots.upsert(botInput({ id: bot.id, avatarCharacter: null }));
          assert.isUndefined(cleared.bot.avatarCharacter);
          assert.isUndefined((yield* bots.list()).bots[0]?.avatarCharacter);
        }),
      );
    }),
  );

  it.effect("gives a bot saved without a project its own brain folder, kept across renames", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-bot-brain-",
      });
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { projectId: _project, workspaceStrategy: _strategy, ...brainInput } = botInput();
          const { bot } = yield* bots.upsert(brainInput);
          assert.strictEqual(bot.projectId, botsProjectId);
          assert.isDefined(bot.brainPath);
          assert.isTrue(bot.brainPath!.startsWith(`${baseDir}/bots/helper-`));
          assert.deepStrictEqual(bot.workspaceStrategy, {
            type: "existing_worktree",
            worktreePath: bot.brainPath!,
          });
          const renamed = yield* bots.upsert({ ...brainInput, id: bot.id, name: "Renamed" });
          assert.strictEqual(renamed.bot.brainPath, bot.brainPath);
          // Saving with the same project and no strategy keeps the brain.
          const kept = yield* bots.upsert({ ...brainInput, id: bot.id, projectId: botsProjectId });
          assert.strictEqual(kept.bot.brainPath, bot.brainPath);
          const moved = yield* bots.upsert(botInput({ id: bot.id }));
          assert.isUndefined(moved.bot.brainPath);
          assert.deepStrictEqual(moved.bot.workspaceStrategy, { type: "root" });
        }),
        { baseDir },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("greets the owner once from a new brain bot, seeded from its instructions", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-bot-onboarding-",
      });
      const created = yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { projectId: _project, workspaceStrategy: _strategy, ...brainInput } = botInput();
          const { bot } = yield* bots.upsert(brainInput);
          const launches = yield* Ref.get(world.launches);
          assert.lengthOf(launches, 1);
          assert.strictEqual(bot.latestThreadId, launches[0]!.threadId);
          assert.include(
            launches[0]!.initialMessage?.text ?? "",
            "introduce yourself warmly as Helper",
          );
          const greeting = launches[0]!.initialMessage?.text ?? "";
          assert.include(greeting, "Truly Free (Truly Free Home)");
          assert.include(greeting, "current verified name");
          assert.include(greeting, "do not ask what your role is");
          assert.include(greeting, "Skip setup questions");
          assert.include(greeting, "Never ask for credentials");
          const agents = yield* bots.brainFileRead({ botId: bot.id, path: "AGENTS.md" as never });
          assert.notInclude(agents.content, "Answer briefly.");
          assert.include(agents.content, "Do not copy or duplicate the standing mission here");
          // Custom brain preferences survive standing instruction edits without stale mission copies.
          yield* bots.brainFileWrite({
            botId: bot.id,
            path: "AGENTS.md" as never,
            content: "# Helper\n\n## Confirmed Preferences\n- Use short bullet summaries.\n",
          });
          yield* bots.brainFileWrite({
            botId: bot.id,
            path: "MEMORY.md" as never,
            content: "# Memory\n\n- Weekly launch checklist.\n",
          });
          const updated = yield* bots.upsert({
            ...brainInput,
            id: bot.id,
            instructions: "Be kind.",
          });
          assert.strictEqual(updated.bot.instructions, "Be kind.");
          assert.strictEqual(updated.bot.rulesRev, 2);
          assert.lengthOf(yield* Ref.get(world.launches), 1);
          const policy = yield* (yield* BotThreads.BotThreads).forThread(bot.latestThreadId!);
          assert.strictEqual(policy?.instructions, "Be kind.");
          const agentsAfter = yield* bots.brainFileRead({
            botId: bot.id,
            path: "AGENTS.md" as never,
          });
          assert.strictEqual(
            agentsAfter.content,
            "# Helper\n\n## Confirmed Preferences\n- Use short bullet summaries.\n",
          );
          const memoryAfter = yield* bots.brainFileRead({
            botId: bot.id,
            path: "MEMORY.md" as never,
          });
          assert.strictEqual(memoryAfter.content, "# Memory\n\n- Weekly launch checklist.\n");
          // A bot in a project, or created off, has no brain to onboard into.
          yield* bots.upsert(botInput({ name: "Plain" }));
          yield* bots.upsert({ ...brainInput, name: "Off", enabled: false });
          assert.lengthOf(yield* Ref.get(world.launches), 1);

          // The managed project was recreated after onboarding. A new chat must launch in
          // the current one, keeping the existing brain and leaving the greeting alone.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE bot SET project_id = 'removed-project' WHERE bot_id = ${bot.id}`;
          const next = yield* bots.message({ botId: bot.id, text: "hi" });
          const second = (yield* Ref.get(world.launches))[1]!;
          assert.notStrictEqual(next.threadId, bot.latestThreadId);
          assert.strictEqual(second.projectId, botsProjectId);
          assert.deepStrictEqual(second.workspaceStrategy, bot.workspaceStrategy);
          assert.strictEqual(second.initialMessage?.text, "hi");
          const latest = bots
            .list()
            .pipe(Effect.map(({ bots }) => bots.find((b) => b.id === bot.id)));
          assert.strictEqual((yield* latest)?.latestThreadId, next.threadId);
          assert.strictEqual((yield* latest)?.projectId, botsProjectId);

          // A reservation that failed before thread.create must not replace the working chat.
          yield* sql`INSERT INTO bot_conversation
            SELECT bot_id, channel, 'failed', 'thread:bot:failed', asker_json, created_at
            FROM bot_conversation WHERE thread_id = ${next.threadId}`;
          assert.strictEqual((yield* latest)?.latestThreadId, next.threadId);
          const followUp = yield* bots.wakeOwnerThread({
            asker: BotThreads.T3_OWNER_ASKER,
            botId: bot.id,
            text: "hello",
            wakeId: "owner-next",
          });
          assert.strictEqual(followUp.threadId, next.threadId);
          return { botId: bot.id, threadId: bot.latestThreadId! };
        }),
        { baseDir },
      );
      // After a simulated restart (fresh service layer over the same DB and brain folder),
      // the edited standing mission and custom brain files still hold without re-greeting.
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const threads = yield* BotThreads.BotThreads;
          const saved = (yield* bots.list()).bots.find((entry) => entry.id === created.botId)!;
          assert.strictEqual(saved.instructions, "Be kind.");
          assert.strictEqual(saved.rulesRev, 2);
          const policy = yield* threads.forThread(saved.latestThreadId!);
          assert.strictEqual(policy?.instructions, "Be kind.");
          const agents = yield* bots.brainFileRead({
            botId: saved.id,
            path: "AGENTS.md" as never,
          });
          assert.include(agents.content, "Use short bullet summaries.");
          const memory = yield* bots.brainFileRead({
            botId: saved.id,
            path: "MEMORY.md" as never,
          });
          assert.include(memory.content, "Weekly launch checklist.");
          assert.lengthOf(yield* Ref.get(world.launches), 2);
        }),
        { baseDir },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "recovers failed creation onboarding via edit, re-enable, restart, or partial launch without duplicate greetings",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-bot-onboarding-recovery-",
        });
        const { projectId: _project, workspaceStrategy: _strategy, ...brainInput } = botInput();

        // 1. Creation fails onboarding before thread creation -> recovers on edit once without duplicates.
        yield* Ref.set(world.failLaunch, "before-thread");
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const created = yield* bots.upsert({ ...brainInput, name: "Sevro", instructions: "" });
            assert.isUndefined(created.bot.latestThreadId);
            assert.lengthOf(yield* Ref.get(world.launches), 0);

            yield* Ref.set(world.failLaunch, "none");
            const recovered = yield* bots.upsert({
              ...brainInput,
              id: created.bot.id,
              name: "Sevro",
              instructions: "Lead product decisions.",
            });
            assert.isDefined(recovered.bot.latestThreadId);
            const launches = yield* Ref.get(world.launches);
            assert.lengthOf(launches, 1);
            assert.include(launches[0]!.initialMessage?.text ?? "", "do not ask what your role is");

            // Further edits or re-enabling never send a duplicate greeting.
            yield* bots.upsert({
              ...brainInput,
              id: created.bot.id,
              name: "Sevro",
              instructions: "Lead product and roadmap decisions.",
            });
            yield* bots.setEnabled({ id: created.bot.id, enabled: false });
            yield* bots.setEnabled({ id: created.bot.id, enabled: true });
            assert.lengthOf(yield* Ref.get(world.launches), 1);
            assert.lengthOf(
              (yield* Ref.get(world.commands)).filter((c) => c.type === "message.dispatch"),
              0,
            );
          }),
          { baseDir },
        );

        // 2. Failed onboarding recovers on setEnabled(true), and direct owner chat suppresses late onboarding.
        yield* Ref.set(world.failLaunch, "before-thread");
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot: byEnable } = yield* bots.upsert({ ...brainInput, name: "Scout" });
            const { bot: byMessage } = yield* bots.upsert({ ...brainInput, name: "Echo" });
            assert.isUndefined(byEnable.latestThreadId);
            assert.isUndefined(byMessage.latestThreadId);

            yield* Ref.set(world.failLaunch, "none");
            const enabled = yield* bots.setEnabled({ id: byEnable.id, enabled: true });
            assert.isDefined(enabled.bot.latestThreadId);
            const launchesAfterEnable = yield* Ref.get(world.launches);
            assert.lengthOf(launchesAfterEnable, 2);

            // Owner messages Echo directly before recovery -> later edits/enables do not re-greet.
            const direct = yield* bots.message({ botId: byMessage.id, text: "Start on Q4." });
            assert.isDefined(direct.threadId);
            yield* bots.upsert({ ...brainInput, id: byMessage.id, name: "Echo" });
            yield* bots.setEnabled({ id: byMessage.id, enabled: true });
            assert.lengthOf(yield* Ref.get(world.launches), 3);
            assert.strictEqual(
              (yield* Ref.get(world.launches))[2]!.initialMessage?.text,
              "Start on Q4.",
            );
          }),
          { baseDir },
        );

        // 3. Partial launch failure (thread created, message failed) recovers by dispatching once;
        //    repeat wake with the same wakeId is a no-op.
        yield* Ref.set(world.failLaunch, "after-thread");
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot: partial } = yield* bots.upsert({ ...brainInput, name: "Nova" });
            assert.isDefined(partial.latestThreadId);
            assert.lengthOf(
              (yield* Ref.get(world.commands)).filter((c) => c.type === "message.dispatch"),
              0,
            );

            yield* Ref.set(world.failLaunch, "none");
            yield* bots.setEnabled({ id: partial.id, enabled: true });
            const dispatches = (yield* Ref.get(world.commands)).filter(
              (c) => c.type === "message.dispatch",
            );
            assert.lengthOf(dispatches, 1);

            // Re-running enable or repeating the same wakeId never duplicates the greeting.
            yield* bots.setEnabled({ id: partial.id, enabled: true });
            yield* bots.wake({
              botId: partial.id,
              channel: "t3",
              conversationKey: "onboarding",
              wakeId: "onboarding",
              asker: BotThreads.T3_OWNER_ASKER,
              text: "duplicate?",
            });
            assert.lengthOf(
              (yield* Ref.get(world.commands)).filter((c) => c.type === "message.dispatch"),
              1,
            );
          }),
          { baseDir },
        );

        // 4. Restart (`start()`) recovers pending onboarding once without duplicating on next restart.
        const takeLaunchFor = (title: string) =>
          Effect.gen(function* () {
            for (;;) {
              const launch = yield* Queue.take(world.launchQueue);
              if (launch.title === title) return launch;
            }
          });
        yield* Queue.clear(world.launchQueue);
        yield* Ref.set(world.failLaunch, "before-thread");
        let restartBotId!: BotId;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert({ ...brainInput, name: "Astra", instructions: "" });
            restartBotId = bot.id;
            assert.isUndefined(bot.latestThreadId);
          }),
          { baseDir },
        );
        yield* Ref.set(world.failLaunch, "none");
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            yield* bots.start();
            const recoveredLaunch = yield* takeLaunchFor("Astra");
            assert.include(
              recoveredLaunch.initialMessage?.text ?? "",
              "has not written standing instructions yet",
            );
            const recovered = (yield* bots.list()).bots.find((entry) => entry.id === restartBotId)!;
            assert.strictEqual(recovered.latestThreadId, recoveredLaunch.threadId);
            const astraLaunches = (yield* Ref.get(world.launches)).filter(
              (entry) => entry.title === "Astra",
            );
            assert.lengthOf(astraLaunches, 1);
          }).pipe(Effect.scoped),
          { baseDir },
        );
        // On a second restart with another pending bot, only the new pending bot launches (Astra is skipped).
        yield* Ref.set(world.failLaunch, "before-thread");
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            yield* bots.upsert({ ...brainInput, name: "Vega" });
          }),
          { baseDir },
        );
        yield* Ref.set(world.failLaunch, "none");
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            yield* bots.start();
            yield* takeLaunchFor("Vega");
            const astraLaunches = (yield* Ref.get(world.launches)).filter(
              (entry) => entry.title === "Astra",
            );
            const vegaLaunches = (yield* Ref.get(world.launches)).filter(
              (entry) => entry.title === "Vega",
            );
            assert.lengthOf(astraLaunches, 1);
            assert.lengthOf(vegaLaunches, 1);
          }).pipe(Effect.scoped),
          { baseDir },
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "persists pending onboarding atomically across a pre-wake crash, avoids fake failures, and fails closed on read errors",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-bot-onboarding-crash-",
        });
        const { projectId: _project, workspaceStrategy: _strategy, ...brainInput } = botInput();
        const takeOnboardingLaunchFor = (title: string) =>
          Effect.gen(function* () {
            for (;;) {
              const launch = yield* Queue.take(world.launchQueue);
              if (
                launch.title === title &&
                (launch.initialMessage?.messageId?.endsWith(":onboarding") ?? false)
              ) {
                return launch;
              }
            }
          });
        const launchesFor = (title: string) =>
          Ref.get(world.launches).pipe(
            Effect.map((all) =>
              all.filter(
                (entry) =>
                  entry.title === title &&
                  !(entry.initialMessage?.messageId?.includes(":behaviour:") ?? false),
              ),
            ),
          );
        const dispatchesFor = (threadId: ThreadId) =>
          Ref.get(world.commands).pipe(
            Effect.map((all) =>
              all.filter(
                (command) => command.type === "message.dispatch" && command.threadId === threadId,
              ),
            ),
          );

        // 1. Successful creation records no fake failed audit entry.
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert({ ...brainInput, name: "CleanStart" });
            const launches = yield* launchesFor("CleanStart");
            assert.lengthOf(launches, 1);
            assert.strictEqual(
              launches[0]!.initialMessage?.messageId,
              MessageId.make(`bot-wake:${bot.id}:onboarding`),
            );
            const audit = yield* auditRows(bot.id);
            assert.isFalse(audit.some((row) => row.outcome === "failed"));
            assert.isTrue(
              audit.some(
                (row) =>
                  row.kind === "admin" && row.subject === "onboarding" && row.outcome === "ok",
              ),
            );
          }),
          { baseDir },
        );

        // 2. Process exit after creation commit but before first wake recovers exactly once on restart.
        yield* Queue.clear(world.launchQueue);
        let crashedBotId!: BotId;
        yield* Ref.set(world.interruptOnBotSaved, true);
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const exit = yield* bots
              .upsert({ ...brainInput, name: "CrashRecover", instructions: "" })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
            const persisted = (yield* bots.list()).bots.find(
              (entry) => entry.name === "CrashRecover",
            )!;
            assert.isDefined(persisted);
            crashedBotId = persisted.id;
            assert.isUndefined(persisted.latestThreadId);
            assert.lengthOf(yield* launchesFor("CrashRecover"), 0);
            const auditBeforeRestart = yield* auditRows(crashedBotId);
            assert.isFalse(auditBeforeRestart.some((row) => row.outcome === "failed"));
            assert.isTrue(
              auditBeforeRestart.some(
                (row) =>
                  row.kind === "admin" && row.subject === "onboarding" && row.outcome === "pending",
              ),
            );
          }),
          { baseDir },
        );
        yield* Ref.set(world.interruptOnBotSaved, false);
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            yield* bots.start();
            const recoveredLaunch = yield* takeOnboardingLaunchFor("CrashRecover");
            assert.strictEqual(
              recoveredLaunch.initialMessage?.messageId,
              MessageId.make(`bot-wake:${crashedBotId}:onboarding`),
            );
            const auditAfterRestart = yield* auditRows(crashedBotId);
            assert.isFalse(auditAfterRestart.some((row) => row.outcome === "failed"));
            assert.isTrue(
              auditAfterRestart.some(
                (row) =>
                  row.kind === "admin" && row.subject === "onboarding" && row.outcome === "ok",
              ),
            );
            // Follow-up edit and enable never duplicate the greeting.
            yield* bots.upsert({ ...brainInput, id: crashedBotId, name: "CrashRecover" });
            yield* bots.setEnabled({ id: crashedBotId, enabled: true });
            assert.lengthOf(yield* launchesFor("CrashRecover"), 1);
          }).pipe(Effect.scoped),
          { baseDir },
        );

        // 3. Crash before first wake followed by a direct owner message suppresses any late greeting.
        let messagedBotId!: BotId;
        yield* Ref.set(world.interruptOnBotSaved, true);
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const exit = yield* bots
              .upsert({ ...brainInput, name: "CrashMessaged" })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
            messagedBotId = (yield* bots.list()).bots.find(
              (entry) => entry.name === "CrashMessaged",
            )!.id;
          }),
          { baseDir },
        );
        yield* Ref.set(world.interruptOnBotSaved, false);
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            yield* bots.message({ botId: messagedBotId, text: "Owner spoke first." });
          }),
          { baseDir },
        );

        // 4. Disabled / imported-style bots (created disabled with brain files) never onboard on enable or restart.
        let disabledBotId!: BotId;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert({
              ...brainInput,
              name: "ImportedDisabled",
              enabled: false,
            });
            disabledBotId = bot.id;
            yield* bots.brainFileWrite({
              botId: bot.id,
              path: "AGENTS.md" as never,
              content: "# ImportedDisabled\n\nRestored from bundle.\n",
            });
            assert.isFalse((yield* auditRows(bot.id)).some((row) => row.subject === "onboarding"));
            yield* bots.setEnabled({ id: bot.id, enabled: true });
            yield* bots.upsert({
              ...brainInput,
              id: bot.id,
              name: "ImportedDisabled",
              enabled: true,
            });
            assert.lengthOf(yield* launchesFor("ImportedDisabled"), 0);
          }),
          { baseDir },
        );

        // Run a restart pass with a sentinel pending bot so we wait deterministically for recovery to finish.
        yield* Queue.clear(world.launchQueue);
        yield* Ref.set(world.interruptOnBotSaved, true);
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const exit = yield* bots
              .upsert({ ...brainInput, name: "SentinelBot" })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
          }),
          { baseDir },
        );
        yield* Ref.set(world.interruptOnBotSaved, false);
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            yield* bots.start();
            yield* takeOnboardingLaunchFor("SentinelBot");
            assert.lengthOf(yield* launchesFor("CrashRecover"), 1);
            assert.lengthOf(yield* launchesFor("ImportedDisabled"), 0);
            const messagedLaunches = yield* launchesFor("CrashMessaged");
            assert.lengthOf(messagedLaunches, 1);
            assert.strictEqual(messagedLaunches[0]!.initialMessage?.text, "Owner spoke first.");
            const messagedAudit = yield* auditRows(messagedBotId);
            assert.isFalse(messagedAudit.some((row) => row.outcome === "failed"));
            assert.isTrue(
              messagedAudit.some(
                (row) =>
                  row.kind === "admin" &&
                  row.subject === "onboarding" &&
                  row.outcome === "suppressed",
              ),
            );
            assert.isFalse(
              (yield* auditRows(disabledBotId)).some((row) => row.subject === "onboarding"),
            );
          }).pipe(Effect.scoped),
          { baseDir },
        );

        // 5. Failed state reads never masquerade as proof no conversation exists.
        yield* Ref.set(world.failLaunch, "after-thread");
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot: withOwnerMessage } = yield* bots.upsert({
              ...brainInput,
              name: "ReadFailOwner",
            });
            const { bot: emptyThread } = yield* bots.upsert({
              ...brainInput,
              name: "ReadFailEmpty",
            });
            const ownerThreadId = withOwnerMessage.latestThreadId!;
            const emptyThreadId = emptyThread.latestThreadId!;
            // Owner wrote directly into the onboarding thread before recovery ran.
            yield* Ref.update(world.messages, (all) => [
              ...all,
              {
                id: "owner-direct-1",
                threadId: ownerThreadId,
                runId: "run-owner",
                role: "user",
                streaming: false,
                text: "Here is my first request.",
                createdAt: DateTime.makeUnsafe("2026-12-09T00:00:01.000Z"),
              },
            ]);

            yield* Ref.set(world.failLaunch, "none");
            yield* Ref.set(world.failProjectionRead, "messages-by-id");
            yield* bots.setEnabled({ id: withOwnerMessage.id, enabled: true });
            yield* bots.upsert({ ...brainInput, id: withOwnerMessage.id, name: "ReadFailOwner" });
            assert.lengthOf(yield* dispatchesFor(ownerThreadId), 0);

            yield* Ref.set(world.failProjectionRead, "thread-records");
            yield* bots.setEnabled({ id: withOwnerMessage.id, enabled: true });
            yield* bots.setEnabled({ id: emptyThread.id, enabled: true });
            assert.lengthOf(yield* dispatchesFor(ownerThreadId), 0);
            assert.lengthOf(yield* dispatchesFor(emptyThreadId), 0);

            // Once reads succeed, the thread with an owner message suppresses onboarding,
            // while the genuinely empty thread recovers once.
            yield* Ref.set(world.failProjectionRead, "none");
            yield* bots.setEnabled({ id: withOwnerMessage.id, enabled: true });
            assert.lengthOf(yield* dispatchesFor(ownerThreadId), 0);
            assert.isTrue(
              (yield* auditRows(withOwnerMessage.id)).some(
                (row) =>
                  row.kind === "admin" &&
                  row.subject === "onboarding" &&
                  row.outcome === "suppressed",
              ),
            );

            yield* bots.setEnabled({ id: emptyThread.id, enabled: true });
            const recoveredDispatches = yield* dispatchesFor(emptyThreadId);
            assert.lengthOf(recoveredDispatches, 1);
            assert.strictEqual(
              recoveredDispatches[0]!.type === "message.dispatch"
                ? recoveredDispatches[0]!.messageId
                : undefined,
              MessageId.make(`bot-wake:${emptyThread.id}:onboarding`),
            );
            yield* bots.setEnabled({ id: emptyThread.id, enabled: true });
            assert.lengthOf(yield* dispatchesFor(emptyThreadId), 1);
          }),
          { baseDir },
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lets the owner audit and edit a brain bot's files, and nothing outside them", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
        prefix: "t3-bot-brain-files-",
      });
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { projectId: _project, workspaceStrategy: _strategy, ...brainInput } = botInput();
          const { bot } = yield* bots.upsert(brainInput);
          assert.strictEqual(bot.browserProfileId, BotWorkspace.botBrowserProfileId(bot.id));

          const listed = yield* bots.brainFiles({ botId: bot.id });
          assert.strictEqual(listed.brainPath, bot.brainPath);
          assert.strictEqual(listed.coreMemoryMaxBytes, BotWorkspace.CORE_MEMORY_MAX_BYTES);
          assert.deepInclude(listed.files[0], { path: "AGENTS.md", alwaysInContext: true });
          assert.deepInclude(listed.files[1], { path: "MEMORY.md", alwaysInContext: true });

          const written = yield* bots.brainFileWrite({
            botId: bot.id,
            path: "notes/plan.md" as never,
            content: "# Plan",
          });
          assert.strictEqual(written.path, "notes/plan.md");
          const read = yield* bots.brainFileRead({ botId: bot.id, path: "notes/plan.md" as never });
          assert.deepInclude(read, { botId: bot.id, tier: "notes", content: "# Plan" });
          assert.isTrue(
            (yield* auditRows(bot.id)).some(
              (row) => row.subject === "brain-file:notes/plan.md" && row.outcome === "written",
            ),
          );

          const escape = yield* bots
            .brainFileWrite({ botId: bot.id, path: "../escape.md" as never, content: "x" })
            .pipe(Effect.flip);
          assert.strictEqual(escape.reason, "invalid");
          const missing = yield* bots
            .brainFileRead({ botId: bot.id, path: "notes/missing.md" as never })
            .pipe(Effect.flip);
          assert.strictEqual(missing.reason, "not-found");

          const { bot: plain } = yield* bots.upsert(botInput({ name: "Plain" }));
          const none = yield* bots.brainFiles({ botId: plain.id });
          assert.deepStrictEqual([none.brainPath, none.files], [null, []]);
          const refused = yield* bots
            .brainFileRead({ botId: plain.id, path: "MEMORY.md" as never })
            .pipe(Effect.flip);
          assert.strictEqual(
            refused.message,
            "This bot does not have a dedicated brain folder yet.",
          );
        }),
        { baseDir },
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a built-in check-in that answers NO_ACTION out of the channel", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          const { threadId } = yield* bots.wake({
            botId: bot.id,
            channel: "team-relay",
            conversationKey: "root-1",
            asker: relayAsker,
            text: "check in",
            wakeId: "behaviour:check-in:x",
            origin: "behaviour",
          });
          yield* Ref.set(world.told, []);
          const answer = (runId: string, userMessageId: string, text: string) =>
            Effect.gen(function* () {
              yield* Ref.set(world.runMessage, userMessageId);
              const payload = {
                id: `m-${runId}`,
                threadId,
                runId,
                role: "assistant",
                streaming: false,
                text,
                createdAt: DateTime.makeUnsafe("2026-12-09T00:00:01.000Z"),
              };
              yield* Ref.update(world.messages, (all) => [...all, payload]);
              yield* bots.handle({ type: "message.updated", threadId, payload } as never);
            });
          yield* answer("run-1", `bot-wake:${bot.id}:behaviour:check-in:x`, "NO_ACTION: all quiet");
          assert.deepStrictEqual(yield* Ref.get(world.told), []);
          assert.isTrue(
            (yield* auditRows(bot.id)).some(
              (row) => row.kind === "reply" && row.outcome === "suppressed",
            ),
          );
          // A person's own turn is always answered, whatever it says.
          yield* answer("run-2", `bot-wake:${bot.id}:event-2`, "NO_ACTION");
          assert.deepStrictEqual(yield* Ref.get(world.told), [
            "reply:root-1:event-2:NO_ACTION:for T3 Code user",
          ]);
        }),
      );
    }),
  );

  it.effect("refuses a bot without a project where brain folders are unavailable", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const { projectId: _project, workspaceStrategy: _strategy, ...brainInput } = botInput();
      const error = yield* run(
        world,
        Effect.gen(function* () {
          return yield* (yield* BotService.BotService).upsert(brainInput);
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(error._tag === "BotError" ? error.reason : error._tag, "invalid");
    }),
  );

  it.effect("starts one thread per conversation and sends later wakes into it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          const first = yield* bots.wake({
            botId: bot.id,
            channel: "team-relay",
            conversationKey: "root-1",
            asker: relayAsker,
            text: "secret question",
            wakeId: "event-1",
          });
          const second = yield* bots.wake({
            botId: bot.id,
            channel: "team-relay",
            conversationKey: "root-1",
            asker: relayAsker,
            text: "follow up",
            wakeId: "event-2",
          });
          assert.strictEqual(first.threadId, second.threadId);
          const launches = yield* Ref.get(world.launches);
          assert.lengthOf(launches, 1);
          assert.strictEqual(launches[0]!.runtimeMode, "full-access");
          assert.strictEqual(launches[0]!.threadId, first.threadId);
          const commands = yield* Ref.get(world.commands);
          assert.deepStrictEqual(
            commands.map((command) => command.type),
            ["message.dispatch"],
          );
          const policy = yield* (yield* BotThreads.BotThreads).forThread(first.threadId);
          assert.strictEqual(policy?.botId, bot.id);
          assert.strictEqual(policy?.name, bot.name);
          assert.strictEqual(policy?.kind, bot.kind);
          assert.strictEqual(policy?.runtimeMode, "full-access");
          const audit = yield* auditRows(bot.id);
          assert.deepStrictEqual(
            audit.filter((row) => row.kind === "wake").map((row) => row.asker),
            ["team-relay:person-1", "team-relay:person-1"],
          );
          assert.isFalse(JSON.stringify(audit).includes("secret question"));
        }),
      );
    }),
  );

  it.effect("never lets a secret pasted in a channel message reach the bot or its thread", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const pasted = [
        "ghp_0123456789abcdefghijABCDEFGHIJ0123456789",
        "AKIAIOSFODNN7EXAMPLE",
        "xoxb-1234567890-abcdefghijkl",
        "sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345",
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwYXQifQ.c2lnbmF0dXJlLXZhbHVlLWhlcmU",
        "hunter2hunter2",
      ];
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          yield* bots.wake({
            botId: bot.id,
            channel: "team-relay",
            conversationKey: "dm-pasted",
            asker: relayAsker,
            text: `use ${pasted[0]} and ${pasted[1]}, ${pasted[2]}, ${pasted[3]}, ${pasted[4]}\npassword: ${pasted[5]}`,
            wakeId: "event-pasted",
          });
          const launched = (yield* Ref.get(world.launches))[0]?.initialMessage?.text ?? "";
          for (const secret of pasted) assert.notInclude(launched, secret);
          assert.include(launched, "password: [secret removed]");
          assert.include(launched, "rotate it now");
          assert.include(launched, "t3_bot_request_secret");
          const audit = yield* auditRows(bot.id);
          assert.include(
            audit.map((row) => row.outcome),
            "secret-removed:6",
          );
          for (const secret of pasted) assert.notInclude(JSON.stringify(audit), secret);

          // The owner's own chat in T3 Code isn't kept for eDiscovery, and isn't touched.
          const owned = yield* bots.message({ botId: bot.id, text: `try ${pasted[0]}` });
          const commands = yield* Ref.get(world.commands);
          const ownerTurn = (yield* Ref.get(world.launches)).find(
            (launch) => launch.threadId === owned.threadId,
          );
          const ownerText = [
            ownerTurn?.initialMessage?.text,
            ...commands.flatMap((command) =>
              command.type === "message.dispatch" && command.threadId === owned.threadId
                ? [command.text]
                : [],
            ),
          ].join("\n");
          assert.include(ownerText, pasted[0]!);
        }),
      );
    }),
  );

  it.effect("introduces the bot to a new person by default", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          yield* bots.wake({
            botId: bot.id,
            channel: "team-relay",
            conversationKey: "root-intro",
            asker: relayAsker,
            text: "hello",
            wakeId: "event-intro",
          });
          const launched = (yield* Ref.get(world.launches))[0]?.initialMessage?.text ?? "";
          assert.include(launched, "first time");
          assert.isTrue(launched.endsWith("hello"));
        }),
      );
    }),
  );

  it.effect("runs proactive checks in their own thread and reaches the owner's main chat", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const sql = yield* SqlClient.SqlClient;
          const { bot } = yield* bots.upsert(botInput());
          const latest = bots
            .list()
            .pipe(
              Effect.map(
                ({ bots: listed }) => listed.find((entry) => entry.id === bot.id)?.latestThreadId,
              ),
            );

          // No instruction written yet: the built-in default runs, outside the owner's chat.
          const proactive = yield* bots.runProactiveNow({ botId: bot.id });
          assert.include(
            (yield* Ref.get(world.launches))[0]?.initialMessage?.text ?? "",
            "t3_bot_message_owner",
          );
          assert.isUndefined(yield* latest);

          // A bot with no owner chat yet gets one.
          const owner = yield* bots.wakeOwnerThread({
            asker: BotThreads.T3_OWNER_ASKER,
            botId: bot.id,
            text: "Ready for review.",
            wakeId: "owner-msg:1",
          });
          assert.strictEqual(owner.conversationKey, "main");
          assert.notStrictEqual(owner.threadId, proactive.threadId);
          assert.strictEqual(yield* latest, owner.threadId);

          yield* sql`
            UPDATE bot_behaviour SET behaviours_json =
              '{"proactive":{"enabled":true,"intervalMinutes":15,"instruction":"Check {{bot}}'' tickets."}}'
            WHERE bot_id = ${bot.id}
          `;
          const again = yield* bots.runProactiveNow({ botId: bot.id });
          assert.strictEqual(again.threadId, proactive.threadId);
          const sent = (yield* Ref.get(world.commands)).at(-1);
          assert.isTrue(
            sent?.type === "message.dispatch" && sent.text.startsWith("Check Helper' tickets."),
          );
          const [row] = yield* sql<{ readonly last_proactive_at: string | null }>`
            SELECT last_proactive_at FROM bot_behaviour WHERE bot_id = ${bot.id}
          `;
          assert.isNotNull(row?.last_proactive_at ?? null);
          assert.strictEqual(yield* latest, owner.threadId);

          const second = yield* bots.wakeOwnerThread({
            asker: BotThreads.T3_OWNER_ASKER,
            botId: bot.id,
            text: "One more thing.",
            wakeId: "owner-msg:2",
          });
          assert.strictEqual(second.threadId, owner.threadId);

          yield* bots.setEnabled({ id: bot.id, enabled: false });
          const refused = yield* bots.runProactiveNow({ botId: bot.id }).pipe(Effect.flip);
          assert.strictEqual(refused.reason, "bot-disabled");
        }),
      );
    }),
  );

  it.effect("an owner message launches an unfenced personal bot", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(
            botInput({ modelSelection: { instanceId: codex, model: "gpt-5" } }),
          );
          yield* bots.message({ botId: bot.id, text: "hello" });
          assert.lengthOf(yield* Ref.get(world.launches), 1);
        }),
      );
    }),
  );

  it.effect("only verified owner DMs can wake an unfenced personal bot over relay", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(
            botInput({ modelSelection: { instanceId: codex, model: "gpt-5" } }),
          );
          const dm = {
            botId: bot.id,
            channel: relayAsker.channel,
            conversationKey: "dm",
            text: "hello",
          };
          const denied = yield* bots.wake({ ...dm, asker: relayAsker }).pipe(Effect.flip);
          assert.strictEqual(denied.reason, "provider-cannot-enforce-tool-policy");
          assert.include(denied.message, "owner");
          assert.lengthOf(yield* Ref.get(world.launches), 0);
          const { threadId } = yield* bots.wake({
            ...dm,
            wakeId: "verified",
            asker: { ...relayAsker, verifiedOwnerDm: true },
          });
          assert.lengthOf(yield* Ref.get(world.launches), 1);
          const threads = yield* BotThreads.BotThreads;
          const asker = yield* threads.askerForMessage(
            threadId,
            MessageId.make(`bot-wake:${bot.id}:verified`),
          );
          assert.isTrue(asker.verifiedOwnerDm);
        }),
      );
    }),
  );

  it.effect("serves only the people a listed team bot names, and records who asked", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const access = {
            mode: "listed" as const,
            people: [
              { personId: "bryant", displayName: "Bryant", level: "operator" as const },
              { personId: "person-1", displayName: "Pat", level: "user" as const },
            ],
            maxWriteWindow: "1h" as const,
          };
          const { bot } = yield* bots.upsert(botInput({ kind: "team", access }));
          assert.deepStrictEqual(bot.access, access);
          const kept = yield* bots.upsert(botInput({ id: bot.id, kind: "team" }));
          assert.deepStrictEqual(kept.bot.access, access);
          const wake = (id: string, wakeId: string) =>
            bots.wake({
              botId: bot.id,
              channel: "team-relay",
              conversationKey: `dm-${id}`,
              asker: { channel: "team-relay", id, displayName: id, operator: true },
              text: "merge upstream",
              wakeId,
            });

          const refused = yield* wake("stranger", "event-stranger").pipe(Effect.flip);
          assert.strictEqual(refused.reason, "not-allowed");
          assert.lengthOf(yield* Ref.get(world.launches), 0);

          const threads = yield* BotThreads.BotThreads;
          const asker = (threadId: ThreadId, wakeId: string) =>
            threads.askerForMessage(threadId, MessageId.make(`bot-wake:${bot.id}:${wakeId}`));
          const user = yield* wake("person-1", "event-pat");
          assert.isUndefined((yield* asker(user.threadId, "event-pat")).operator);
          const operator = yield* wake("bryant", "event-bryant");
          assert.isTrue((yield* asker(operator.threadId, "event-bryant")).operator);

          const audit = (yield* auditRows(bot.id)).filter((row) => row.kind === "wake");
          assert.deepStrictEqual(
            audit.map((row) => [row.asker, row.outcome]),
            [
              ["team-relay:stranger", "refused-not-listed"],
              ["team-relay:person-1", "ok"],
              ["team-relay:bryant", "ok-operator"],
            ],
          );
        }),
      );
    }),
  );

  describe("write windows on a team bot", () => {
    const bryant = { channel: "team-relay", id: "bryant", displayName: "Bryant" };
    const pat = { channel: "team-relay", id: "person-1", displayName: "Pat" };
    const people = [
      { personId: "bryant", displayName: "Bryant", level: "operator" as const },
      { personId: "person-1", displayName: "Pat", level: "user" as const },
    ];
    const listedBot = botInput({
      kind: "team",
      runtimeMode: "full-access",
      access: { mode: "listed", people },
    });

    /** Wakes the bot for `asker` and puts a pending write in front of them. */
    const pendingWrite = (
      world: World,
      botId: BotId,
      asker: typeof bryant,
      wakeId: string,
      requestId: string,
    ) =>
      Effect.gen(function* () {
        const bots = yield* BotService.BotService;
        const { threadId } = yield* bots.wake({
          botId,
          channel: "team-relay",
          conversationKey: `dm-${asker.id}`,
          asker,
          text: "merge upstream",
          wakeId,
        });
        yield* Ref.set(world.runMessage, `bot-wake:${botId}:${wakeId}`);
        const request = pendingRequest(requestId);
        yield* Ref.update(world.requests, (all) => new Map(all).set(request.id, request));
        const card = {
          id: `card-${requestId}`,
          type: "approval_request",
          nodeId: "node-1",
          requestId: request.id,
          requestKind: "command",
          prompt: "git merge upstream/main",
        };
        yield* Ref.set(world.approvalItems, [card]);
        yield* bots.handle({
          type: "runtime-request.updated",
          threadId,
          payload: request,
        } as never);
        yield* bots.handle({ type: "turn-item.updated", threadId, payload: card } as never);
        return { threadId, requestId: request.id };
      });

    const covers = (
      botId: BotId,
      asker: typeof bryant,
      toolUseId: string,
      threadId = ThreadId.make("thread:bot:no-window-expected"),
    ) =>
      BotWriteWindows.BotWriteWindows.pipe(
        Effect.flatMap((windows) =>
          windows.coversCall({
            botId,
            threadId,
            askerKey: BotWriteWindows.writeWindowAskerKey(asker),
            toolName: "Bash",
            toolUseId,
          }),
        ),
      );

    it.effect("asks an operator with window choices, and a listed user without", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert(listedBot);
            yield* Ref.set(world.told, []);
            yield* pendingWrite(world, bot.id, bryant, "event-1", "request-1");
            yield* pendingWrite(world, bot.id, pat, "event-2", "request-2");
            assert.deepStrictEqual(
              (yield* Ref.get(world.told)).filter((line) => line.startsWith("ask:")),
              ["ask:git merge upstream/main windows:once,15m,1h,4h", "ask:git merge upstream/main"],
            );
          }),
        );
      }),
    );

    it.effect("after 1 hour is chosen, writes run unasked and audited until it runs out", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert(listedBot);
            const asked = yield* pendingWrite(world, bot.id, bryant, "event-1", "request-1");
            assert.isFalse(yield* covers(bot.id, bryant, "tool-0"));

            // A listed user can't open one, and nobody answers for someone else.
            const patsAsk = yield* pendingWrite(world, bot.id, pat, "event-2", "request-2");
            const fromPat = yield* bots
              .answerApproval({ ...patsAsk, asker: pat, decision: "accept", writeWindow: "1h" })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(fromPat));
            yield* Ref.set(world.runMessage, `bot-wake:${bot.id}:event-1`);

            yield* bots.answerApproval({
              ...asked,
              asker: bryant,
              decision: "accept",
              writeWindow: "1h",
            });
            const responds = (yield* Ref.get(world.commands)).filter(
              (command) => command.type === "runtime-request.respond",
            );
            assert.deepStrictEqual(
              responds.map((command) =>
                command.type === "runtime-request.respond" ? command.decision : null,
              ),
              ["accept"],
            );
            const { grants } = yield* bots.writeGrants({ botId: bot.id });
            assert.lengthOf(grants, 1);
            const grant = grants[0]!;
            assert.include(grant, { personId: "bryant", displayName: "Bryant", choice: "1h" });
            assert.include(yield* Ref.get(world.told), "window:opened:Bryant:1h");

            assert.isTrue(yield* covers(bot.id, bryant, "tool-1", asked.threadId));
            assert.isTrue(yield* covers(bot.id, bryant, "tool-2", asked.threadId));
            assert.isFalse(yield* covers(bot.id, pat, "tool-3"));
            const granted = (yield* auditRows(bot.id)).filter(
              (row) => row.outcome === "granted-by-window",
            );
            assert.deepStrictEqual(
              granted.map((row) => [row.asker, row.subject]),
              [
                ["team-relay:bryant", `tool:Bash window:${grant.id}`],
                ["team-relay:bryant", `tool:Bash window:${grant.id}`],
              ],
            );

            const opened = () =>
              Ref.get(world.told).pipe(
                Effect.map((all) => all.filter((line) => line === "window:opened:Bryant:1h")),
              );
            assert.lengthOf(yield* opened(), 1);
            // The window covers Bryant's other conversations with the bot, which hear of it once.
            const elsewhere = ThreadId.make("thread:bot:other-conversation");
            assert.isTrue(yield* covers(bot.id, bryant, "tool-5", elsewhere));
            assert.isTrue(yield* covers(bot.id, bryant, "tool-6", elsewhere));
            yield* TestClock.adjust("1 millis");
            assert.lengthOf(yield* opened(), 2);

            yield* TestClock.adjust("61 minutes");
            assert.isFalse(yield* covers(bot.id, bryant, "tool-4"));
            assert.lengthOf((yield* bots.writeGrants({ botId: bot.id })).grants, 0);

            // A window choice clicked on a question already answered opens nothing.
            yield* Ref.update(world.requests, (all) =>
              new Map(all).set(asked.requestId, {
                ...all.get(asked.requestId)!,
                status: "resolved",
              }),
            );
            const late = yield* bots
              .answerApproval({ ...asked, asker: bryant, decision: "accept", writeWindow: "4h" })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(late));
            assert.lengthOf((yield* bots.writeGrants({ botId: bot.id })).grants, 0);
          }),
        );
        // Its own clock, so the hour passing here doesn't age other tests' requests.
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("End now, losing operator status and the kill switch end a window for good", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert(listedBot);
            let wakes = 0;
            const openWindow = Effect.gen(function* () {
              wakes += 1;
              const asked = yield* pendingWrite(
                world,
                bot.id,
                bryant,
                `event-${wakes}`,
                `request-${wakes}`,
              );
              yield* bots.answerApproval({
                ...asked,
                asker: bryant,
                decision: "accept",
                writeWindow: "4h",
              });
              assert.isTrue(yield* covers(bot.id, bryant, `tool-${wakes}`, asked.threadId));
              return (yield* bots.writeGrants({ botId: bot.id })).grants[0]!;
            });

            // End now: another person can't end it; its holder or the owner can.
            const first = yield* openWindow;
            const byPat = yield* bots
              .endWriteGrant({ botId: bot.id, grantId: first.id, asker: pat })
              .pipe(Effect.exit);
            assert.isTrue(Exit.isFailure(byPat));
            yield* bots.endWriteGrant({ botId: bot.id, grantId: first.id, asker: bryant });
            assert.isFalse(yield* covers(bot.id, bryant, "after-end"));
            const second = yield* openWindow;
            yield* bots.endWriteGrant({ botId: bot.id, grantId: second.id });
            assert.isFalse(yield* covers(bot.id, bryant, "after-revoke"));

            // Demoted and promoted again inside the hour: still asked.
            yield* openWindow;
            const demoted = people.map((person) => ({ ...person, level: "user" as const }));
            yield* bots.upsert({
              ...listedBot,
              id: bot.id,
              access: { mode: "listed", people: demoted },
            });
            yield* bots.upsert({ ...listedBot, id: bot.id });
            assert.isFalse(yield* covers(bot.id, bryant, "after-demote"));

            // Removed from the list.
            yield* openWindow;
            yield* bots.upsert({
              ...listedBot,
              id: bot.id,
              access: { mode: "listed", people: people.slice(1) },
            });
            yield* bots.upsert({ ...listedBot, id: bot.id });
            assert.isFalse(yield* covers(bot.id, bryant, "after-removal"));

            // The kill switch, then back on inside the hour.
            yield* openWindow;
            yield* bots.setEnabled({ id: bot.id, enabled: false });
            yield* bots.setEnabled({ id: bot.id, enabled: true });
            assert.isFalse(yield* covers(bot.id, bryant, "after-kill"));

            const ended = (yield* Ref.get(world.told)).filter((line) =>
              line.startsWith("window:ended"),
            );
            assert.deepStrictEqual(ended, [
              "window:ended:Bryant:4h:ended-by-holder",
              "window:ended:Bryant:4h:revoked-by-owner",
              "window:ended:Bryant:4h:no-longer-operator",
              "window:ended:Bryant:4h:no-longer-operator",
              "window:ended:Bryant:4h:bot-disabled",
            ]);
          }),
        );
      }),
    );
  });

  it.effect.each(["create", "change model", "convert"] as const)(
    "refuses to save an unfenced team bot (%s)",
    (action) =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const modelSelection = { instanceId: codex, model: "gpt-5" };
            const existing =
              action === "create"
                ? undefined
                : (yield* bots.upsert(
                    botInput(action === "convert" ? { modelSelection } : { kind: "team" }),
                  )).bot;
            const before = yield* bots.list();
            const error = yield* bots
              .upsert(
                botInput({
                  ...(existing === undefined ? {} : { id: existing.id }),
                  kind: "team",
                  modelSelection,
                }),
              )
              .pipe(Effect.flip);
            assert.strictEqual(error.reason, "provider-cannot-enforce-tool-policy");
            assert.deepStrictEqual(yield* bots.list(), before);
          }),
        );
      }),
  );

  it.effect("disabling stops running turns and refuses new wakes", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          const { threadId } = yield* bots.message({ botId: bot.id, text: "hello" });
          yield* Ref.update(world.activeRuns, (all) => new Set(all).add(threadId));
          yield* bots.setEnabled({ id: bot.id, enabled: false });
          const stops = (yield* Ref.get(world.commands)).filter(
            (command) => command.type === "thread.stop",
          );
          assert.deepStrictEqual(
            stops.map((command) => (command.type === "thread.stop" ? command.threadId : null)),
            [threadId],
          );
          const exit = yield* bots.message({ botId: bot.id, text: "again" }).pipe(Effect.exit);
          assert.include(JSON.stringify(exit), "bot-disabled");
          const policy = yield* (yield* BotThreads.BotThreads).forThread(threadId);
          assert.isFalse(policy?.enabled);
        }),
      );
    }),
  );

  it.effect("only the turn's asker can answer its approval", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const threads = yield* BotThreads.BotThreads;
          const { bot } = yield* bots.upsert(botInput());
          const { threadId } = yield* bots.wake({
            botId: bot.id,
            channel: "team-relay",
            conversationKey: "root-1",
            asker: relayAsker,
            text: "do it",
            wakeId: "event-1",
          });
          yield* Ref.set(world.runMessage, `bot-wake:${bot.id}:event-1`);
          const requestId = RuntimeRequestId.make("request-1");

          const stranger = yield* bots
            .answerApproval({
              threadId,
              requestId,
              asker: { ...relayAsker, id: "person-2" },
              decision: "accept",
            })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(stranger));
          const fromT3 = yield* threads
            .grantT3Answer(threadId, requestId, CommandId.make("t3-answer"))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(fromT3));
          const ungranted = yield* threads
            .authorizeAnswer(threadId, requestId, CommandId.make("t3-answer"))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(ungranted));

          yield* bots.answerApproval({
            threadId,
            requestId,
            asker: relayAsker,
            decision: "accept",
          });
          const responds = (yield* Ref.get(world.commands)).filter(
            (command) => command.type === "runtime-request.respond",
          );
          assert.lengthOf(responds, 1);
          // The grant is the asker's command's, and is taken once.
          const answerCommand = CommandId.make(`bot-answer:${threadId}:${requestId}`);
          const otherCommand = yield* threads
            .authorizeAnswer(threadId, requestId, CommandId.make("mcp-answer"))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(otherCommand));
          yield* threads.authorizeAnswer(threadId, requestId, answerCommand);
          const again = yield* threads
            .authorizeAnswer(threadId, requestId, answerCommand)
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(again));
        }),
      );
    }),
  );

  it.effect("a turn that continues someone's work is theirs to approve", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const threads = yield* BotThreads.BotThreads;
          const { bot } = yield* bots.upsert(botInput());
          const bob = { ...relayAsker, id: "person-2", displayName: "Bob" };
          const ask = (asker: typeof relayAsker, wakeId: string) =>
            bots.wake({
              botId: bot.id,
              channel: "team-relay",
              conversationKey: "root-1",
              asker,
              text: "do it",
              wakeId,
            });
          // Alice starts work, Bob asks something, then Alice's work continues on its own.
          const { threadId } = yield* ask(relayAsker, "event-1");
          yield* ask(bob, "event-2");
          const followUp = MessageId.make("background-wake");
          yield* threads.recordContinuation({
            threadId,
            messageId: followUp,
            continuesMessageId: MessageId.make(`bot-wake:${bot.id}:event-1`),
          });
          yield* Ref.set(world.runMessage, followUp);
          const requestId = RuntimeRequestId.make("request-1");

          const fromBob = yield* bots
            .answerApproval({ threadId, requestId, asker: bob, decision: "accept" })
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(fromBob));
          const fromT3 = yield* threads
            .grantT3Answer(threadId, requestId, CommandId.make("t3-answer"))
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(fromT3));
          yield* bots.answerApproval({
            threadId,
            requestId,
            asker: relayAsker,
            decision: "accept",
          });
        }),
      );
    }),
  );

  it.effect("a continuation continues the run it names, else the work still running", () =>
    Effect.sync(() => {
      const run = (id: string, ordinal: number, extra: Record<string, unknown> = {}) =>
        ({ id: RunId.make(id), ordinal, ...extra }) as never;
      const runs = [run("alice", 1), run("bob", 2), run("wake", 3)];
      assert.strictEqual(
        BotThreads.continuedRunId({
          run: run("wake", 3),
          runs,
          inheritedBackgroundRunIds: [RunId.make("alice")],
        }),
        "alice",
      );
      assert.strictEqual(
        BotThreads.continuedRunId({
          run: run("wake", 3, { restartContinuationOfRunId: RunId.make("bob") }),
          runs,
          inheritedBackgroundRunIds: [RunId.make("alice")],
        }),
        "bob",
      );
      assert.strictEqual(
        BotThreads.continuedRunId({
          run: run("wake", 3),
          message: { delegatedCompletion: { parentRunId: RunId.make("alice") } } as never,
          runs,
          inheritedBackgroundRunIds: [],
        }),
        "alice",
      );
      assert.strictEqual(
        BotThreads.continuedRunId({
          run: run("wake", 3),
          message: { notification: { sourceRunId: RunId.make("alice") } } as never,
          runs,
          inheritedBackgroundRunIds: [RunId.make("bob")],
        }),
        "alice",
      );
      assert.isUndefined(
        BotThreads.continuedRunId({ run: run("wake", 3), runs, inheritedBackgroundRunIds: [] }),
      );
    }),
  );

  it.effect("declines a held request nobody answers within ten minutes", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          const { threadId } = yield* bots.message({ botId: bot.id, text: "hello" });
          const request = pendingRequest("request-9");
          yield* Ref.update(world.requests, (all) => new Map(all).set(request.id, request));
          yield* bots.handle({
            type: "runtime-request.updated",
            threadId,
            payload: request,
          } as never);
          yield* TestClock.adjust("9 minutes");
          const respondsBefore = (yield* Ref.get(world.commands)).filter(
            (command) => command.type === "runtime-request.respond",
          );
          assert.lengthOf(respondsBefore, 0);
          yield* TestClock.adjust("1 minute");
          const responds = (yield* Ref.get(world.commands)).filter(
            (command) => command.type === "runtime-request.respond",
          );
          assert.deepStrictEqual(
            responds.map((command) =>
              command.type === "runtime-request.respond" ? command.decision : null,
            ),
            ["decline"],
          );
          const audit = yield* auditRows(bot.id);
          assert.deepStrictEqual(
            audit.filter((row) => row.kind === "approval").map((row) => row.outcome),
            ["asked", "timed-out"],
          );
        }),
      );
    }),
  );

  it.effect("asks the asker once, naming the tool and a short, scrubbed summary of it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          const { threadId } = yield* bots.wake({
            botId: bot.id,
            channel: "team-relay",
            conversationKey: "root-1",
            asker: relayAsker,
            text: "file it",
            wakeId: "event-1",
          });
          yield* Ref.set(world.runMessage, `bot-wake:${bot.id}:event-1`);
          yield* Ref.set(world.told, []);
          const request = pendingRequest("request-7");
          yield* Ref.update(world.requests, (all) => new Map(all).set(request.id, request));
          // Providers report the request before the card that describes it.
          yield* bots.handle({
            type: "runtime-request.updated",
            threadId,
            payload: request,
          } as never);
          assert.deepStrictEqual(yield* Ref.get(world.told), []);
          const secret = "sk-live1234567890abcdefghij";
          const prompt = `{"title":"Printer down","api_key":"${secret}","note":"${"x".repeat(400)}"}`;
          const card = {
            id: "item-approval",
            type: "approval_request",
            nodeId: "node-1",
            requestId: request.id,
            requestKind: "command",
            prompt,
          };
          yield* Ref.set(world.approvalItems, [
            {
              id: "item-tool",
              type: "dynamic_tool",
              nodeId: "tool-node",
              toolName: "mcp__ops__create_ticket",
              input: {},
            },
            card,
          ]);
          yield* bots.handle({ type: "turn-item.updated", threadId, payload: card } as never);
          yield* bots.handle({ type: "turn-item.updated", threadId, payload: card } as never);
          const told = yield* Ref.get(world.told);
          assert.lengthOf(told, 1);
          const summary = told[0]!.slice("ask:".length);
          assert.match(summary, /^mcp__ops__create_ticket: \{"title":"Printer down"/);
          assert.notInclude(summary, secret);
          assert.isAtMost(summary.length, 201);
          assert.isTrue(summary.endsWith("…"));
          // The audit says a question went out, never what it said.
          const audit = JSON.stringify(yield* auditRows(bot.id));
          assert.notInclude(audit, "Printer down");
          assert.notInclude(audit, "create_ticket");

          // A command is shown whole: scrubbing a path must not hide what the command does.
          const command = pendingRequest("request-8");
          yield* Ref.update(world.requests, (all) => new Map(all).set(command.id, command));
          const commandCard = {
            id: "item-command-approval",
            type: "approval_request",
            nodeId: "node-1",
            requestId: command.id,
            requestKind: "command",
            prompt: "cd /srv/app && rm -rf build",
          };
          yield* Ref.set(world.approvalItems, [commandCard]);
          yield* bots.handle({
            type: "runtime-request.updated",
            threadId,
            payload: command,
          } as never);
          assert.deepStrictEqual((yield* Ref.get(world.told)).slice(1), [
            "ask:cd /srv/app && rm -rf build",
          ]);
        }),
      );
    }),
  );

  it.effect("keeps a second wake that arrives while the first is still starting the thread", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          const wake = (wakeId: string) =>
            bots.wake({
              botId: bot.id,
              channel: "team-relay",
              conversationKey: "root-race",
              asker: relayAsker,
              text: "hi",
              wakeId,
            });
          yield* wake("event-1");
          yield* Ref.set(world.launchRace, true);
          yield* wake("event-2");
          const sent = (yield* Ref.get(world.commands)).filter(
            (command) => command.type === "message.dispatch",
          );
          assert.lengthOf(sent, 1);
        }),
      );
    }),
  );
  it.effect("gives a new bot the owner's gateway, and keeps an older bot's policy as it was", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const sql = yield* SqlClient.SqlClient;
          const { bot } = yield* bots.upsert(botInput());
          assert.deepStrictEqual(bot.toolPolicy.ownerGateway, DEFAULT_BOT_OWNER_GATEWAY);
          assert.isUndefined(bot.ownerGatewayOffer);
          // A bot saved before the setting existed: its stored policy has no ownerGateway.
          const { bot: legacy } = yield* bots.upsert(botInput({ name: "Older" }));
          yield* sql`UPDATE bot SET tool_policy_json = ${JSON.stringify(botInput().toolPolicy)}
            WHERE bot_id = ${legacy.id}`;
          const listed = (yield* bots.list()).bots.find((entry) => entry.id === legacy.id);
          assert.isUndefined(listed?.toolPolicy.ownerGateway);
          assert.isTrue(listed?.ownerGatewayOffer);
          // Saving it from a client that doesn't know the setting keeps it as it was.
          const renamed = yield* bots.upsert(botInput({ id: legacy.id, name: "Renamed" }));
          assert.isUndefined(renamed.bot.toolPolicy.ownerGateway);
          assert.isTrue(renamed.bot.ownerGatewayOffer);
          // An explicit choice on save is kept, and ends the offer.
          const chosen = yield* bots.upsert(
            botInput({
              id: legacy.id,
              toolPolicy: {
                ...botInput().toolPolicy,
                ownerGateway: { inherit: false, exclude: [], shareWithOthers: false },
              },
            }),
          );
          assert.isFalse(chosen.bot.toolPolicy.ownerGateway?.inherit);
          assert.isUndefined(chosen.bot.ownerGatewayOffer);
        }),
      );
    }),
  );

  it.effect("turns the gateway on, or the offer down, once, and remembers the answer", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const sql = yield* SqlClient.SqlClient;
          const legacyPolicy = JSON.stringify(botInput().toolPolicy);
          const { bot: accepting } = yield* bots.upsert(botInput({ name: "Accepting" }));
          const { bot: dismissing } = yield* bots.upsert(botInput({ name: "Dismissing" }));
          const { bot: team } = yield* bots.upsert(botInput({ name: "Team", kind: "team" }));
          const ids = [accepting.id, dismissing.id, team.id];
          for (const id of ids) {
            yield* sql`UPDATE bot SET tool_policy_json = ${legacyPolicy} WHERE bot_id = ${id}`;
          }
          const offers = () =>
            bots
              .list()
              .pipe(
                Effect.map(({ bots: listed }) =>
                  Object.fromEntries(
                    listed
                      .filter((entry) => ids.includes(entry.id))
                      .map((entry) => [entry.name, entry.ownerGatewayOffer === true]),
                  ),
                ),
              );
          assert.deepStrictEqual(yield* offers(), {
            Accepting: true,
            Dismissing: true,
            Team: false,
          });

          const accepted = yield* bots.answerOwnerGatewayOffer({ id: accepting.id, accept: true });
          assert.deepStrictEqual(accepted.bot.toolPolicy.ownerGateway, DEFAULT_BOT_OWNER_GATEWAY);
          assert.strictEqual(accepted.bot.rulesRev, accepting.rulesRev + 1);
          const dismissed = yield* bots.answerOwnerGatewayOffer({
            id: dismissing.id,
            accept: false,
          });
          assert.deepStrictEqual(dismissed.bot.toolPolicy.ownerGateway, {
            inherit: false,
            exclude: [],
            shareWithOthers: false,
            offerDismissed: true,
          });
          assert.deepStrictEqual(yield* offers(), {
            Accepting: false,
            Dismissing: false,
            Team: false,
          });

          // A second answer changes nothing: the offer is gone for good.
          const again = yield* bots.answerOwnerGatewayOffer({ id: dismissing.id, accept: true });
          assert.isFalse(again.bot.toolPolicy.ownerGateway?.inherit);
          // A team bot is never offered it.
          const teamAnswer = yield* bots.answerOwnerGatewayOffer({ id: team.id, accept: true });
          assert.isUndefined(teamAnswer.bot.toolPolicy.ownerGateway);
          const stored = yield* sql<{ readonly bot_id: string; readonly tool_policy_json: string }>`
            SELECT bot_id, tool_policy_json FROM bot`;
          assert.include(
            stored.find((row) => row.bot_id === dismissing.id)?.tool_policy_json ?? "",
            '"offerDismissed":true',
          );
          assert.deepStrictEqual(
            (yield* auditRows(accepting.id)).map((row) => row.subject),
            ["create", `rules:${accepting.rulesRev + 1}`],
          );
          const missing = yield* bots
            .answerOwnerGatewayOffer({ id: BotId.make("bot:missing"), accept: true })
            .pipe(Effect.exit);
          assert.include(JSON.stringify(missing), "not-found");
        }),
      );
    }),
  );

  it.effect(
    "gives a new bot the ability to configure The Hub, and offers it once to older bots",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const sql = yield* SqlClient.SqlClient;
            const { bot } = yield* bots.upsert(botInput());
            assert.deepStrictEqual(bot.toolPolicy.configureTruHub, DEFAULT_BOT_CONFIGURE_TRUHUB);
            assert.isUndefined(bot.configureTruHubOffer);

            const legacyPolicy = JSON.stringify(botInput().toolPolicy);
            const { bot: accepting } = yield* bots.upsert(botInput({ name: "Accepting" }));
            const { bot: dismissing } = yield* bots.upsert(botInput({ name: "Dismissing" }));
            const { bot: team } = yield* bots.upsert(botInput({ name: "Team", kind: "team" }));
            const ids = [accepting.id, dismissing.id, team.id];
            for (const id of ids) {
              yield* sql`UPDATE bot SET tool_policy_json = ${legacyPolicy} WHERE bot_id = ${id}`;
            }
            const offers = () =>
              bots
                .list()
                .pipe(
                  Effect.map(({ bots: listed }) =>
                    Object.fromEntries(
                      listed
                        .filter((entry) => ids.includes(entry.id))
                        .map((entry) => [entry.name, entry.configureTruHubOffer === true]),
                    ),
                  ),
                );
            assert.deepStrictEqual(yield* offers(), {
              Accepting: true,
              Dismissing: true,
              Team: false,
            });
            // Saving it from a client that doesn't know the ability keeps it as it was.
            const renamed = yield* bots.upsert(botInput({ id: accepting.id, name: "Accepting" }));
            assert.isUndefined(renamed.bot.toolPolicy.configureTruHub);

            const accepted = yield* bots.answerConfigureTruHubOffer({
              id: accepting.id,
              accept: true,
            });
            assert.deepStrictEqual(
              accepted.bot.toolPolicy.configureTruHub,
              DEFAULT_BOT_CONFIGURE_TRUHUB,
            );
            const dismissed = yield* bots.answerConfigureTruHubOffer({
              id: dismissing.id,
              accept: false,
            });
            assert.deepStrictEqual(dismissed.bot.toolPolicy.configureTruHub, {
              enabled: false,
              offerDismissed: true,
            });
            assert.deepStrictEqual(yield* offers(), {
              Accepting: false,
              Dismissing: false,
              Team: false,
            });
            // A dismissal is permanent, and a team bot is never offered it.
            const again = yield* bots.answerConfigureTruHubOffer({
              id: dismissing.id,
              accept: true,
            });
            assert.isFalse(again.bot.toolPolicy.configureTruHub?.enabled);
            const teamAnswer = yield* bots.answerConfigureTruHubOffer({
              id: team.id,
              accept: true,
            });
            assert.isUndefined(teamAnswer.bot.toolPolicy.configureTruHub);
          }),
        );
      }),
  );

  it.effect("offers full access once to a bot made before it, and never widens one silently", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const sql = yield* SqlClient.SqlClient;
          // A new bot is made with the default, narrowed or not: never offered it.
          const { bot: fresh } = yield* bots.upsert(
            botInput({ toolPolicy: { mcpServers: [], allow: ["*"], deny: [] } }),
          );
          assert.deepStrictEqual(fresh.toolPolicy.allow, ["*"]);
          assert.strictEqual(fresh.toolPolicy.fullAccessOffer, "not-offered");
          assert.isUndefined(fresh.fullAccessOffer);
          const { bot: narrowed } = yield* bots.upsert(botInput({ name: "Narrowed" }));
          assert.isUndefined(narrowed.fullAccessOffer);

          // Bots saved before the default: stored policies without the stamp.
          const legacyPolicy = { mcpServers: [], allow: ["Read", "Write"], deny: ["Edit"] };
          const make = (name: string, kind: "personal" | "team" = "personal") =>
            Effect.gen(function* () {
              const { bot } = yield* bots.upsert(botInput({ name, kind }));
              yield* sql`UPDATE bot SET tool_policy_json = ${JSON.stringify(legacyPolicy)}
                WHERE bot_id = ${bot.id}`;
              return bot;
            });
          const accepting = yield* make("Accepting");
          const dismissing = yield* make("Dismissing");
          const team = yield* make("Team", "team");
          const gatewayDismissed = yield* make("Gateway dismissed");
          yield* sql`UPDATE bot SET tool_policy_json = ${JSON.stringify({
            ...legacyPolicy,
            ownerGateway: {
              inherit: false,
              exclude: [],
              shareWithOthers: false,
              offerDismissed: true,
            },
          })} WHERE bot_id = ${gatewayDismissed.id}`;
          const listed = () =>
            bots
              .list()
              .pipe(Effect.map(({ bots: all }) => new Map(all.map((entry) => [entry.id, entry]))));
          const before = yield* listed();
          for (const bot of [accepting, dismissing, team, gatewayDismissed]) {
            assert.isTrue(before.get(bot.id)?.fullAccessOffer, bot.name);
            assert.deepStrictEqual(before.get(bot.id)?.toolPolicy.allow, legacyPolicy.allow);
          }
          // A save from a client that doesn't know the setting keeps the bot's list and its offer.
          const renamed = yield* bots.upsert(
            botInput({ id: accepting.id, name: "Accepting", toolPolicy: legacyPolicy }),
          );
          assert.deepStrictEqual(renamed.bot.toolPolicy.allow, legacyPolicy.allow);
          assert.isTrue(renamed.bot.fullAccessOffer);

          const accepted = yield* bots.answerFullAccessOffer({ id: accepting.id, accept: true });
          // Its own list stays beside the wildcard: what anyone but its owner still gets.
          assert.deepStrictEqual(accepted.bot.toolPolicy.allow, ["*", ...legacyPolicy.allow]);
          assert.deepStrictEqual(accepted.bot.toolPolicy.deny, legacyPolicy.deny);
          assert.strictEqual(accepted.bot.toolPolicy.fullAccessOffer, "accepted");
          // Full access includes the gateway when its own offer was still open.
          assert.deepStrictEqual(accepted.bot.toolPolicy.ownerGateway, DEFAULT_BOT_OWNER_GATEWAY);
          assert.isUndefined(accepted.bot.fullAccessOffer);
          assert.isUndefined(accepted.bot.ownerGatewayOffer);
          assert.strictEqual(accepted.bot.rulesRev, renamed.bot.rulesRev + 1);

          // A gateway the owner turned down stays off.
          const keptOff = yield* bots.answerFullAccessOffer({
            id: gatewayDismissed.id,
            accept: true,
          });
          assert.deepStrictEqual(keptOff.bot.toolPolicy.allow, ["*", ...legacyPolicy.allow]);
          assert.isFalse(keptOff.bot.toolPolicy.ownerGateway?.inherit);
          // A team bot never takes the gateway.
          const teamAccepted = yield* bots.answerFullAccessOffer({ id: team.id, accept: true });
          assert.deepStrictEqual(teamAccepted.bot.toolPolicy.allow, ["*", ...legacyPolicy.allow]);
          assert.isUndefined(teamAccepted.bot.toolPolicy.ownerGateway);

          const dismissed = yield* bots.answerFullAccessOffer({ id: dismissing.id, accept: false });
          assert.deepStrictEqual(dismissed.bot.toolPolicy.allow, legacyPolicy.allow);
          assert.strictEqual(dismissed.bot.toolPolicy.fullAccessOffer, "dismissed");
          assert.isUndefined(dismissed.bot.fullAccessOffer);
          // The gateway offer is its own, and still open.
          assert.isTrue(dismissed.bot.ownerGatewayOffer);

          // A second answer changes nothing: the offer is gone for good.
          const again = yield* bots.answerFullAccessOffer({ id: dismissing.id, accept: true });
          assert.deepStrictEqual(again.bot.toolPolicy.allow, legacyPolicy.allow);
          const after = yield* listed();
          for (const bot of [accepting, dismissing, team, gatewayDismissed]) {
            assert.isUndefined(after.get(bot.id)?.fullAccessOffer, bot.name);
          }
          // Saving the dismissed bot from an older client keeps the answer.
          const resaved = yield* bots.upsert(
            botInput({ id: dismissing.id, name: "Dismissing", toolPolicy: legacyPolicy }),
          );
          assert.strictEqual(resaved.bot.toolPolicy.fullAccessOffer, "dismissed");
          assert.isUndefined(resaved.bot.fullAccessOffer);

          const missing = yield* bots
            .answerFullAccessOffer({ id: BotId.make("bot:missing"), accept: true })
            .pipe(Effect.exit);
          assert.include(JSON.stringify(missing), "not-found");
        }),
      );
    }),
  );

  it.effect("tells channels about every saved, toggled and deleted bot, after stopping turns", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          yield* bots.setEnabled({ id: bot.id, enabled: false });
          yield* bots.setEnabled({ id: bot.id, enabled: true });
          yield* bots.delete({ id: bot.id });
          assert.deepStrictEqual(yield* Ref.get(world.told), [
            "saved:on",
            "saved:off",
            "saved:on",
            "deleted",
          ]);
        }),
      );
    }),
  );

  it.effect("keeps who turned a bot off, and clears it when it is turned back on", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const sql = yield* SqlClient.SqlClient;
          const { bot } = yield* bots.upsert(botInput());
          yield* bots.setEnabled({ id: bot.id, enabled: false });
          const open = () => sql<{ by_kind: string; reason: string }>`
            SELECT by_kind, reason FROM routine_pause
            WHERE subject_kind = 'bot' AND subject_id = ${bot.id} AND cleared_at IS NULL
          `;
          assert.deepStrictEqual(yield* open(), [{ by_kind: "person", reason: "disabled" }]);
          yield* bots.setEnabled({ id: bot.id, enabled: true });
          assert.deepStrictEqual(yield* open(), []);
        }),
      );
    }),
  );

  it.effect("posts only each finished turn's final answer to the conversation's channel", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          const { threadId } = yield* bots.wake({
            botId: bot.id,
            channel: "team-relay",
            conversationKey: "root-1",
            asker: relayAsker,
            text: "question",
            wakeId: "event-1",
          });
          yield* Ref.set(world.told, []);
          yield* Ref.set(world.runMessage, `bot-wake:${bot.id}:event-1`);
          const message = (id: string, role: string, streaming: boolean, text: string) =>
            Effect.gen(function* () {
              const payload = {
                id,
                threadId,
                runId: "run-1",
                role,
                streaming,
                text,
                createdAt: DateTime.makeUnsafe(`2026-12-09T00:00:0${id.slice(-1)}.000Z`),
              };
              yield* Ref.update(world.messages, (all) => [
                ...all.filter((existing) => existing.id !== id),
                payload,
              ]);
              yield* bots.handle({ type: "message.updated", threadId, payload } as never);
            });
          const runUpdated = (status: string) =>
            bots.handle({
              type: "run.updated",
              threadId,
              payload: { id: "run-1", threadId, status },
            } as never);
          yield* Ref.update(world.activeRuns, (all) => new Set(all).add(threadId));
          yield* message("m-0", "user", false, "question");
          yield* message("m-1", "assistant", true, "Let me look");
          yield* message("m-1", "assistant", false, "Let me look that up.");
          yield* message("m-2", "assistant", false, "The answer");
          yield* runUpdated("running");
          // Messages before the turn finishes stay in the bot thread.
          assert.deepStrictEqual(yield* Ref.get(world.told), []);
          yield* Ref.set(world.activeRuns, new Set());
          yield* runUpdated("completed");
          yield* runUpdated("completed");
          assert.deepStrictEqual(yield* Ref.get(world.told), [
            "reply:root-1:event-1:The answer:for Pat",
          ]);
          const audit = yield* auditRows(bot.id);
          const replies = audit.filter((row) => row.kind === "reply");
          assert.lengthOf(replies, 1);
          assert.isFalse(JSON.stringify(audit).includes("The answer"));
          // The run can finish before its answer stops streaming; the answer still goes once.
          yield* Ref.set(world.told, []);
          const second = (id: string, streaming: boolean, text: string) =>
            Effect.gen(function* () {
              const payload = {
                id,
                threadId,
                runId: "run-2",
                role: "assistant",
                streaming,
                text,
                createdAt: DateTime.makeUnsafe("2026-12-09T00:01:00.000Z"),
              };
              yield* Ref.update(world.messages, (all) => [
                ...all.filter((existing) => existing.id !== id),
                payload,
              ]);
              yield* bots.handle({ type: "message.updated", threadId, payload } as never);
            });
          yield* second("m-3", true, "Still writ");
          yield* bots.handle({
            type: "run.updated",
            threadId,
            payload: { id: "run-2", threadId, status: "completed" },
          } as never);
          assert.deepStrictEqual(yield* Ref.get(world.told), []);
          yield* second("m-3", false, "Still writing, done.");
          yield* second("m-3", false, "Still writing, done.");
          assert.deepStrictEqual(yield* Ref.get(world.told), [
            "reply:root-1:event-1:Still writing, done.:for Pat",
          ]);
        }),
      );
    }),
  );

  it.effect(
    "delivers a messaged bot's answer back to the asking thread once, within the hop cap",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const botThreads = yield* BotThreads.BotThreads;
            const { bot: caller } = yield* bots.upsert(botInput({ name: "Darrow" }));
            const { bot: target } = yield* bots.upsert(botInput({ name: "TestBot" }));
            const { threadId: callerThreadId } = yield* bots.message({
              botId: caller.id,
              text: "Ask TestBot.",
            });
            const regularThreadId = ThreadId.make("thread:regular");
            yield* Ref.update(world.threads, (all) => new Set(all).add(regularThreadId));

            /** TestBot answers one message from `sender` asking for a reply in `replyThreadId`. */
            const answerFrom = (input: {
              readonly sender: string;
              readonly hop: number;
              readonly replyThreadId: ThreadId;
              readonly key: string;
              readonly runId: string;
              readonly text: string;
            }) =>
              Effect.gen(function* () {
                const { threadId } = yield* bots.wake({
                  botId: target.id,
                  channel: BotThreads.BOT_CHANNEL,
                  conversationKey: input.key,
                  asker: {
                    channel: BotThreads.BOT_CHANNEL,
                    id: BotThreads.formatBotAskerId(input.sender, input.hop, input.replyThreadId),
                    displayName: "Asker",
                  },
                  text: "ping",
                  wakeId: input.runId,
                });
                yield* Ref.set(world.runMessage, `bot-wake:${target.id}:${input.runId}`);
                const payload = {
                  id: `answer-${input.runId}`,
                  threadId,
                  runId: input.runId,
                  role: "assistant",
                  streaming: false,
                  text: input.text,
                  createdAt: DateTime.makeUnsafe("2026-12-09T00:00:01.000Z"),
                };
                yield* Ref.update(world.messages, (all) => [...all, payload]);
                const completed = {
                  type: "run.updated",
                  threadId,
                  payload: { id: input.runId, threadId, status: "completed" },
                } as never;
                yield* bots.handle(completed);
                yield* bots.handle(completed);
                return threadId;
              });
            const repliesTo = (threadId: ThreadId) =>
              Ref.get(world.commands).pipe(
                Effect.map((commands) =>
                  commands.flatMap((command) =>
                    command.type === "message.dispatch" &&
                    command.threadId === threadId &&
                    command.messageId.startsWith("bot-reply:")
                      ? [command]
                      : [],
                  ),
                ),
              );

            const targetThreadId = yield* answerFrom({
              sender: caller.id,
              hop: 1,
              replyThreadId: callerThreadId,
              key: `bot-chat:${caller.id}`,
              runId: "run-1",
              text: "pong",
            });
            const [reply, ...extra] = yield* repliesTo(callerThreadId);
            assert.lengthOf(extra, 0);
            assert.strictEqual(reply?.text, `[Reply from TestBot (${target.id})]:\n\npong`);
            assert.strictEqual(reply?.senderThreadId, targetThreadId);
            assert.deepStrictEqual(
              yield* botThreads.askerForMessage(callerThreadId, reply!.messageId),
              {
                channel: BotThreads.BOT_CHANNEL,
                id: BotThreads.formatBotAskerId(target.id, 2),
                displayName: "TestBot",
              },
            );
            const replies = (yield* auditRows(target.id)).filter((row) => row.kind === "reply");
            assert.deepStrictEqual(
              replies.map((row) => [row.subject, row.outcome]),
              [[`thread:${callerThreadId}`, "posted"]],
            );

            // One more bot hop would pass the cap: the answer stays in TestBot's thread.
            yield* answerFrom({
              sender: caller.id,
              hop: BotThreads.MAX_BOT_HOPS,
              replyThreadId: callerThreadId,
              key: `bot-chat:${caller.id}`,
              runId: "run-2",
              text: "too deep",
            });
            assert.lengthOf(yield* repliesTo(callerThreadId), 1);

            // A regular thread gets the answer whatever the hop, with no bot turn recorded for it.
            yield* answerFrom({
              sender: `thread:${regularThreadId}`,
              hop: BotThreads.MAX_BOT_HOPS,
              replyThreadId: regularThreadId,
              key: `thread:${regularThreadId}`,
              runId: "run-3",
              text: "for you",
            });
            const regularReplies = yield* repliesTo(regularThreadId);
            assert.deepStrictEqual(
              regularReplies.map((command) => command.text),
              [`[Reply from TestBot (${target.id})]:\n\nfor you`],
            );
            assert.deepStrictEqual(
              yield* botThreads.askerForMessage(regularThreadId, regularReplies[0]!.messageId),
              BotThreads.T3_OWNER_ASKER,
            );
          }),
        );
      }),
  );

  describe("provider failover", () => {
    const codexModel = { instanceId: codex, model: "gpt-5.4" };
    const claudeModel = { instanceId: claude, model: "claude-haiku-4-5" };
    const at = (iso: string) => DateTime.makeUnsafe(iso);
    const failedRun = (
      id: string,
      ordinal: number,
      modelSelection: { readonly instanceId: ProviderInstanceId; readonly model: string },
      completedAt: string,
      status = "failed",
    ) => ({
      id,
      ordinal,
      status,
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      rootNodeId: `node-${id}`,
      userMessageId: `message-${id}`,
      requestedAt: at(completedAt),
      completedAt: at(completedAt),
    });
    const limitItem = (runId: string, resetAt: string | null, completedAt: string) => ({
      id: `error-${runId}`,
      type: "error",
      status: "failed",
      runId,
      nodeId: `node-${runId}`,
      ordinal: 1,
      updatedAt: at(completedAt),
      failure: {
        class: "usage_limit",
        message: "Claude usage limit reached.",
        code: null,
        retryable: null,
        resetAt,
      },
    });
    const userMessage = (runId: string, text: string) => ({
      id: `message-${runId}`,
      role: "user",
      text,
      runId,
    });

    it.effect("fails a limited bot over to its next provider and resends the turn", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert(botInput({ fallbackModelSelections: [codexModel] }));
            assert.deepStrictEqual(bot.fallbackModelSelections, [codexModel]);
            const { threadId } = yield* bots.wake({
              botId: bot.id,
              channel: "team-relay",
              conversationKey: "root-1",
              asker: relayAsker,
              text: "Run web then mobile tests",
              wakeId: "event-1",
            });
            yield* Ref.set(world.commands, []);
            const resetAt = "2099-01-01T17:30:00.000Z";
            yield* Ref.set(world.failoverRecords, {
              runs: [failedRun("run-1", 1, claudeModel, "2026-12-15T12:00:00.000Z")],
              turnItems: [limitItem("run-1", resetAt, "2026-12-15T12:00:00.000Z")],
              messages: [userMessage("run-1", "Run web then mobile tests")],
            });
            const failed = {
              type: "run.updated",
              threadId,
              payload: { id: "run-1", threadId, status: "failed" },
            } as never;
            yield* bots.handle(failed);
            yield* bots.handle(failed);

            const dispatches = (yield* Ref.get(world.commands)).filter(
              (command) => command.type === "message.dispatch",
            );
            assert.lengthOf(dispatches, 2);
            const [first, second] = dispatches;
            assert.strictEqual(first!.commandId, second!.commandId);
            if (first?.type !== "message.dispatch") return assert.fail("no failover dispatch");
            assert.deepStrictEqual(first.modelSelection, codexModel);
            assert.isTrue(first.stopBackgroundWork);
            assert.include(first.text, "Run web then mobile tests");
            assert.strictEqual(
              first.notification?.summary,
              `Switched from ${claude} to ${codex}: usage limit until ${formatResetTime(Date.parse(resetAt))}.`,
            );
            const audit = yield* auditRows(bot.id);
            assert.deepStrictEqual(
              audit.filter((row) => row.subject === "provider-failover").map((row) => row.outcome),
              [`${claude}->${codex}`],
            );
          }),
        );
      }),
    );

    it.effect("switches a bot back to its primary at the next turn once the limit resets", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert(botInput({ fallbackModelSelections: [codexModel] }));
            const wake = (wakeId: string) =>
              bots.wake({
                botId: bot.id,
                channel: "team-relay",
                conversationKey: "root-1",
                asker: relayAsker,
                text: "next question",
                wakeId,
              });
            yield* TestClock.setTime(Date.parse("2026-06-01T00:00:00.000Z"));
            yield* wake("event-1");
            yield* Ref.set(world.commands, []);
            // Claude's limit reset in the past; the failover turn finished on Codex.
            yield* Ref.set(world.failoverRecords, {
              runs: [
                failedRun("run-1", 1, claudeModel, "2026-01-01T12:00:00.000Z"),
                failedRun("run-2", 2, codexModel, "2026-01-01T12:05:00.000Z", "completed"),
              ],
              turnItems: [
                limitItem("run-1", "2026-01-01T13:00:00.000Z", "2026-01-01T12:00:00.000Z"),
              ],
              messages: [],
            });
            yield* wake("event-2");
            const [sent] = (yield* Ref.get(world.commands)).filter(
              (command) => command.type === "message.dispatch",
            );
            if (sent?.type !== "message.dispatch") return assert.fail("no wake dispatch");
            assert.deepStrictEqual(sent.modelSelection, claudeModel);
            assert.isTrue(sent.stopBackgroundWork);
            assert.include(
              yield* Ref.get(world.notices),
              `Switched back from ${codex} to ${claude}: its limit has reset.`,
            );

            // While the limit still holds, the wake stays on the fallback.
            yield* Ref.set(world.commands, []);
            yield* Ref.set(world.failoverRecords, {
              runs: [
                failedRun("run-1", 1, claudeModel, "2026-01-01T12:00:00.000Z"),
                failedRun("run-2", 2, codexModel, "2026-01-01T12:05:00.000Z", "completed"),
              ],
              turnItems: [
                limitItem("run-1", "2099-01-01T13:00:00.000Z", "2026-01-01T12:00:00.000Z"),
              ],
              messages: [],
            });
            yield* wake("event-3");
            const [stayed] = (yield* Ref.get(world.commands)).filter(
              (command) => command.type === "message.dispatch",
            );
            if (stayed?.type !== "message.dispatch") return assert.fail("no wake dispatch");
            assert.isUndefined(stayed.modelSelection);
          }),
        );
      }),
    );

    it.effect("applies a model changed in bot settings to the bot's current thread", () =>
      Effect.gen(function* () {
        const world = yield* makeWorld;
        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const { bot } = yield* bots.upsert(botInput());
            const wake = (wakeId: string) =>
              bots.wake({
                botId: bot.id,
                channel: "team-relay",
                conversationKey: "root-1",
                // The owner, who may use a provider that cannot fence tools.
                asker: { ...relayAsker, verifiedOwnerDm: true },
                text: "next question",
                wakeId,
              });
            const sentModel = Effect.gen(function* () {
              const [sent] = (yield* Ref.get(world.commands)).filter(
                (command) => command.type === "message.dispatch",
              );
              if (sent?.type !== "message.dispatch") return assert.fail("no wake dispatch");
              return sent.modelSelection;
            });
            yield* wake("event-1");
            // The thread's last turn ran on the bot's old model.
            yield* Ref.set(world.failoverRecords, {
              runs: [failedRun("run-1", 1, claudeModel, "2026-01-01T12:00:00.000Z", "completed")],
              turnItems: [],
              messages: [],
            });

            const opus = { instanceId: claude, model: "claude-opus-4-6" };
            yield* bots.upsert({ ...botInput({ modelSelection: opus }), id: bot.id });
            yield* Ref.set(world.commands, []);
            yield* wake("event-2");
            assert.deepStrictEqual(yield* sentModel, opus);

            yield* bots.upsert({ ...botInput({ modelSelection: codexModel }), id: bot.id });
            yield* Ref.set(world.commands, []);
            yield* wake("event-3");
            assert.deepStrictEqual(yield* sentModel, codexModel);

            // Once the thread runs on the new model, wakes leave the selection alone.
            yield* Ref.set(world.failoverRecords, {
              runs: [failedRun("run-2", 2, codexModel, "2026-01-01T12:10:00.000Z", "completed")],
              turnItems: [],
              messages: [],
            });
            yield* Ref.set(world.commands, []);
            yield* wake("event-4");
            assert.isUndefined(yield* sentModel);
          }),
        );
      }),
    );

    it.effect(
      "stops with one message naming the earliest reset when every provider is limited",
      () =>
        Effect.gen(function* () {
          const world = yield* makeWorld;
          yield* run(
            world,
            Effect.gen(function* () {
              const bots = yield* BotService.BotService;
              const { bot } = yield* bots.upsert(
                botInput({ fallbackModelSelections: [codexModel] }),
              );
              const { threadId } = yield* bots.wake({
                botId: bot.id,
                channel: "team-relay",
                conversationKey: "root-1",
                asker: relayAsker,
                text: "question",
                wakeId: "event-1",
              });
              yield* Ref.set(world.commands, []);
              const claudeReset = "2099-01-01T17:30:00.000Z";
              const codexReset = "2099-01-01T16:00:00.000Z";
              yield* Ref.set(world.failoverRecords, {
                runs: [
                  failedRun("run-1", 1, claudeModel, "2026-12-15T12:00:00.000Z"),
                  failedRun("run-2", 2, codexModel, "2026-12-15T12:01:00.000Z"),
                ],
                turnItems: [
                  limitItem("run-1", claudeReset, "2026-12-15T12:00:00.000Z"),
                  limitItem("run-2", codexReset, "2026-12-15T12:01:00.000Z"),
                ],
                messages: [userMessage("run-2", "question")],
              });
              const failed = {
                type: "run.updated",
                threadId,
                payload: { id: "run-2", threadId, status: "failed" },
              } as never;
              yield* bots.handle(failed);
              yield* bots.handle(failed);
              assert.lengthOf(
                (yield* Ref.get(world.commands)).filter(
                  (command) => command.type === "message.dispatch",
                ),
                0,
              );
              const notice = allBlockedNotice(Date.parse(codexReset));
              assert.deepStrictEqual(
                (yield* Ref.get(world.notices)).filter((text) => text === notice).length >= 1,
                true,
              );
              const audit = yield* auditRows(bot.id);
              assert.deepStrictEqual(
                audit
                  .filter((row) => row.subject === "provider-failover")
                  .map((row) => row.outcome),
                ["all-blocked"],
              );
            }),
          );
        }),
    );
  });

  it.effect("keeps the gateway's client secret in the secret store, never in the bot", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      secretFiles.clear();
      const secret = "client-secret-value";
      const gateway = {
        name: "ops",
        mcpUrl: "https://gateway.example.test/mcp",
        tokenUrl: "https://gateway.example.test/oauth/token",
        clientId: "bot-client",
        subjectTokenType: "urn:example:asker-email",
        extraParams: [],
        ownerEmail: "owner@example.test",
      };
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(
            botInput({ gateway: { ...gateway, clientSecret: secret } }),
          );
          assert.deepStrictEqual(bot.gateway, { ...gateway, clientSecretSet: true });
          const sql = yield* SqlClient.SqlClient;
          const stored = JSON.stringify([
            yield* sql`SELECT * FROM bot`,
            yield* sql`SELECT * FROM bot_audit`,
            yield* bots.list(),
          ]);
          assert.notInclude(stored, secret);
          assert.lengthOf(secretFiles, 1);
          assert.strictEqual(new TextDecoder().decode([...secretFiles.values()][0]), secret);

          // Saving without a secret keeps the stored one; leaving the gateway out keeps it all.
          const renamed = yield* bots.upsert(
            botInput({ id: bot.id, gateway: { ...gateway, clientId: "bot-client-2" } }),
          );
          assert.strictEqual(renamed.bot.gateway?.clientSecretSet, true);
          assert.strictEqual(renamed.bot.gateway?.clientId, "bot-client-2");
          const untouched = yield* bots.upsert(botInput({ id: bot.id }));
          assert.strictEqual(untouched.bot.gateway?.clientId, "bot-client-2");

          const removed = yield* bots.upsert(botInput({ id: bot.id, gateway: null }));
          assert.isUndefined(removed.bot.gateway);
          assert.lengthOf(secretFiles, 0);

          yield* bots.upsert(
            botInput({ id: bot.id, gateway: { ...gateway, clientSecret: secret } }),
          );
          yield* bots.delete({ id: bot.id });
          assert.lengthOf(secretFiles, 0);
        }),
      );
    }),
  );

  it.effect("refuses a gateway named like one of the user's own MCP servers", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const exit = yield* run(
        world,
        Effect.gen(function* () {
          return yield* (yield* BotService.BotService).upsert(
            botInput({
              gateway: {
                name: "ops",
                mcpUrl: "https://gateway.example.test/mcp",
                tokenUrl: "https://gateway.example.test/oauth/token",
                clientId: "bot-client",
                subjectTokenType: "urn:example:asker-email",
                extraParams: [],
              },
            }),
          );
        }),
        { settingsServers: ["ops"] },
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(exit));
      assert.include(JSON.stringify(exit), "invalid");
    }),
  );

  it.effect("audits a gateway's refusal of a tool by its code", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld;
      yield* run(
        world,
        Effect.gen(function* () {
          const bots = yield* BotService.BotService;
          const { bot } = yield* bots.upsert(botInput());
          const { threadId } = yield* bots.message({ botId: bot.id, text: "hello" });
          const toolItem = (id: string, output: unknown) =>
            ({
              type: "turn-item.updated",
              threadId,
              payload: {
                id,
                type: "dynamic_tool",
                status: "failed",
                toolName: "mcp__ops__hiring_list_jobs",
                input: {},
                output,
              },
            }) as never;
          // What a gateway returns for a refused call: `{ error: { code, message } }` as the text
          // content (Claude's content block) and as structured content.
          const refusal = (code: string, message: string) => ({ error: { code, message } });
          yield* bots.handle(
            toolItem("item-1", [
              {
                type: "text",
                text: JSON.stringify(
                  refusal("BOT_HARD_NO", "No bot may use hiring_list_jobs, on anyone's behalf."),
                ),
              },
            ]),
          );
          yield* bots.handle(
            toolItem("item-2", {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    refusal("BOT_TOOL_NOT_ALLOWED", "This bot is not allowed to use x."),
                  ),
                },
              ],
              structuredContent: refusal(
                "BOT_TOOL_NOT_ALLOWED",
                "This bot is not allowed to use x.",
              ),
            }),
          );
          yield* bots.handle(toolItem("item-3", "Something else broke"));
          yield* bots.handle(
            toolItem("item-4", {
              structuredContent: refusal(
                "ABILITY_NOT_ENABLED",
                "This bot is not allowed to use trusphere__tickets_list for you (Tickets).",
              ),
            }),
          );
          const audit = yield* auditRows(bot.id);
          assert.deepStrictEqual(
            audit.filter((row) => row.kind === "tool").map((row) => row.outcome),
            [
              "refused:BOT_HARD_NO",
              "refused:BOT_TOOL_NOT_ALLOWED",
              "failed",
              "refused:ABILITY_NOT_ENABLED",
            ],
          );
        }),
      );
    }),
  );

  it.effect(
    "runs beforeCreateCommit inside the new bot transaction before tellChannels and wake, rolls back on failure, and skips updates",
    () =>
      Effect.gen(function* () {
        class HookRejected extends Schema.TaggedError<HookRejected>()("HookRejected", {}) {}

        const world = yield* makeWorld;
        const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-bot-before-create-commit-",
        });
        const { projectId: _project, workspaceStrategy: _strategy, ...brainInput } = botInput();

        yield* run(
          world,
          Effect.gen(function* () {
            const bots = yield* BotService.BotService;
            const sql = yield* SqlClient.SqlClient;
            const hookCalls = yield* Ref.make<Array<BotId>>([]);

            // 1. Hook failure rolls back bot, behaviours, audit, and hook writes; skips channels and wake.
            const failed = yield* bots
              .upsert(
                { ...brainInput, name: "RolledBack" },
                {
                  beforeCreateCommit: (botId) =>
                    Effect.gen(function* () {
                      yield* Ref.update(hookCalls, (all) => [...all, botId]);
                      const rows = yield* sql<{ readonly bot_id: string }>`
                        SELECT bot_id FROM bot WHERE bot_id = ${botId}
                      `;
                      assert.lengthOf(rows, 1);
                      yield* sql.withTransaction(
                        sql`
                          INSERT INTO fork_seeded_default (key, seeded_at)
                          VALUES ('hook-rollback-test', '2026-12-15T00:00:00.000Z')
                        `,
                      );
                      return yield* new HookRejected();
                    }),
                },
              )
              .pipe(Effect.flip);
            assert.strictEqual(failed._tag, "HookRejected");
            assert.lengthOf(yield* Ref.get(hookCalls), 1);
            const rolledBackId = (yield* Ref.get(hookCalls))[0]!;
            assert.lengthOf(yield* sql`SELECT bot_id FROM bot WHERE bot_id = ${rolledBackId}`, 0);
            assert.lengthOf(
              yield* sql`SELECT bot_id FROM bot_behaviour WHERE bot_id = ${rolledBackId}`,
              0,
            );
            assert.lengthOf(yield* auditRows(rolledBackId), 0);
            assert.lengthOf(
              yield* sql`SELECT key FROM fork_seeded_default WHERE key = 'hook-rollback-test'`,
              0,
            );
            assert.lengthOf(yield* Ref.get(world.told), 0);
            assert.lengthOf(yield* Ref.get(world.launches), 0);

            // 2. Hook success commits nested SQL atomically with the new bot before tellChannels/wake.
            const { bot } = yield* bots.upsert(
              { ...brainInput, name: "CommittedHook" },
              {
                beforeCreateCommit: (botId) =>
                  Effect.gen(function* () {
                    yield* Ref.update(hookCalls, (all) => [...all, botId]);
                    // Neither channel notification nor onboarding launch has fired yet.
                    assert.lengthOf(yield* Ref.get(world.told), 0);
                    assert.lengthOf(yield* Ref.get(world.launches), 0);
                    yield* sql.withTransaction(
                      sql`
                        INSERT INTO fork_seeded_default (key, seeded_at)
                        VALUES ('hook-commit-test', '2026-12-15T00:00:00.000Z')
                      `,
                    );
                  }),
              },
            );
            assert.lengthOf(yield* Ref.get(hookCalls), 2);
            assert.strictEqual((yield* Ref.get(hookCalls))[1], bot.id);
            assert.lengthOf(
              yield* sql`SELECT key FROM fork_seeded_default WHERE key = 'hook-commit-test'`,
              1,
            );
            assert.deepStrictEqual(yield* Ref.get(world.told), ["saved:on"]);
            assert.lengthOf(yield* Ref.get(world.launches), 1);

            // 3. Updating an existing bot never runs beforeCreateCommit.
            yield* bots.upsert(
              { ...brainInput, id: bot.id, name: "CommittedHookRenamed" },
              {
                beforeCreateCommit: (botId) =>
                  Ref.update(hookCalls, (all) => [...all, botId]).pipe(
                    Effect.andThen(Effect.fail(new HookRejected())),
                  ),
              },
            );
            assert.lengthOf(yield* Ref.get(hookCalls), 2);
          }),
          { baseDir },
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
