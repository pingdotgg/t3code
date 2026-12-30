import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as DocumentText from "../provider/DocumentText.ts";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  BotId,
} from "@t3tools/contracts/baseSchemas";
import { managedPolicyDeniedMessage } from "@t3tools/contracts/managedPolicy";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpThreadListItem } from "@t3tools/contracts/orchestratorMcp";
import { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as McpSchema from "effect/ai/McpSchema";
import * as Schema from "effect/Schema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BotSafety from "../bots/BotSafety.ts";
import * as BotSecretRequests from "../bots/BotSecretRequests.ts";
import * as BotService from "../bots/BotService.ts";
import * as BotThreads from "../bots/BotThreads.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "T3 Code · Laptop" },
              })),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        readShellSnapshot: () =>
          real
            .readShellSnapshot()
            .pipe(
              Effect.map(
                Effect.flatMap((snapshot) =>
                  Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                    Effect.map((threads) => ({ ...snapshot, threads })),
                  ),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, "completed"),
              timedOut: false,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: {
                ...idleThreadProjection({
                  ...liveThreadShell(input.threadId!, {
                    runtimeMode: input.runtimeMode,
                    interactionMode: input.interactionMode,
                  }),
                  projectId: input.projectId,
                  title: input.title,
                  modelSelection: input.modelSelection ?? {
                    instanceId: ProviderInstanceId.make("codex"),
                    model: "gpt-5.4",
                  },
                }),
                runs:
                  input.initialMessage === undefined
                    ? []
                    : [
                        {
                          ...makeRun(input.threadId!, "running"),
                          userMessageId: input.initialMessage.messageId!,
                        },
                      ],
              },
              resumed: false,
            }),
          ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/pingdotgg/t3code.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "t3code",
        workspaceRoot: "/box/t3code",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, "running"),
      },
    ];
    yield* eventSink.write({ events });
  }),
).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(wrapBoxThreads(seen, linkSession)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(box, tools);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "T3 Code · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
        ];
      }),
    });
  }),
);

/**
 * TruCode: the laptop's bot threads and projects. `thread:bot-*` threads belong to a
 * personal bot (`thread:bot-team` to a team bot); `thread:bot-guest` is asked by a guest.
 * Of the laptop's projects, `bots/helper` is a bot brain under this environment's data dir.
 */
const seedLaptopBotFixtures = (baseDir: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      for (const [index, title] of ["code", "bots/helper"].entries()) {
        const projectId = ProjectId.make(`project:${title}`);
        const workspaceRoot = `${baseDir}/${title}`;
        yield* fs.makeDirectory(workspaceRoot, { recursive: true });
        yield* projectStore.apply({
          sequence: index + 1,
          eventId: EventId.make(`seed:laptop:project:${index}`),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: "2026-10-01T00:00:00.000Z",
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title,
            workspaceRoot,
            defaultModelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: "internal-default",
            },
            scripts: [],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
          },
        });
      }
      const eventSink = yield* EventSink.EventSinkV2;
      const shells = ["thread:bot-owner", "thread:bot-guest", "thread:bot-team"].map((id) =>
        liveThreadShell(ThreadId.make(id), { runtimeMode: "full-access" }),
      );
      yield* eventSink.write({
        events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
          const runId = RunId.make(`run:laptop-bot:${index}`);
          return [
            {
              id: EventId.make(`seed:laptop-bot:thread:${index}`),
              type: "thread.created",
              threadId: shell.id,
              occurredAt: DateTime.makeUnsafe(0),
              payload: idleThreadProjection(shell).thread,
            },
            {
              id: EventId.make(`seed:laptop-bot:run:${index}`),
              type: "run.created",
              threadId: shell.id,
              runId,
              occurredAt: DateTime.makeUnsafe(0),
              payload: { ...makeRun(shell.id, "running"), id: runId },
            },
          ];
        }),
      });
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

/* oxlint-disable t3code/no-mock-soup-in-tests -- TruCode bot fixtures: the bot services have no real test layers yet. */
const layerLaptopBotThreads = Layer.mock(BotThreads.BotThreads)({
  forThread: (id) =>
    Effect.succeed(
      id.startsWith("thread:bot-")
        ? {
            botId: BotId.make("bot-helper"),
            name: "Helper",
            brainPath: "/bots/helper",
            kind: id === "thread:bot-team" ? ("team" as const) : ("personal" as const),
            enabled: true,
            toolPolicy: { mcpServers: [], allow: ["*"], deny: [] },
            instructions: "",
            rulesRev: 0,
            runtimeMode: "approval-required" as const,
          }
        : undefined,
    ),
  askerForMessage: (id) =>
    Effect.succeed(
      id === "thread:bot-guest"
        ? { channel: "slack", id: "guest", displayName: "Guest" }
        : BotThreads.T3_OWNER_ASKER,
    ),
});
/* oxlint-enable t3code/no-mock-soup-in-tests */

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
  // Built first so the bot fixtures can place a brain project under its data dir.
  const config = yield* ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-peer-forwarding-laptop-",
  }).pipe(Layer.provide(NodeServices.layer), Layer.build);
  const baseDir = Context.get(config, ServerConfig.ServerConfig).baseDir;
  const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerHere = Layer.mergeAll(
    McpHttpServer.layerToolSearch,
    McpHttpServer.layerOrchestratorToolkit,
    McpHttpServer.layerProjectRegistration,
    McpHttpServer.layerThreadToolkit,
  ).pipe(
    Layer.provide(DocumentText.layer),
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(layerNamedProjectsRoot),
    // Merged so bot tests can call the laptop's own PeerForwarding directly.
    Layer.provideMerge(McpToolkitSupport.layerMcpToolkitSupport),
    Layer.provide(seedLaptopThreads),
    Layer.provide(seedLaptopBotFixtures(baseDir)),
    // Below the support layer, so forwarding and delegation see the bot threads too.
    Layer.provide(layerLaptopBotThreads),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(layerLaptopCore),
    Layer.provide(Layer.succeedContext(config)),
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.fresh,
  );
  const here = yield* Layer.build(layerHere);
  const server = Context.get(here, McpServer.McpServer);
  const scopeOf = (
    caller: string,
    capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: laptop.environmentId,
    requestNamespace: `provider-session:${caller}`,
    thread: {
      threadId: ThreadId.make(caller),
      providerSessionId: `provider-session:${caller}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities,
    issuedAt: 1,
  });
  const call = (
    caller: string,
    name: string,
    args: Record<string, unknown>,
    capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
  ) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(
          McpInvocationContext.McpInvocationContext,
          scopeOf(caller, capabilities),
        ),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  const callAsClient = (
    name: string,
    args: Record<string, unknown>,
    access: AuthMcpClientAccess = "read-only",
  ) =>
    server.callTool({ name, arguments: args }).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        ...scopeOf("outside-client"),
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "claude.ai", access },
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    forwarding: Context.get(here, PeerForwarding.PeerForwarding),
    scopeOf,
    peers: Context.get(linking, PeerMcpClient.PeerMcpClient),
    call,
    callAsClient,
  };
});

const setupLinked = (access: AuthMcpClientAccess = "auto") =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession);
    const a = yield* makeLaptop;
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

/* oxlint-disable t3code/no-mock-soup-in-tests -- TruCode bot fixtures: the bot services have no real test layers yet. */
it.effect("a writable link is private only for its assigned and currently signed-in owner", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop;
      yield* linkTo(a.links, b, "full-access");
      const list = a.call(
        "thread:bot-owner",
        "t3_environment_links",
        {},
        new Set(["bot", "orchestration"]),
      );
      expect((yield* list).structuredContent).toMatchObject({
        links: [{ privateForOwner: false }],
      });
      const projects = yield* a.call(
        "thread:bot-owner",
        "t3_project_list",
        {},
        new Set(["bot", "orchestration"]),
      );
      expect(projects.structuredContent).toMatchObject({
        projects: [{ title: "code", scripts: [], defaultModelSelection: null }],
      });
      for (const caller of ["thread:bot-guest", "thread:bot-team"]) {
        for (const [name, args] of [
          ["t3_environment_links", {}],
          ["t3_project_list", {}],
          ["orchestrator_capabilities", { environmentId: box.environmentId }],
        ] as const) {
          const denied = yield* a
            .call(caller, name, args, new Set(["bot", "orchestration"]))
            .pipe(Effect.result);
          expect(denied._tag === "Failure" || denied.success.isError).toBe(true);
        }
      }
      const current = yield* Ref.make("owner-1");
      const configured = list.pipe(
        Effect.provide(
          Layer.merge(
            ManagedPolicy.layerTest({
              schemaVersion: 1,
              organization: "Acme",
              privateBotEnvironment: { environmentId: box.environmentId, ownerPersonId: "owner-1" },
            }),
            Layer.mock(TeamRelay.TeamRelay)({
              call: () =>
                Ref.get(current).pipe(
                  Effect.map((personId) => ({
                    personId,
                    email: "owner@example.com",
                    displayName: "Owner",
                    orgRole: "member",
                  })),
                ),
            }),
          ),
        ),
      );
      const verified = yield* configured;
      expect(verified.structuredContent).toMatchObject({ links: [{ privateForOwner: true }] });
      expect(JSON.stringify(verified.structuredContent)).not.toContain("owner-1");
      yield* Ref.set(current, "owner-2");
      expect((yield* configured).structuredContent).toMatchObject({
        links: [{ privateForOwner: false }],
      });

      // Owner identity is also enforced on actual forwarded calls (reads, sends, interrupts),
      // blocking both account switches and sign-out before any bearer token leaves for the VM.
      const relayState = yield* Ref.make<
        { readonly kind: "signed_in"; readonly personId: string } | { readonly kind: "signed_out" }
      >({ kind: "signed_in", personId: "owner-1" });
      const ownershipLayer = Layer.merge(
        ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Acme",
          privateBotEnvironment: { environmentId: box.environmentId, ownerPersonId: "owner-1" },
        }),
        Layer.mock(TeamRelay.TeamRelay)({
          call: () =>
            Ref.get(relayState).pipe(
              Effect.flatMap((state) =>
                state.kind === "signed_out"
                  ? Effect.fail(
                      new TeamRelayError({ reason: "refused", status: 403, detail: "signed out" }),
                    )
                  : Effect.succeed({
                      personId: state.personId,
                      email: "owner@example.com",
                      displayName: "Owner",
                      orgRole: "member",
                    }),
              ),
            ),
        }),
      );
      const runWithOwnership = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(ownershipLayer));
      yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

      // Verified owner can discover and read on the private machine (bot), and act (non-bot).
      const verifiedList = yield* runWithOwnership(
        a.call(
          "thread:bot-owner",
          "t3_thread_list",
          { environmentId: box.environmentId, projectId: boxProject },
          new Set(["bot", "orchestration"]),
        ),
      );
      expect(verifiedList.isError).toBe(false);
      const verifiedSend = yield* runWithOwnership(
        a.call("thread:laptop-full", "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Run checks on private VM.",
          clientRequestId: "private-send-1",
        }),
      );
      expect(verifiedSend.isError).toBe(false);

      // Account switch and sign-out both refuse discovery and execution before touching the VM.
      for (const nextState of [
        { kind: "signed_in", personId: "owner-2" } as const,
        { kind: "signed_out" } as const,
      ]) {
        yield* Ref.set(relayState, nextState);
        yield* Ref.set(b.bearers, []);
        for (const [caller, tool, args, caps] of [
          [
            "thread:bot-owner",
            "t3_thread_list",
            { environmentId: box.environmentId, projectId: boxProject },
            new Set(["bot", "orchestration"] as const),
          ],
          [
            "thread:bot-owner",
            "t3_thread_read",
            { environmentId: box.environmentId, threadId: boxThread },
            new Set(["bot", "orchestration"] as const),
          ],
          [
            "thread:bot-owner",
            "t3_thread_interrupt",
            { environmentId: box.environmentId, threadId: boxThread, stop: true },
            new Set(["bot", "orchestration"] as const),
          ],
          [
            "thread:laptop-full",
            "t3_thread_send",
            {
              environmentId: box.environmentId,
              threadId: boxThread,
              message: "Should be rejected.",
              clientRequestId: `private-send-${nextState.kind}`,
            },
            undefined,
          ],
        ] as const) {
          const refused = yield* runWithOwnership(a.call(caller, tool, args, caps));
          const failure = failureOf(refused);
          expect(failure, `${nextState.kind}:${tool}`).toMatchObject({
            code: "capability_denied",
          });
          expect(failure.message).toContain("Unable to verify the owner of this private machine");
          expect(failure.message).not.toContain("owner-1");
        }
        expect(yield* Ref.get(b.bearers)).toEqual([]);
      }
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
/* oxlint-enable t3code/no-mock-soup-in-tests */

it.effect("the links list says the machine it runs on is left out, not unlinked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a } = yield* setupLinked("full-access");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [{ environmentId: box.environmentId }],
        notListed: expect.stringMatching(/\b(this|current|own) (machine|environment)\b/i),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "t3_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "t3_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [
          {
            threadId: boxThread,
            runtimeMode: "auto",
            link: `t3-thread://v2/${box.environmentId}/${boxThread}`,
            settledAt: null,
            snoozedUntil: null,
          },
        ],
      });
      const projects = yield* a.call("thread:laptop-full", "t3_project_list", {
        environmentId: box.environmentId,
      });
      expect(projects.structuredContent).toEqual({
        projects: [{ id: boxProject, title: "t3code", workspaceRoot: "/box/t3code" }],
        nextCursor: null,
      });
      expect(JSON.stringify(threads.structuredContent)).not.toMatch(
        /"(latestRunId|settled|snoozed|pinned)"/,
      );

      // An older version there or here refuses a row without every field, so the link carries them.
      const overLink = <S extends Schema.Decoder<unknown>>(tool: string, success: S) =>
        a.peers.call({
          environmentId: box.environmentId,
          tool,
          arguments: tool === "t3_thread_list" ? { projectId: boxProject } : {},
          limits: { runtimeMode: "auto", interactionMode: "default" },
          success,
        });
      const full = yield* overLink(
        "t3_thread_list",
        Schema.Struct({ threads: Schema.Array(OrchestratorMcpThreadListItem) }),
      );
      expect(full.threads).toMatchObject([{ threadId: boxThread, snoozed: false, pinned: false }]);
      yield* overLink("t3_project_list", Schema.Struct({ projects: Schema.Array(Project) }));

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
        receiverLabel: "Box",
      });

      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "t3_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "t3_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "t3_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "t3_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);
      expect(first.structuredContent).not.toHaveProperty("next");

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);

      // An outside client here has no thread to wake, so it is told how to follow the run there.
      const outside = yield* a.callAsClient(
        "t3_thread_launch",
        {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
        },
        "full-access",
      );
      const { threadId, runId, next } = outside.structuredContent as Record<string, string>;
      expect(next).toContain(
        JSON.stringify({
          environmentId: box.environmentId,
          threadId,
          runId,
          untilDelegatedWorkSettled: true,
        }),
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "pingdotgg/t3code", destinationPath: "/home/box/t3code" };
      const register = { title: "t3code", workspaceRoot: "/home/box/t3code" };

      const cloned = yield* a.call("thread:laptop-full", "t3_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "t3_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["t3_project_clone", clone],
        ["t3_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "t3_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("t3_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);
      // The link carries the full result, which an older version needs; the agent here gets it short.
      const item = {
        environmentId: box.environmentId,
        threadId: boxThread,
        itemId: "turn-item:box",
      };
      const itemRead = yield* a.call("thread:laptop-full", "t3_thread_read", item);
      expect(itemRead.structuredContent).toMatchObject({
        thread: { threadId: boxThread, title: expect.any(String), link: expect.any(String) },
      });
      expect(JSON.stringify(itemRead.structuredContent)).not.toContain('"runtimeMode"');
      const clientItemRead = yield* a.callAsClient("t3_thread_read", item);
      expect(clientItemRead.structuredContent).toMatchObject({ thread: { runtimeMode: "auto" } });

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "t3_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "t3_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["t3_environment_links", {}],
        ["t3_project_list", { environmentId: box.environmentId }],
        ["t3_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["t3_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "t3_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "t3_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["t3_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "t3_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "t3_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/* oxlint-disable t3code/no-mock-soup-in-tests -- TruCode bot fixtures: the bot services have no real test layers yet. */
it.effect(
  "enforces effective bot.runtimeMode and managed ceiling on forwarded calls while preserving ordinary threads",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const a = yield* makeLaptop;
        yield* linkTo(a.links, b, "full-access");
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
        const botCaps = new Set<McpInvocationContext.McpCapability>(["bot", "orchestration"]);
        const botScope = a.scopeOf("thread:bot-owner", botCaps);

        // Bot thread shell is full-access, but bot.runtimeMode is approval-required.
        // Forwarded launch without runtimeMode inherits the narrowed T3-Mode-Limit header.
        const botLaunch = yield* a.forwarding.call(
          botScope,
          ProjectToolkit.tools.t3_thread_launch,
          box.environmentId,
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Bot launch",
            modelSelection: codex,
            message: "Run checks.",
            clientRequestId: "bot-mode-1",
          },
        );
        expect(botLaunch.projectId).toBe(boxProject);
        expect((yield* Ref.get(seen)).launches.at(-1)).toMatchObject({
          runtimeMode: "approval-required",
          interactionMode: "default",
        });

        // Requesting a runtimeMode above bot.runtimeMode is refused locally before contacting box.
        yield* Ref.set(b.bearers, []);
        const botEscalated = yield* a.forwarding
          .call(botScope, ProjectToolkit.tools.t3_thread_launch, box.environmentId, {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Bot escalate",
            modelSelection: codex,
            runtimeMode: "auto",
            message: "Should fail.",
            clientRequestId: "bot-mode-2",
          })
          .pipe(Effect.flip);
        expect(botEscalated).toMatchObject({ code: "runtime_mode_escalation_denied" });
        expect(yield* Ref.get(b.bearers)).toEqual([]);

        // Forwarding an interrupt to an auto thread on box is rejected because T3-Mode-Limit is approval-required.
        const botInterruptAbove = yield* a.call(
          "thread:bot-owner",
          "t3_thread_interrupt",
          {
            environmentId: box.environmentId,
            threadId: boxThread,
          },
          botCaps,
        );
        expect(failureOf(botInterruptAbove)).toMatchObject({
          code: "runtime_mode_escalation_denied",
        });

        // Ordinary full-access thread without a managed ceiling still launches in full-access.
        const plainLaunch = yield* a.call("thread:laptop-full", "t3_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Plain launch",
          modelSelection: codex,
          message: "Ordinary run.",
          clientRequestId: "plain-mode-1",
        });
        expect(plainLaunch.isError).toBe(false);
        expect((yield* Ref.get(seen)).launches.at(-1)).toMatchObject({
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        // Managed ceiling caps forwarded T3-Mode-Limit and rejects explicit escalation.
        const ceilingLayer = ManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Acme",
          limits: { maxRuntimeMode: "auto" },
        });
        const cappedLaunch = yield* a
          .call("thread:laptop-full", "t3_thread_launch", {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Capped launch",
            modelSelection: codex,
            message: "Capped run.",
            clientRequestId: "plain-mode-2",
          })
          .pipe(Effect.provide(ceilingLayer));
        expect(cappedLaunch.isError).toBe(false);
        expect((yield* Ref.get(seen)).launches.at(-1)).toMatchObject({
          runtimeMode: "auto",
          interactionMode: "default",
        });

        yield* Ref.set(b.bearers, []);
        const cappedEscalation = yield* a
          .call("thread:laptop-full", "t3_thread_launch", {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Capped escalate",
            modelSelection: codex,
            runtimeMode: "full-access",
            message: "Should fail.",
            clientRequestId: "plain-mode-3",
          })
          .pipe(Effect.provide(ceilingLayer));
        expect(failureOf(cappedEscalation)).toMatchObject({
          code: "runtime_mode_escalation_denied",
        });
        expect(yield* Ref.get(b.bearers)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "authoritatively filters remote custom brain roots and consolidates t3_environment_links whoami",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const validProjectId = ProjectId.make("project:box-valid");
        const customBotsRootId = ProjectId.make("project:box-custom-bots");
        const customBrainChildId = ProjectId.make("project:box-custom-child");
        const builtinBrainId = ProjectId.make("project:box-builtin-brain");
        const archivedId = ProjectId.make("project:box-archived");
        const deletedId = ProjectId.make("project:box-deleted");
        const makeRemoteProject = (
          id: ProjectId,
          title: string,
          workspaceRoot: string,
          extra: Partial<Project> = {},
        ): Project => ({
          id,
          title,
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-10-18T00:00:00.000Z",
          updatedAt: "2026-10-18T00:00:00.000Z",
          deletedAt: null,
          ...extra,
        });
        const remoteProjects: ReadonlyArray<Project> = [
          makeRemoteProject(validProjectId, "Valid App", "/srv/code"),
          makeRemoteProject(customBotsRootId, "Bots", "/custom/peer-data/bots"),
          makeRemoteProject(customBrainChildId, "VM Bot", "/custom/peer-data/bots/vm-bot-12345678"),
          makeRemoteProject(builtinBrainId, "Builtin Brain", "/Users/owner/.trucode/bots/other"),
          makeRemoteProject(archivedId, "Archived App", "/srv/archived", {
            archivedAt: "2026-10-19T00:00:00.000Z",
          }),
        ];

        // The box's real orchestration stack, with a project list that holds custom brain
        // roots and one remote bot whose brain lives under them.
        const layerCustomConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-peer-custom-brain-",
        }).pipe(Layer.provide(NodeServices.layer));
        const layerCustomCore = layerOrchestrationCore("peer-custom-brain-box").pipe(
          Layer.provideMerge(
            ServerSecretStore.layer.pipe(
              Layer.provideMerge(layerCustomConfig),
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerCustomSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
          Layer.provideMerge(seedBoxState),
          Layer.provide(
            PeerMcpClient.layer.pipe(
              Layer.provideMerge(PeerLinks.layer),
              Layer.provide(FetchHttpClient.layer),
            ),
          ),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(box.environmentId),
              getDescriptor: Effect.succeed(box),
            }),
          ),
          Layer.provide(FetchHttpClient.layer),
        );
        const layerCustomProjects = Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, (real) =>
            ProjectService.ProjectService.of({
              ...real,
              listPage: () => Effect.succeed({ projects: [...remoteProjects], nextCursor: null }),
              getById: (id) =>
                Effect.succeed(
                  Option.fromNullishOr(remoteProjects.find((project) => project.id === id)),
                ),
            }),
          ),
        );
        const layerCustomBots = Layer.mergeAll(
          Layer.mock(BotService.BotService)({
            list: () =>
              Effect.succeed({
                bots: [
                  {
                    id: BotId.make("bot-remote"),
                    name: "VM Bot",
                    kind: "personal" as const,
                    owner: "owner",
                    instructions: "Remote bot",
                    rulesRev: 1,
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-5",
                    },
                    runtimeMode: "approval-required" as const,
                    projectId: customBotsRootId,
                    workspaceStrategy: {
                      type: "existing_worktree" as const,
                      worktreePath: "/custom/peer-data/bots/vm-bot-12345678",
                    },
                    brainPath: "/custom/peer-data/bots/vm-bot-12345678",
                    toolPolicy: { mcpServers: [], allow: ["*"], deny: [] },
                    wake: { mentions: true, directMessages: true, routines: false },
                    enabled: true,
                    createdAt: "2026-10-18T00:00:00.000Z",
                    updatedAt: "2026-10-18T00:00:00.000Z",
                  },
                ],
              }),
          }),
          Layer.mock(BotThreads.BotThreads)({
            forThread: () => Effect.undefined,
          }),
          Layer.mock(BotSafety.BotSafety)({}),
          Layer.mock(BotSecretRequests.BotSecretRequests)({}),
        );
        const layerCustomProviders = Layer.mergeAll(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([
              {
                instanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                installed: true,
                version: "test",
                status: "ready" as const,
                auth: { status: "authenticated" as const },
                checkedAt: "2026-10-18T00:00:00.000Z",
                models: [
                  {
                    slug: "gpt-5",
                    name: "GPT-5",
                    isCustom: false,
                    capabilities: null,
                  },
                ],
                slashCommands: [],
                skills: [],
              },
            ]),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
            list: () => Effect.succeed([ProviderInstanceId.make("codex")]),
          }),
        );
        const customBox = yield* servePeer(
          box,
          Layer.mergeAll(
            McpHttpServer.layerOrchestratorToolkit,
            McpHttpServer.layerProjectRegistration,
            McpHttpServer.layerThreadToolkit,
            McpHttpServer.layerBotFleetToolkit,
          ).pipe(
            Layer.provide(DocumentText.layer),
            Layer.provide(layerCustomBots),
            Layer.provide(layerCustomProviders),
            Layer.provide(ServerSettings.layerTest({ botsEnabled: true })),
            Layer.provide(wrapBoxThreads(seen, linkSession)),
            Layer.provide(wrapBoxLaunches(seen)),
            Layer.provide(layerCustomProjects),
            Layer.provide(layerNamedProjectsRoot),
            Layer.provide(layerCustomSupport),
            Layer.provide(layerCustomCore),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        );
        yield* customBox.settings.updateSettings({ botsEnabled: true });

        const a = yield* makeLaptop;
        yield* linkTo(a.links, customBox, "full-access");
        yield* Ref.set(linkSession, (yield* customBox.linkedSessions)[0]!.sessionId);

        const botCaps = new Set<McpInvocationContext.McpCapability>(["bot", "orchestration"]);

        // Single whoami per t3_environment_links call with consistent privateForOwner + blockers.
        const whoamiCalls = yield* Ref.make(0);
        const currentOwner = yield* Ref.make("owner-1");
        const ownershipLayer = Layer.merge(
          ManagedPolicy.layerTest({
            schemaVersion: 1,
            organization: "Acme",
            privateBotEnvironment: {
              environmentId: box.environmentId,
              ownerPersonId: "owner-1",
            },
          }),
          Layer.mock(TeamRelay.TeamRelay)({
            call: () =>
              Ref.update(whoamiCalls, (count) => count + 1).pipe(
                Effect.andThen(Ref.get(currentOwner)),
                Effect.map((personId) => ({
                  personId,
                  email: "owner@example.com",
                  displayName: "Owner",
                  orgRole: "member",
                })),
              ),
          }),
        );

        const linksVerified = yield* a
          .call("thread:bot-owner", "t3_environment_links", {}, botCaps)
          .pipe(Effect.provide(ownershipLayer));
        expect(yield* Ref.get(whoamiCalls)).toBe(1);
        expect(linksVerified.structuredContent).toMatchObject({
          links: [{ environmentId: box.environmentId, privateForOwner: true, canDelegate: true }],
        });

        yield* Ref.set(whoamiCalls, 0);
        yield* Ref.set(currentOwner, "owner-2");
        const linksMismatch = yield* a
          .call("thread:bot-owner", "t3_environment_links", {}, botCaps)
          .pipe(Effect.provide(ownershipLayer));
        expect(yield* Ref.get(whoamiCalls)).toBe(1);
        expect(linksMismatch.structuredContent).toMatchObject({
          links: [
            {
              environmentId: box.environmentId,
              privateForOwner: false,
              canDelegate: false,
              delegationBlockers: [expect.stringContaining("Unable to verify the owner")],
            },
          ],
        });

        yield* Ref.set(currentOwner, "owner-1");

        // Bot listing hides custom brain root, custom brain child, builtin brain, and archived projects.
        const listedForBot = yield* a
          .call(
            "thread:bot-owner",
            "t3_project_list",
            { environmentId: box.environmentId },
            botCaps,
          )
          .pipe(Effect.provide(ownershipLayer));
        expect(listedForBot.isError).toBe(false);
        expect(listedForBot.structuredContent).toMatchObject({
          projects: [{ id: validProjectId, title: "Valid App" }],
        });
        expect(
          (listedForBot.structuredContent as { readonly projects: ReadonlyArray<unknown> })
            .projects,
        ).toHaveLength(1);

        // Bot reads, capabilities, and launches reject custom brain roots, builtin brains, archived, and deleted projects.
        for (const [projectId, expectedLaunchCode] of [
          [customBotsRootId, "capability_denied"],
          [customBrainChildId, "capability_denied"],
          [builtinBrainId, "capability_denied"],
          [archivedId, "invalid_request"],
          [deletedId, "invalid_request"],
        ] as const) {
          const readBlocked = yield* a
            .call(
              "thread:bot-owner",
              "t3_project_read",
              { environmentId: box.environmentId, projectId },
              botCaps,
            )
            .pipe(Effect.provide(ownershipLayer));
          expect(failureOf(readBlocked), `read:${projectId}`).toMatchObject({
            code: "invalid_request",
          });

          const capsBlocked = yield* a
            .call(
              "thread:bot-owner",
              "orchestrator_capabilities",
              { environmentId: box.environmentId, projectId },
              botCaps,
            )
            .pipe(Effect.provide(ownershipLayer));
          expect(failureOf(capsBlocked), `caps:${projectId}`).toMatchObject({
            code: expectedLaunchCode,
          });

          const launchBlocked = yield* a.forwarding
            .call(
              a.scopeOf("thread:bot-owner", botCaps),
              ProjectToolkit.tools.t3_thread_launch,
              box.environmentId,
              {
                environmentId: box.environmentId,
                projectId,
                title: "Blocked",
                modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
                message: "Should not run.",
              },
            )
            .pipe(Effect.provide(ownershipLayer), Effect.flip);
          expect(launchBlocked, `launch:${projectId}`).toMatchObject({
            code: expectedLaunchCode,
          });
        }
        expect((yield* Ref.get(seen)).launches).toEqual([]);

        // Ordinary thread still lists all remote projects unchanged.
        const listedForPlain = yield* a.call("thread:laptop-full", "t3_project_list", {
          environmentId: box.environmentId,
        });
        expect(listedForPlain.isError).toBe(false);
        expect(
          (listedForPlain.structuredContent as { readonly projects: ReadonlyArray<unknown> })
            .projects,
        ).toHaveLength(remoteProjects.length);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
/* oxlint-enable t3code/no-mock-soup-in-tests */
