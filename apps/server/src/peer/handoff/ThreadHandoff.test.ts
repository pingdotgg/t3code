import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  GitRefName,
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  MessageId,
  PlanId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  linkOriginIsFenced,
  OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { isThreadMoveMessage, OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { PullRequestCheck } from "@t3tools/contracts/pullRequest";
import { CALM_HOST_PRESSURE } from "@t3tools/contracts/resourceTelemetry";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Clock from "effect/Clock";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as NativeAppIconResolver from "../../assets/NativeAppIconResolver.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSignInNotices from "../../mcp/McpSignInNotices.ts";
import * as McpSignIn from "../../mcpApps/McpSignIn.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { evaluatePullRequestWatch } from "../../orchestration-v2/pullRequestWatch.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import { awaitThreadClosings, threadClosings } from "../../../testkit/threadClosings.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as SourceControlDrivers from "../../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import {
  layerThreadWorktreeRestore,
  ThreadWorktreeRestore,
} from "../../workspace/restoreMissingWorktree.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as WorkspacePreviewRevisions from "../../assets/WorkspacePreviewRevisions.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as RemoteDelegation from "../RemoteDelegation.ts";
import * as DelegatedWork from "./DelegatedWork.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

/** A machine of fixed size and use, so the load of the one running the tests decides nothing. */
const layerHost = (cpuUtilization: number) =>
  Layer.succeed(
    HostResources.HostResources,
    HostResources.HostResources.of({
      read: Effect.map(DateTime.now, (now) => ({
        sampledAt: DateTime.toEpochMillis(now),
        cpuCount: 8,
        cpuUtilization,
        totalMemoryBytes: 16e9,
        availableMemoryBytes: 8e9,
      })),
      pressure: Stream.never,
      readPressure: Effect.succeed(CALM_HOST_PRESSURE),
    }),
  );

const codexProvider: ServerProvider = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-01T00:00:00.000Z",
  models: [
    { slug: modelSelection.model, name: modelSelection.model, isCustom: false, capabilities: null },
  ],
  slashCommands: [],
  skills: [],
};

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoff.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** An origin and the laptop's and the box's clones of it. */
const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  yield* git(root, ["clone", "--quiet", origin, boxRepo]);
  // A local remote names no repository to match on, so each clone knows the origin by a
  // forge address that git rewrites to the local one.
  const forgeUrl = "https://github.com/acme/handoff-app.git";
  for (const repo of [laptopRepo, boxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, laptopRepo, boxRepo, origin, forgeUrl };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  // Blank, as a cold enrichment cache leaves it: both sides resolve the
  // clones' shared origin themselves.
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

/** Seeds `projects` into the environment's real ProjectStore so ProjectService resolves them. */
const seedProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* Effect.forEach(projects, (project, index) =>
        store.apply({
          sequence: index + 1,
          eventId: EventId.make(`seed-project:${project.id}`),
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: project.defaultModelSelection,
            scripts: project.scripts,
            ...(project.trackedFolders === undefined
              ? {}
              : { trackedFolders: project.trackedFolders }),
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        }),
      );
      yield* Effect.forEach(
        projects.filter((project) => project.archivedAt != null),
        (project, index) =>
          store.apply({
            sequence: projects.length + index + 1,
            eventId: EventId.make(`archive-project:${project.id}`),
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt: project.updatedAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.meta-updated",
            payload: {
              projectId: project.id,
              archivedAt: project.archivedAt,
              updatedAt: project.updatedAt,
            },
          }),
      );
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

/** What each test runs on: a test HTTP server, git, and Node. */
const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real orchestrator on an in-memory database, with a capturing provider. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(captured, {
        response: `${name} replied.`,
        modelSelection,
        ...(holdTurn === undefined ? {} : { holdTurn }),
      }),
    ),
    { databaseLayer: layerDatabase },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/** The snapshot storage cleanup compares a delegated checkout with. */
const copiedEdits = (checkout: string) =>
  git(checkout, ["branch", "--show-current"]).pipe(
    Effect.flatMap((branch) =>
      git(checkout, ["config", HandoffGit.copiedEditsConfigKey(branch.trim())]),
    ),
    Effect.map((copied) => copied.split(" ")[0]!),
  );

/** The box: its real tools on a real /mcp, with uploads, on its own repo. */
const serveBox = (
  boxRepo: string,
  stateDir: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  projects: ReadonlyArray<Project> = [projectAt("project:box", boxRepo)],
  descriptor = box,
  holdTurn?: Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(layerOrchestration("box", boxRepo, captured, holdTurn)),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      // Not merged out: uploads are signed, stored and read with the served peer's own.
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedProjects(projects)),
      Layer.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
      McpHttpServer.layerEnvironmentToolkit.pipe(
        Layer.provide(McpSignIn.layer),
        Layer.provide(McpSignInNotices.layer),
        Layer.provide(McpProviderSessions.layer),
      ),
    ).pipe(
      Layer.provide(layerHost(0.1)),
      Layer.provide(ProviderRegistryMock.layer([codexProvider])),
      Layer.provide(
        ProviderAdapterRegistry.layerSingle(
          makeCapturingCodexAdapter(captured, { response: "", modelSelection }),
        ),
      ),
      Layer.provide(
        DelegatedWork.layer.pipe(
          Layer.provide(PeerForwarding.layer),
          Layer.provide(layerBoxPeerLinks),
          Layer.provide(layerBoxEnv),
          Layer.provide(FetchHttpClient.layer),
          Layer.provideMerge(HandoffImport.layer),
          Layer.provide(HandoffGit.layer),
        ),
      ),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    // The download route names these for assets other than attachments.
    const downloadSupport = yield* layerBoxSupport.pipe(
      Layer.provide(layerCore),
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.build,
    );
    const served = yield* servePeer(
      descriptor,
      tools,
      Layer.merge(ServerHttp.layerAttachmentUploadRoute, ServerHttp.layerAssetRoute),
    ).pipe(
      Effect.provide(
        // Request handlers take their services from here, so it holds no second copy of the tools'.
        Layer.mergeAll(
          layerCore,
          layerUploads,
          Layer.merge(NativeAppIconResolver.layer, WorkspacePreviewRevisions.layer).pipe(
            Layer.provide(layerCore),
            Layer.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
            Layer.provide(NodeServices.layer),
          ),
          Layer.succeedContext(
            Context.pick(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              SourceControlDrivers.SourceControlDrivers,
              WorkspacePaths.WorkspacePaths,
            )(downloadSupport),
          ),
        ),
      ),
    );
    return {
      ...served,
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      /** The settings its MCP tool handlers read. */
      toolSettings: served.settings,
    };
  });

/** The laptop: a real orchestrator with a thread mid-conversation, linked to the box. */
const makeLaptop = (
  laptopRepo: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  lostReplies?: Ref.Ref<number>,
  pauseFirstPack?: Effect.Effect<void>,
  laptopProjects: ReadonlyArray<Project> = [projectAt("project:laptop", laptopRepo)],
  taskFolder?: TaskFolder,
  // Runs after each settle reads a thread's turns, before it acts on them.
  afterSettleReadsTurns?: Effect.Effect<void>,
  // Completed once a mid-turn move watches the turn's tool calls.
  watching?: Deferred.Deferred<void>,
  // Completed once the box registered a project for the laptop.
  projectBrought?: Deferred.Deferred<void>,
  // An import argument the box is too old to know.
  unknownThere?: string,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const path = yield* Path.Path;
    const core = yield* layerOrchestration("laptop", laptopRepo, captured, holdTurn).pipe(
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(
              process.cwd(),
              path.join(path.dirname(laptopRepo), "laptop-state"),
            ),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const forwarding =
      lostReplies === undefined && projectBrought === undefined && unknownThere === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const peer = yield* PeerForwarding.PeerForwarding;
              return PeerForwarding.PeerForwarding.of({
                ...peer,
                call: (scope, tool, environmentId, input) =>
                  (tool.name === "t3_thread_import" &&
                  unknownThere !== undefined &&
                  Object.hasOwn(input as object, unknownThere)
                    ? Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: `Invalid parameters for tool 't3_thread_import': Unknown argument "${unknownThere}". Accepted arguments: source, title.`,
                        }),
                      )
                    : peer.call(scope, tool, environmentId, input)
                  ).pipe(
                    Effect.tap(() =>
                      projectBrought !== undefined && tool.name === "t3_project_create"
                        ? Deferred.succeed(projectBrought, undefined)
                        : Effect.void,
                    ),
                    Effect.result,
                    Effect.tap(() =>
                      lostReplies !== undefined &&
                      (tool.name === "t3_thread_import" || tool.name === "t3_thread_launch")
                        ? Ref.getAndUpdate(lostReplies, (count) => Math.max(0, count - 1)).pipe(
                            Effect.flatMap((count) =>
                              count > 0
                                ? Effect.fail(
                                    new OrchestratorMcpFailure({
                                      code: "orchestration_error",
                                      message: "The linked environment stopped answering.",
                                    }),
                                  )
                                : Effect.void,
                            ),
                          )
                        : Effect.void,
                    ),
                    Effect.flatMap(Effect.fromResult),
                  ),
              });
            }),
          ).pipe(Layer.provide(PeerForwarding.layer));
    const handoffGit =
      pauseFirstPack === undefined
        ? HandoffGit.layer
        : Layer.effect(
            HandoffGit.HandoffGit,
            Effect.gen(function* () {
              const git = yield* HandoffGit.HandoffGit;
              const first = yield* Ref.make(true);
              return HandoffGit.HandoffGit.of({
                ...git,
                pack: (input) =>
                  Ref.getAndSet(first, false).pipe(
                    Effect.flatMap((pause) => (pause ? pauseFirstPack : Effect.void)),
                    Effect.andThen(git.pack(input)),
                  ),
              });
            }),
          ).pipe(Layer.provide(HandoffGit.layer));
    const threadsHere =
      afterSettleReadsTurns === undefined && watching === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                getThreadRecords: (id, kinds, options) => {
                  const read: ReadonlyArray<string> = kinds;
                  return threads
                    .getThreadRecords(id, kinds, options)
                    .pipe(
                      Effect.tap(() =>
                        read.includes("runs") && read.includes("messages")
                          ? (afterSettleReadsTurns ?? Effect.void)
                          : watching !== undefined && read.includes("providerThreads")
                            ? Deferred.succeed(watching, undefined)
                            : Effect.void,
                      ),
                    );
                },
              });
            }),
          ).pipe(Layer.provide(Layer.succeedContext(core)));
    const layerTaskFolders =
      taskFolder === undefined
        ? Layer.empty
        : Layer.effect(
            TaskFolders.TaskFolders,
            Effect.map(TaskFolders.TaskFolders, (real) =>
              TaskFolders.TaskFolders.of({
                ...real,
                find: (target) =>
                  Effect.succeed(target.startsWith(taskFolder.root) ? taskFolder : null),
              }),
            ),
          );
    const layerHere = Layer.merge(
      ThreadHandoff.layer,
      RemoteDelegation.layer.pipe(
        Layer.provide(DelegatedWork.layer),
        Layer.provide(HandoffImport.layer),
        Layer.provide(AssetSigner.layer),
        Layer.provide(layerHost(0.9)),
      ),
    ).pipe(
      Layer.provideMerge(forwarding),
      Layer.provide(handoffGit),
      Layer.provide(layerTaskFolders),
      // As the real service does for a worktree storage cleanup removed: add it back on its branch.
      Layer.provide(
        Layer.effect(
          ThreadWorktreeRestore,
          Effect.gen(function* () {
            const real = yield* ThreadWorktreeRestore;
            const processes = yield* VcsProcess.VcsProcess;
            return ThreadWorktreeRestore.of({
              ...real,
              restore: ({ worktreePath, branch }) =>
                worktreePath === null || branch === null
                  ? Effect.void
                  : fileSystem.exists(worktreePath).pipe(
                      Effect.flatMap((exists) =>
                        exists
                          ? Effect.void
                          : git(laptopRepo, ["worktree", "add", "--quiet", worktreePath, branch]),
                      ),
                      Effect.provideService(VcsProcess.VcsProcess, processes),
                      Effect.orDie,
                      Effect.asVoid,
                    ),
            });
          }),
        ).pipe(Layer.provide(layerThreadWorktreeRestore)),
      ),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(seedProjects(laptopProjects)),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(threadsHere),
      Layer.provide(Layer.succeedContext(core)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      // Uploads go to the box's own address, not the test server's.
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      /** The settings its handoff service reads. */
      settings: Context.get(linking, ServerSettings.ServerSettingsService),
      sink: Context.get(core, EventSink.EventSinkV2),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
      delegation: Context.get(here, RemoteDelegation.RemoteDelegation),
      forwarding: Context.get(here, PeerForwarding.PeerForwarding),
      config: Context.get(core, ServerConfig.ServerConfig),
    };
  });

const threadId = ThreadId.make("thread:laptop-login");

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const createThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  id = threadId,
  options: { readonly autoPlaced?: boolean; readonly branch?: string } = {},
) =>
  laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${id}`),
    threadId: id,
    projectId: ProjectId.make("project:laptop"),
    title: "Flaky login test",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: options.branch ?? null,
    worktreePath: laptopRepo,
    ...(options.autoPlaced === true ? { autoPlaced: true } : {}),
  });

const seedThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  options: { readonly autoPlaced?: boolean; readonly branch?: string } = {},
) =>
  Effect.gen(function* () {
    yield* createThread(laptopEnv, laptopRepo, threadId, options);
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-login"),
      threadId,
      messageId: MessageId.make("message:laptop-login:1"),
      text: "LAPTOP_QUESTION: why does the login test flake?",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* idle(laptopEnv.orchestrator, threadId);
  });

/** The thread's projection once `done` holds, read after each of its events. */
const until = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

/** Settles a move as it would once the wait after its work ended has run out. */
const settleAfterGrace = (handoff: ThreadHandoff.ThreadHandoff["Service"], id: ThreadId) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const later = 11_000;
    yield* handoff.settle(id).pipe(
      Effect.provideService(Clock.Clock, {
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + later,
        currentTimeMillis: Effect.map(clock.currentTimeMillis, (millis) => millis + later),
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe() + BigInt(later) * 1_000_000n,
        currentTimeNanos: Effect.map(
          clock.currentTimeNanos,
          (nanos) => nanos + BigInt(later) * 1_000_000n,
        ),
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        sleep: (duration) => clock.sleep(duration),
      }),
    );
  });

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

it.live("picks the active clone of the fork over its upstream and an archived clone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
      const oldRepo = path.join(root, "old");
      yield* git(root, ["clone", "--quiet", origin, oldRepo]);
      yield* git(oldRepo, ["remote", "set-url", "origin", forgeUrl]);
      const upstream = path.join(root, "upstream");
      const upstreamUrl = "https://github.com/company/handoff-app.git";
      yield* git(laptopRepo, ["remote", "add", "upstream", upstreamUrl]);
      yield* git(root, ["clone", "--quiet", origin, upstream]);
      yield* git(upstream, ["remote", "set-url", "origin", upstreamUrl]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const active = projectAt("project:box", boxRepo);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:upstream", upstream),
        active,
        { ...projectAt("project:old", oldRepo), title: "old", archivedAt: active.updatedAt },
      ]);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);

      expect((yield* a.handoff.options(threadId)).options).toMatchObject([
        { environmentId: box.environmentId, projectId: active.id, reason: null },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        Deferred.succeed(packaging, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { lost: 0, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (checkout removed: $checkoutRemoved)",
  ({ lost, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
        const dropped = yield* Ref.make(lost);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, undefined, dropped);
        yield* linkTo(a.links, b, "full-access");
        // Auto machine selection put it on the laptop.
        yield* seedThread(a, laptopRepo, { autoPlaced: true });
        // The turn's progress note, then its reply.
        const seeded = yield* a.orchestrator.getThreadProjection(threadId);
        const replied = seeded.turnItems.find((item) => item.type === "assistant_message")!;
        const agentMessage = (key: string, text: string, offset: number) => ({
          type: "turn-item.updated" as const,
          threadId,
          id: EventId.make(`event:laptop-login:${key}`),
          runId: replied.runId!,
          occurredAt: replied.updatedAt,
          payload: {
            ...replied,
            id: TurnItemId.make(`turn-item:laptop-login:${key}`),
            messageId: MessageId.make(`message:laptop-login:${key}`),
            nativeItemRef: null,
            ordinal: replied.ordinal + offset,
            text,
          },
        });
        yield* a.sink.write({
          events: [
            agentMessage("progress", "PROGRESS_NOTE: reading the login test", 1),
            agentMessage("reply", "LAPTOP_REPLY: the test races the session cookie", 2),
          ],
        });
        yield* a.orchestrator.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("command:pin:laptop-login"),
          threadId,
          orderKey: "gm",
        });
        const reviewComment = {
          version: 1,
          kind: "review-comment",
          contextId: ComposerContextId.make("comment"),
          label: "cart.js L2",
          sectionId: "section",
          sectionTitle: "Changes",
          filePath: "cart.js",
          startIndex: 1,
          endIndex: 1,
          rangeLabel: "L2",
          text: "Rename this to grandTotal73.",
          diff: "+const total = 0;".padEnd(30_000),
        } as const;
        const context = { version: 1 as const, records: [reviewComment] };
        const written = yield* a.orchestrator.getThreadProjection(threadId);
        const asked = written.turnItems.find((item) => item.type === "user_message")!;
        const lastOrdinal = Math.max(...written.turnItems.map((item) => item.ordinal));
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            // More text than a move carries; what is left over is smaller than the comment.
            ...(lost === 0
              ? Array.from({ length: 220 }, () => ({ text: "OLD_HISTORY ".padEnd(20_000, "a") }))
              : []),
            {
              text: "Fix [cart.js L2](t3-context://v1/review-comment/comment)",
              context,
            },
            ...(lost === 0
              ? [
                  {
                    text: "OVERSIZED_CONTEXT",
                    context: {
                      version: 1 as const,
                      records: Array.from({ length: 64 }, (_, index) => ({
                        version: 1 as const,
                        kind: "terminal" as const,
                        contextId: ComposerContextId.make(`terminal-${index}`),
                        label: "Terminal",
                        terminalId: "terminal",
                        terminalLabel: "Terminal",
                        lineStart: 1,
                        lineEnd: 1,
                        text: "x".repeat(64_000),
                      })),
                    },
                  },
                ]
              : []),
          ].map((message, index) => ({
            type: "turn-item.updated" as const,
            id: EventId.make(`event:context:${index}`),
            threadId,
            occurredAt: now,
            payload: {
              ...asked,
              ...message,
              id: TurnItemId.make(`turn-item:context:${index}`),
              messageId: MessageId.make(`message:context:${index}`),
              ordinal: lastOrdinal + index + 1,
            },
          })),
        });
        const { pinnedAt } = (yield* a.orchestrator.getThreadProjection(threadId)).thread;

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        // The box's copy is a fork checkout: `upstream` keys its repository, `origin` still
        // names the laptop's.
        yield* git(boxRepo, [
          "remote",
          "add",
          "upstream",
          "https://github.com/upstream-org/handoff-app.git",
        ]);
        expect((yield* a.handoff.options(threadId)).options).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        // Auto machine selection moves it, as when Auto is turned off for the laptop.
        const start = a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          autoPlaced: true,
        });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          if (checkoutRemoved) {
            expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
            yield* fileSystem.remove(laptopRepo, { recursive: true });
          }
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        // On the box: the thread and its history. It was idle, so it waits for its user there.
        const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        // Still Auto-placed, so turning Auto off for the box moves it on again.
        expect(there.thread.autoPlaced).toBe(true);
        expect((yield* b.orchestrator.getThreadShell(moved.threadId))?.autoPlaced).toBe(true);
        expect(pinnedAt).toBeDefined();
        expect(there.thread).toMatchObject({ pinnedAt, pinOrderKey: "gm" });
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          lost > 0,
        );
        expect(there.messages.find(({ text }) => text.includes("cart.js"))?.context).toEqual(
          context,
        );
        expect(
          there.turnItems.find(
            (item) => item.type === "user_message" && item.text.includes("cart.js"),
          ),
        ).toMatchObject({ context });
        if (lost === 0) {
          expect(
            there.messages.filter(({ text }) => text.startsWith("OLD_HISTORY ")).length,
          ).toBeGreaterThan(200);
          const oversized = there.messages.find(({ text }) => text === "OVERSIZED_CONTEXT");
          expect(oversized).toBeDefined();
          expect(oversized?.context).toBeUndefined();
        }
        if (lost > 0) {
          // Its turn's reply stays its answer; the note before it folds under it.
          const phaseOf = (text: string) =>
            there.turnItems.find(
              (item) => item.type === "assistant_message" && item.text.includes(text),
            );
          expect(phaseOf("PROGRESS_NOTE")).toMatchObject({ type: "assistant_message" });
          expect(phaseOf("PROGRESS_NOTE")).not.toHaveProperty("phase");
          expect(phaseOf("LAPTOP_REPLY")).toMatchObject({ phase: "final_answer" });
        }
        expect(there.runs).toEqual([]);
        expect(yield* Ref.get(boxTurns)).toEqual([]);
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move to an older machine leaves the context behind, not the messages", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      const a = yield* makeLaptop(
        laptopRepo,
        laptopTurns,
        ...([
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
        ] as const),
        "messageContext",
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const seeded = yield* a.orchestrator.getThreadProjection(threadId);
      const asked = seeded.turnItems.find((item) => item.type === "user_message")!;
      const lastOrdinal = Math.max(...seeded.turnItems.map((item) => item.ordinal));
      const now = yield* DateTime.now;
      // All of the text fits in a move, but not together with the excerpt.
      const messages = [
        ...Array.from({ length: 207 }, (_, index) => ({
          text: `HISTORY_${index} `.padEnd(20_000, "a"),
        })),
        {
          text: "Explain [Terminal](t3-context://v1/terminal/excerpt)",
          context: {
            version: 1 as const,
            records: [
              {
                version: 1 as const,
                kind: "terminal" as const,
                contextId: ComposerContextId.make("excerpt"),
                label: "Terminal",
                terminalId: "terminal",
                terminalLabel: "Terminal",
                lineStart: 1,
                lineEnd: 1,
                text: "x".repeat(64_000),
              },
            ],
          },
        },
      ];
      yield* a.sink.write({
        events: messages.map((message, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:older:${index}`),
          threadId,
          occurredAt: now,
          payload: {
            ...asked,
            ...message,
            id: TurnItemId.make(`turn-item:older:${index}`),
            messageId: MessageId.make(`message:older:${index}`),
            ordinal: lastOrdinal + index + 1,
          },
        })),
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      const arrived = new Set(there.messages.map(({ text }) => text));
      expect(messages.filter(({ text }) => !arrived.has(text))).toEqual([]);
      expect(
        there.messages.some(({ text }) => text.includes("T3 Code on this machine is older")),
      ).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moves with the conversation it shows, across forks and rewinds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      const forkId = ThreadId.make("thread:laptop-login:fork");
      const send = Effect.fnUntraced(function* (id: ThreadId, text: string) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:send:${text}`),
          threadId: id,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        return (yield* idle(a.orchestrator, id)).runs.at(-1)!;
      });
      // What "Edit from here" records for each turn it takes back.
      const rewind = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make(`event:rewind:${run.id}`),
              threadId: run.threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "rolled_back", completedAt: now },
            },
          ],
        });
      });
      const moved = Effect.fnUntraced(function* (id: ThreadId) {
        const handoff = yield* a.handoff.start({ threadId: id, environmentId: box.environmentId });
        if (handoff.state !== "departed") return yield* Effect.die("the thread did not move");
        const { messages } = yield* b.orchestrator.getThreadProjection(handoff.threadId);
        return messages.flatMap((message) =>
          isThreadMoveMessage(message) ? [] : [`${message.role}: ${message.text}`],
        );
      });

      yield* createThread(a, laptopRepo);
      yield* send(threadId, "BEFORE_FORK");
      const later = yield* send(threadId, "REWOUND_AFTER_FORK");
      yield* a.orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:fork:laptop-login"),
        sourceThreadId: threadId,
        targetThreadId: forkId,
        sourcePoint: { type: "run", runId: later.id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* rewind(later);
      yield* send(forkId, "IN_FORK");
      const planTime = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(forkId);
      const replied = projection.turnItems.find((item) => item.type === "assistant_message")!;
      const lastOrdinal = Math.max(...projection.turnItems.map((item) => item.ordinal));
      yield* a.sink.write({
        events: Array.from({ length: 1_995 }, (_, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:plan:${index}`),
          threadId: forkId,
          occurredAt: planTime,
          payload: {
            ...replied,
            id: TurnItemId.make(`turn-item:plan:${index}`),
            nativeItemRef: null,
            ordinal: lastOrdinal + index + 1,
            type: "proposed_plan" as const,
            planId: PlanId.make(`plan:${index}`),
            markdown: "A plan that is not part of the conversation.",
            streaming: false,
            startedAt: planTime,
            completedAt: planTime,
            updatedAt: planTime,
          },
        })),
      });
      yield* rewind(yield* send(forkId, "REWOUND_IN_FORK"));

      const reply = "assistant: laptop replied.";
      // A fork keeps showing a turn its source rewound later, so that turn moves too.
      expect(yield* moved(forkId)).toEqual([
        "user: BEFORE_FORK",
        reply,
        "user: REWOUND_AFTER_FORK",
        reply,
        "user: IN_FORK",
        reply,
      ]);
      expect(yield* moved(threadId)).toEqual(["user: BEFORE_FORK", reply]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  // More than the history handed to a new session holds.
  { limit: "session history", count: 40, length: 3_000 },
  // More than a move carries.
  { limit: "move", count: 215, length: 20_000 },
])("a moved thread keeps the user's instructions ahead of automated prompts: $limit", (automated) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      const a = yield* makeLaptop(laptopRepo, laptopTurns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const seeded = yield* a.orchestrator.getThreadProjection(threadId);
      const asked = seeded.turnItems.find((item) => item.type === "user_message")!;
      const lastOrdinal = Math.max(...seeded.turnItems.map((item) => item.ordinal));
      const now = yield* DateTime.now;
      const scheduled = { scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly") };
      const fromAgent = {
        createdBy: "agent" as const,
        senderThreadId: ThreadId.make("thread:laptop-reviewer"),
      };
      const messages = [
        { text: "SCHEDULED_BRIEF", ...scheduled },
        // As long as the others, so it cannot slip into room they leave over.
        { text: "USER_CORRECTION: edit only the new migration ".padEnd(3_000, "a") },
        ...Array.from({ length: automated.count }, (_, index) => ({
          text: `AUTOMATED_${index} `.padEnd(automated.length, "a"),
          ...(index % 2 === 0 ? scheduled : fromAgent),
        })),
      ];
      yield* a.sink.write({
        events: messages.map((message, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:automated:${index}`),
          threadId,
          occurredAt: now,
          payload: {
            ...asked,
            ...message,
            id: TurnItemId.make(`turn-item:automated:${index}`),
            messageId: MessageId.make(`message:automated:${index}`),
            ordinal: lastOrdinal + index + 1,
          },
        })),
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");
      // It arrives idle; its agent reads the history with the next message.
      yield* b.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:box-go-on"),
        threadId: moved.threadId,
        messageId: MessageId.make("message:box-go-on"),
        text: "Go on.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* idle(b.orchestrator, moved.threadId);
      const [firstTurn] = yield* Ref.get(boxTurns);
      // The history was cut, and what was cut is not what the user typed first or last.
      expect(firstTurn?.text).not.toContain("AUTOMATED_0 ");
      expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
      expect(firstTurn?.text).toContain("USER_CORRECTION");
      expect(firstTurn?.text).toContain('scheduled task "scheduled-task:nightly" sent this prompt');
      expect(firstTurn?.text).toContain(
        'the agent in T3 thread "thread:laptop-reviewer" on linked environment "environment-laptop" sent this message, not the user. You are running on "Box"',
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { name: "Auto moves a thread mid-turn, and its agent goes on there", ending: "tool" },
  { name: "a turn the user stops before Auto does keeps its thread here", ending: "user-stop" },
  { name: "Auto leaves a thread with a command in the background alone", ending: "background" },
  { name: "an agent Auto stopped goes on here when the move fails", ending: "refused" },
] as const)("$name", ({ ending }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      const watching = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        laptopTurns,
        Effect.never,
        ...([undefined, undefined, undefined, undefined, undefined] as const),
        watching,
      );
      if (ending === "refused") {
        // The box has commits on the branch that the laptop lacks.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* git(laptopRepo, ["commit", "--quiet", "--allow-empty", "-m", "laptop fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* git(boxRepo, ["commit", "--quiet", "--allow-empty", "-m", "box fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "main"]);
      }
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_().pipe(Effect.forkScoped);
      yield* seedThread(a, laptopRepo, { autoPlaced: true }).pipe(Effect.forkScoped);
      const running = yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      );
      const run = running.runs[0]!;
      const command = (name: string, status: "running" | "completed") =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* a.sink.write({
            events: [
              {
                type: "turn-item.updated",
                id: EventId.make(`event:laptop-login:${name}:${status}`),
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`turn-item:laptop-login:${name}`),
                  threadId,
                  runId: run.id,
                  nodeId: run.rootNodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: name === "build" ? 150 : 151,
                  status,
                  title: null,
                  startedAt: now,
                  completedAt: status === "completed" ? now : null,
                  updatedAt: now,
                  type: "command_execution",
                  input: name,
                },
              },
            ],
          });
        });
      // A queued message the user takes back leaves a newer, cancelled run behind.
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:laptop-login:queue"),
        threadId,
        messageId: MessageId.make("message:laptop-login:queued"),
        text: "Never mind.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const queued = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
        (candidate) => candidate.status === "queued",
      )!;
      yield* a.orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("command:laptop-login:unqueue"),
        threadId,
        runId: queued.id,
      });

      const start = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        autoPlaced: true,
        midTurn: true,
      });
      const staysHere = Effect.gen(function* () {
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toBeUndefined();
        expect(yield* Ref.get(boxTurns)).toHaveLength(0);
      });
      if (ending === "background") {
        const now = yield* DateTime.now;
        const owner = running.providerThreads[0]!;
        yield* a.sink.write({
          events: [
            {
              type: "provider-thread.updated",
              id: EventId.make("event:laptop-login:background"),
              threadId,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...owner,
                pendingBackgroundTasks: [{ taskId: "bg-1", kind: "command" }],
                updatedAt: now,
              },
            },
          ],
        });
        expect(yield* Effect.flip(start)).toMatchObject({ refusal: "busy" });
        return yield* staysHere;
      }
      const asking = yield* start.pipe(Effect.result, Effect.forkScoped);
      yield* Deferred.await(watching);
      // Not a tool call: ending it is no reason to stop the turn.
      const noticed = yield* DateTime.now;
      yield* a.sink.write({
        events: [
          {
            type: "turn-item.updated",
            id: EventId.make("event:laptop-login:notice"),
            threadId,
            runId: run.id,
            occurredAt: noticed,
            payload: {
              id: TurnItemId.make("turn-item:laptop-login:notice"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 149,
              status: "completed",
              title: "Notice",
              startedAt: noticed,
              completedAt: noticed,
              updatedAt: noticed,
              type: "system_notice",
              message: "Context was compacted.",
            },
          },
        ],
      });
      yield* command("build", "running");
      yield* command("lint", "running");
      yield* command("lint", "completed");
      const cutShort = yield* Effect.exit(
        a.threads.interruptThread({
          projectId: ProjectId.make("project:laptop"),
          commandId: CommandId.make("command:laptop-login:too-early"),
          threadId,
          runId: run.id,
          forMove: {
            state: "pending",
            handoffId: "too-early",
            environmentId: box.environmentId,
            label: "Box",
            autoPlaced: true,
            idle: true,
          },
        }),
      );
      expect(cutShort._tag).toBe("Failure");
      yield* staysHere;
      if (ending === "user-stop") {
        yield* a.threads.interruptThread({
          projectId: ProjectId.make("project:laptop"),
          commandId: CommandId.make("command:laptop-login:user-stop"),
          threadId,
          runId: run.id,
        });
        expect(yield* Fiber.join(asking)).toMatchObject({ failure: { refusal: "busy" } });
        return yield* staysHere;
      }
      const settled = yield* until(a.orchestrator, threadId, (projection) =>
        ending === "refused"
          ? projection.runs.length > 2
          : projection.thread.handoff?.state === "departed",
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* command("build", "completed");
      expect(yield* Fiber.join(asking)).toMatchObject({ success: { state: "pending" } });
      const here = yield* Fiber.join(settled);
      expect(here.runs[0]?.status).toBe("interrupted");
      const built = here.turnItems.find((item) => item.id.endsWith(":build"))!;
      const stop = here.turnItems.find((item) => item.type === "run_interrupt_request")!;
      expect(built.status).toBe("completed");
      expect(DateTime.toEpochMillis(stop.startedAt!)).toBeGreaterThanOrEqual(
        DateTime.toEpochMillis(built.completedAt!),
      );
      if (ending === "refused") {
        expect(here.thread.handoff?.state).toBe("failed");
        expect(yield* Ref.get(boxTurns)).toHaveLength(0);
        return;
      }
      const moved = here.thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("The thread did not move.");
      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      expect(there.thread.autoPlaced).toBe(true);
      expect(there.runs).toHaveLength(1);
      expect(yield* Ref.get(laptopTurns)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { name: "an agent's archive goes along", action: "archive", ending: "moved" },
  { name: "an agent's settle goes along", action: "settle", ending: "moved" },
  { name: "a lost reply archives it once", action: "archive", ending: "reply-lost" },
  { name: "a turn that ends first is archived there", action: "archive", ending: "turn-over" },
  { name: "a message sent since keeps it open", action: "archive", ending: "message" },
  { name: "the user's own Stop keeps it open", action: "archive", ending: "user-stop" },
  { name: "a failed move archives it here", action: "archive", ending: "refused" },
  { name: "an older machine has its agent ask again", action: "archive", ending: "older" },
] as const)("when Auto moves a thread that is to close, $name", ({ action, ending }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const release = yield* Deferred.make<void>();
      const watching = yield* Deferred.make<void>();
      // Auto stops no turn with a message behind it; that thread moves once the turn ends.
      const midTurn = ending !== "turn-over" && ending !== "message";
      const b = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        boxTurns,
        undefined,
        undefined,
        Deferred.await(release),
      );
      const a = yield* makeLaptop(
        laptopRepo,
        laptopTurns,
        // Auto stops the first turn; one that goes on here waits for the test.
        Ref.get(laptopTurns).pipe(
          Effect.flatMap((turns) =>
            turns.length === 1 && midTurn ? Effect.never : Deferred.await(release),
          ),
        ),
        yield* Ref.make(ending === "reply-lost" ? 1 : 0),
        ...([undefined, undefined, undefined, undefined] as const),
        watching,
        undefined,
        ending === "older" ? "closeAfterTurn" : undefined,
      );
      if (ending === "refused") {
        // The box has commits on the branch that the laptop lacks.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* git(laptopRepo, ["commit", "--quiet", "--allow-empty", "-m", "laptop fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* git(boxRepo, ["commit", "--quiet", "--allow-empty", "-m", "box fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "main"]);
      }
      yield* linkTo(a.links, b, "full-access");
      // Without it nothing moves the thread between Auto's stop and the user's.
      if (ending !== "user-stop") yield* a.handoff.start_().pipe(Effect.forkScoped);
      yield* seedThread(a, laptopRepo, { autoPlaced: true }).pipe(Effect.forkScoped);
      const run = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      )).runs[0]!;
      yield* a.threads.closeThread({
        action,
        threadId,
        commandId: CommandId.make("command:laptop-login:close"),
        byOwnAgent: true,
      });
      if (ending === "message") {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:laptop-login:more"),
          threadId,
          messageId: MessageId.make("message:laptop-login:more"),
          text: "One more thing.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const settled = yield* until(a.orchestrator, threadId, (projection) =>
        ending === "refused"
          ? projection.runs.at(-1)?.status === "running" && projection.runs.length > 1
          : projection.thread.handoff?.state === "departed",
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      const move = { threadId, environmentId: box.environmentId, autoPlaced: true } as const;
      if (!midTurn) {
        expect(yield* a.handoff.start(move)).toMatchObject({ state: "pending" });
        yield* Deferred.succeed(release, undefined);
      } else {
        const asking = yield* a.handoff.start({ ...move, midTurn: true }).pipe(Effect.forkScoped);
        yield* Deferred.await(watching);
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            {
              type: "turn-item.updated",
              id: EventId.make("event:laptop-login:built"),
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:laptop-login:built"),
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 150,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "command_execution",
                input: "build",
              },
            },
          ],
        });
        if (ending === "user-stop") {
          yield* Fiber.join(asking);
          yield* a.orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("command:laptop-login:user-stop"),
            threadId,
          });
          yield* a.orchestrator.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
            Stream.mapEffect(() => a.orchestrator.getThreadProjection(threadId)),
            Stream.filter(({ runs }) => runs[0]?.status === "interrupted"),
            Stream.runHead,
          );
          yield* a.handoff.settle(threadId);
        }
      }
      const here = yield* Fiber.join(settled);
      const moved = here.thread.handoff;
      const [{ orchestrator, threads }, id] =
        moved?.state === "departed" ? ([b, moved.threadId] as const) : ([a, threadId] as const);
      expect(moved?.state).toBe(ending === "refused" ? "failed" : "departed");
      const closed = action === "archive" ? "thread.archived" : "thread.settled";
      if (midTurn) expect(yield* threadClosings(orchestrator, id)).toEqual([]);
      yield* Deferred.succeed(release, undefined);
      if (["message", "user-stop", "older"].includes(ending)) {
        yield* orchestrator.streamStoredEventsFrom({ threadId: id, afterSequence: 0 }).pipe(
          Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
          Stream.filter(({ runs }) => runs.every((candidate) => candidate.completedAt !== null)),
          Stream.runHead,
        );
        expect(yield* threads.closeRequested(id)).toBeUndefined();
        expect(yield* threadClosings(orchestrator, id)).toEqual([]);
      } else {
        expect(yield* awaitThreadClosings(orchestrator, id, closed)).toEqual([closed]);
      }
      if (moved?.state === "departed") {
        expect(yield* a.threads.closeRequested(threadId)).toBeUndefined();
        expect(yield* threadClosings(a.orchestrator, threadId)).toEqual([]);
        const told = (yield* Ref.get(boxTurns))[0]?.text ?? "";
        expect(told.includes('t3_thread_organize with action "archive"')).toBe(ending === "older");
      }
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a Stop or a pin beats a move Auto has waiting", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const watching = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Effect.never,
        ...([undefined, undefined, undefined, undefined, undefined] as const),
        watching,
      );
      yield* linkTo(a.links, b, "full-access");
      // Nothing settles moves here, so the test acts between the turn's end and the departure.
      yield* seedThread(a, laptopRepo, { autoPlaced: true }).pipe(Effect.forkScoped);
      const run = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      )).runs[0]!;
      const asking = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId, autoPlaced: true, midTurn: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(watching);
      const ended = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.runs[0]?.status === "interrupted",
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      const now = yield* DateTime.now;
      yield* a.sink.write({
        events: [
          {
            type: "turn-item.updated",
            id: EventId.make("event:laptop-login:built"),
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("turn-item:laptop-login:built"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 150,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: "build",
            },
          },
        ],
      });
      const pending = yield* Fiber.join(asking);
      if (pending.state !== "pending") return yield* Effect.die("The move did not wait.");
      // Auto's stop is in; the user's own comes right after it.
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:laptop-login:user-stop"),
        threadId,
      });
      yield* Fiber.join(ended);

      const { idle: _idle, ...goingOn } = pending;
      const refused = yield* a.orchestrator
        .dispatch({
          type: "thread.handoff.update",
          commandId: CommandId.make("command:laptop-login:go-on"),
          threadId,
          expected: "pending",
          handoff: { ...goingOn, state: "departing" },
        })
        .pipe(Effect.exit);
      expect(refused._tag).toBe("Failure");

      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:laptop-login:pin"),
        threadId,
        autoPlaced: false,
      });
      const pinned = yield* a.orchestrator.getThreadProjection(threadId);
      expect(pinned.thread.handoff).toBeUndefined();
      expect(pinned.thread.autoPlaced).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread waits for its subagents, then moves with their task and their work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-login"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      // The thread's own turn ends; its subagent is still at work, so the move waits for it.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const waiting = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(waiting.state).toBe("pending");

      // Dispose before stopping so the completion cannot wake the parent during the move.
      const [task] = (yield* a.orchestrator.getThreadProjection(threadId)).subagents;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: task!.id,
      });
      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = task!.childThreadId!;
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      // Only the subagent branch uses LFS.
      yield* fileSystem.writeFileString(
        path.join(own, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(own, ["add", "asset.bin"]);
      yield* git(own, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(own, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:delegate:laptop-login:checkout"),
        threadId: child,
        branch: "sub/bisect",
        worktreePath: own,
      });
      const [stopped] = (yield* until(a.orchestrator, threadId, (projection) =>
        ["cancelled", "interrupted"].includes(projection.subagents[0]?.status ?? ""),
      )).subagents;
      const answer = "LAPTOP_ANSWER: retry race. " + "trace ".repeat(1000);
      const replied = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "assistant_message",
      )!;
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
          {
            type: "message.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer"),
            occurredAt: stopped!.updatedAt,
            payload: {
              id: MessageId.make("message:laptop:answer"),
              threadId,
              runId: asked.id,
              nodeId: asked.rootNodeId,
              role: "assistant",
              text: answer,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: stopped!.updatedAt,
              updatedAt: stopped!.updatedAt,
            },
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer:item"),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...replied,
              id: TurnItemId.make("turn-item:laptop:answer"),
              messageId: MessageId.make("message:laptop:answer"),
              text: answer,
              ordinal: replied.ordinal + 1,
            },
          },
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:report:latest"),
            occurredAt: stopped!.updatedAt,
            payload: { ...stopped!, startedAt: stopped!.updatedAt, result: newest },
          },
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "subagent.updated" as const,
            threadId,
            id: EventId.make(`event:report:${index}`),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...stopped!,
              id: NodeId.make(`node:report:${index}`),
              childThreadId: null,
              startedAt: null,
              origin: "provider_native" as const,
              status: "completed" as const,
              prompt: `Check log ${index} for retries`,
              result: `LOG_RESULT ${index} found retries ` + "x".repeat(7900),
            },
          })),
        ],
      });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "pending",
      );
      // Nothing here delivers the stop note to the thread, which is what clears the task.
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: stopped!.id,
      });
      // The work's end may still wake a turn, so the move waits a little longer.
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "pending",
      );
      yield* settleAfterGrace(a.handoff, threadId);
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      // The user's own move lands idle; the agent there starts on the next message.
      yield* b.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-move"),
        threadId: moved.threadId,
        messageId: MessageId.make("message:after-move"),
        text: "Pick up from the bisect.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const there = yield* idle(b.orchestrator, moved.threadId);
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.role).toBe("assistant");
      expect(reports?.text).toContain("(interrupted)");
      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(`${branch} (Git LFS pointers)`);
      expect(first?.text).toContain("LFS endpoint already trusted on this machine");
      expect(first?.text).toContain("LOG_RESULT");
      expect(first?.text).toContain("SUBAGENT_TASK");
      expect(first?.text).toContain("NEWEST_RESULT");
      expect(first?.text).toContain("LAPTOP_QUESTION");
      expect(first?.text).toContain("LAPTOP_ANSWER");
      const summary = there.contextHandoffs[0]?.summaryText;
      expect(summary).toContain("LAPTOP_QUESTION");
      expect(summary).toContain("LAPTOP_ANSWER");
      const history = there.messages.map((message) => message.text).join("\n");
      expect(history).toContain("Check log 0 for retries");
      expect(history).toContain("LOG_RESULT 0 found retries");
      expect(reports?.text).toContain(`here as the branch ${branch}, whose last commit holds`);
      expect((yield* git(boxRepo, ["show", `${branch}:bisect.md`])).trim()).toBe(
        "# first bad commit",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves only this No project folder and resumes once after a lost reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scratch-handoff-" });
      const scratch = path.join(root, "laptop-state", "scratch");
      const folder = path.join(scratch, "login");
      yield* fs.makeDirectory(path.join(folder, "results"), { recursive: true });
      yield* fs.writeFileString(path.join(folder, "results", "notes.md"), "# findings");
      yield* fs.writeFileString(path.join(folder, ".gitignore"), "private.txt");
      yield* fs.writeFileString(path.join(folder, "private.txt"), "private");
      yield* fs.writeFileString(path.join(scratch, "other-thread.txt"), "other");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxState = path.join(root, "box-state");
      const b = yield* serveBox(root, boxState, turns, []);
      const a = yield* makeLaptop(
        path.join(root, "laptop"),
        turns,
        undefined,
        yield* Ref.make(2),
        undefined,
        [projectAt("project:laptop", scratch)],
      );
      yield* seedThread(a, folder);
      // Link and move needs the transfer kind before the first machine is linked.
      expect(yield* a.handoff.options(threadId)).toEqual({ scratch: true, options: [] });
      const checkout = path.join(scratch, "checkout");
      yield* fs.makeDirectory(checkout);
      yield* git(checkout, ["init", "--quiet", "--initial-branch=main"]);
      yield* git(checkout, ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
      const checkoutId = ThreadId.make("thread:checkout");
      yield* createThread(a, checkout, checkoutId);
      // A checkout of its own in the No project moves as its folder too.
      expect((yield* a.handoff.options(checkoutId)).scratch).toBe(true);
      yield* linkTo(a.links, b, "auto");
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: null, reason: null },
      ]);
      // A nested repository without a commit has nothing to bundle.
      const empty = path.join(folder, "empty");
      yield* fs.makeDirectory(empty);
      yield* git(empty, ["init", "--quiet", "--initial-branch=main"]);
      const refused = yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      expect(refused.reason).toBe("refused");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "failed",
      );
      yield* fs.remove(empty, { recursive: true });
      yield* Effect.flip(a.handoff.start({ threadId, environmentId: box.environmentId }));
      yield* fs.remove(folder, { recursive: true });
      yield* a.handoff.settle(threadId);
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      expect(there.thread.runtimeMode).toBe("auto");
      expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(true);
      const cwd = there.thread.worktreePath!;
      const destination = path.join(boxState, "scratch");
      expect(path.dirname(cwd)).toBe(destination);
      expect(yield* fs.readDirectory(destination)).toEqual([path.basename(cwd)]);
      expect(yield* fs.readFileString(path.join(cwd, "results", "notes.md"))).toBe("# findings");
      expect(yield* fs.exists(path.join(cwd, "private.txt"))).toBe(false);
      expect(yield* fs.exists(path.join(cwd, "other-thread.txt"))).toBe(false);
      // The user's own move of an idle thread lands idle.
      expect(there.runs).toHaveLength(0);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move waits for its subagent's result to wake the agent here, then goes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-wake"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      expect((yield* a.handoff.start({ threadId, environmentId: box.environmentId })).state).toBe(
        "pending",
      );

      // The subagent finishes; its result wakes the agent here before the thread moves. This
      // harness has no continuation service, so the test queues the wake the way it does.
      yield* Queue.offer(releases, undefined);
      const finished = yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => (run.delegatedCompletion?.delivery?.taskIds.length ?? 0) > 0),
      );
      const parentRun = finished.runs.find((run) => run.delegatedCompletion?.delivery != null)!;
      const delivery = parentRun.delegatedCompletion!.delivery!;
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:delegate:laptop-wake:deliver"),
        threadId,
        messageId: delivery.messageId,
        text: "SUBAGENT_RESULT",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: {
          parentRunId: parentRun.id,
          generation: delivery.generation,
          taskIds: delivery.taskIds,
        },
      });
      yield* Queue.offer(releases, undefined);
      const woke = yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some(
          (run) =>
            run.status === "completed" &&
            projection.messages.some(
              (message) =>
                message.id === run.userMessageId && message.delegatedCompletion !== undefined,
            ),
        ),
      );
      expect(woke.thread.handoff?.state).toBe("pending");
      // The finished subagent leaves the thread's background work just after its wake.
      yield* a.orchestrator.streamStoredEvents.pipe(
        Stream.mapEffect(() => a.orchestrator.getThreadShell(threadId)),
        Stream.filter((shell) => (shell?.pendingBackgroundTasks ?? []).length === 0),
        Stream.runHead,
      );
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "pending",
      );
      yield* settleAfterGrace(a.handoff, threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread's pull requests move with it, and their watches carry on there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const pullRequest = (number: number) => ({
        threadId,
        host: "github.com",
        repository: "acme/handoff-app",
        number,
        url: `https://github.com/acme/handoff-app/pull/${number}`,
      });
      yield* a.orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("command:link:7"),
        ...pullRequest(7),
        source: "created",
      });
      yield* a.orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("command:watch:8"),
        ...pullRequest(8),
        watching: true,
        until: "merged",
        link: { url: pullRequest(8).url, source: "agent" },
      });
      const watchOf = (projection: OrchestrationV2ThreadProjection) =>
        projection.thread.pullRequests?.find((link) => link.number === 8)?.watch;
      const started = watchOf(yield* a.orchestrator.getThreadProjection(threadId));
      if (started === undefined) return yield* Effect.die("the watch did not start");
      // Its watch here already told the agent that lint failed.
      const { awaitingBaseline: _baseline, ...read } = started;
      const told = { ...read, headSha: "aaaaaaaaaa", failedChecks: ["lint"], checksPending: true };
      yield* a.orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("command:watch-sync:8"),
        ...pullRequest(8),
        startedAt: started.startedAt,
        watch: told,
      });

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");

      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      expect(
        (there.thread.pullRequests ?? []).map(({ number, source }) => ({ number, source })),
      ).toEqual([
        { number: 7, source: "created" },
        { number: 8, source: "agent" },
      ]);
      const carried = watchOf(there);
      expect(carried).toEqual(told);
      expect(watchOf(yield* a.orchestrator.getThreadProjection(threadId))).toBeUndefined();
      // The watch moved, so its idle thread is not started there to watch again.
      expect(there.runs).toEqual([]);

      // The failure it reported stays quiet there; a check that failed during the move wakes once.
      if (carried === undefined) return;
      const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
        name,
        status,
        description: null,
        url: `https://ci.example/${name}`,
      });
      const detail = (checks: ReadonlyArray<PullRequestCheck>) => ({
        capabilities: {
          diff: true,
          comment: true,
          actions: [],
          mergeMethods: [],
          search: false,
          review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
          reviewers: { request: false, listCandidates: false },
          checksAlwaysReport: true,
        },
        headSha: "aaaaaaaaaa",
        checks,
        mergeability: "mergeable" as const,
        viewer: "agent-user",
        author: { login: "agent-user", name: null, avatarUrl: null },
      });
      const unchanged = detail([check("lint", "failure"), check("test", "pending")]);
      expect(evaluatePullRequestWatch(carried, unchanged, [], 0).changes).toEqual([]);
      const failedDuringMove = detail([check("lint", "failure"), check("test", "failure")]);
      const first = evaluatePullRequestWatch(carried, failedDuringMove, [], 0);
      expect(first.changes).toContainEqual({
        kind: "checks-failed",
        failed: [check("test", "failure")],
      });
      expect(evaluatePullRequestWatch(first.next, failedDuringMove, [], 0).changes).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread in a placement profile stays in that profile where it lands", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      // Each machine names its profiles its own way; the label matches them up.
      yield* b.toolSettings.updateSettings({
        placementProfiles: {
          "profile-2": { label: "Work", entries: [{ selection: modelSelection, enabled: true }] },
        },
      });
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* a.settings.updateSettings({
        placementProfiles: {
          "profile-5": { label: "Work", entries: [{ selection: modelSelection, enabled: true }] },
        },
      });
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make("command:tag:laptop-login"),
        threadId,
        tag: "placement:profile-5",
        tagged: true,
      });

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      expect(there.thread.tags).toContain("placement:profile-2");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread whose worktree storage cleanup removed moves with its branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      const worktree = path.join(root, "laptop-fix-login");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "fix/login", worktree]);
      yield* fileSystem.writeFileString(
        path.join(worktree, "app.ts"),
        "export const version = 2;\n",
      );
      yield* git(worktree, ["commit", "--quiet", "-am", "unpushed fix"]);
      yield* seedThread(a, worktree, { branch: "fix/login" });
      // Cleanup removes the checkout but keeps the thread's path and branch.
      yield* git(laptopRepo, ["worktree", "remove", worktree]);

      expect((yield* a.handoff.options(threadId)).options).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: "project:box", reason: null },
      ]);
      yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      expect(there.thread.branch).toBe("fix/login");
      expect((yield* git(there.thread.worktreePath!, ["log", "-1", "--format=%s"])).trim()).toBe(
        "unpushed fix",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread outside git does not arrive without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopFolder, turns);
      yield* linkTo(a.links, b, "full-access");
      // Auto placed it on the laptop, but the user moves it.
      yield* seedThread(a, laptopFolder, { autoPlaced: true });

      // The picker offers no destination it would refuse once accepted.
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: null,
          reason: "This thread's folder is not a Git repository with a commit, so it cannot move.",
        },
      ]);
      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the thread arrives with the folder's files.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      // The user picked the box, so the thread lands pinned there.
      expect(there.thread.autoPlaced).toBeUndefined();
      const cwd = there.thread.worktreePath ?? boxFolder;
      expect(yield* fileSystem.exists(path.join(cwd, "notes.md"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a No project thread moves with its folder's files and checkouts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, origin } = yield* makeRepos;
      // Each machine's No project folder lies in its state directory.
      const laptopScratch = path.join(root, "laptop-state", "scratch");
      const boxScratch = path.join(root, "box-state", "scratch");
      const name = "2026-12-10-try-the-app-1a2b3c4d";
      const folder = path.join(laptopScratch, name);
      yield* fileSystem.makeDirectory(path.join(folder, "data"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(folder, ".venv"));
      yield* fileSystem.makeDirectory(boxScratch, { recursive: true });
      yield* fileSystem.writeFileString(path.join(folder, "data", "notes.md"), "# findings\n");
      yield* fileSystem.writeFileString(path.join(folder, ".venv", "pyvenv.cfg"), "home = /x\n");
      // A checkout the agent cloned into its folder, with an unpushed commit and edits on top.
      const checkout = path.join(folder, "ref", "app");
      yield* git(root, ["clone", "--quiet", origin, checkout]);
      yield* git(checkout, ["checkout", "--quiet", "-b", "try"]);
      yield* fileSystem.writeFileString(
        path.join(checkout, "app.ts"),
        "export const version = 2;\n",
      );
      yield* git(checkout, ["commit", "--quiet", "-am", "unpushed try"]);
      yield* fileSystem.writeFileString(
        path.join(checkout, "app.ts"),
        "export const version = 3;\n",
      );

      const laptopProject = {
        ...projectAt("project:laptop-scratch", laptopScratch),
        title: "No project",
      };
      const boxProject = { ...projectAt("project:box-scratch", boxScratch), title: "No project" };
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(root, path.join(root, "box-state"), turns, [boxProject]);
      const a = yield* makeLaptop(
        path.join(root, "laptop"),
        turns,
        undefined,
        undefined,
        undefined,
        [laptopProject],
      );
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:create:scratch"),
        threadId,
        projectId: laptopProject.id,
        title: "Try the app",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: folder,
      });

      // No project to pick there: the thread goes to the No project.
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: null, reason: null },
      ]);
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;

      const there = (yield* b.orchestrator.getThreadProjection(moved.threadId)).thread;
      const landed = path.join(boxScratch, name);
      expect(there.projectId).toBe(boxProject.id);
      expect(there.worktreePath).toBe(landed);
      expect(yield* fileSystem.readFileString(path.join(landed, "data", "notes.md"))).toBe(
        "# findings\n",
      );
      expect(yield* fileSystem.exists(path.join(landed, ".venv"))).toBe(false);
      const app = path.join(landed, "ref", "app");
      expect((yield* git(app, ["branch", "--show-current"])).trim()).toBe("try");
      expect((yield* git(app, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed try");
      expect(yield* fileSystem.readFileString(path.join(app, "app.ts"))).toBe(
        "export const version = 3;\n",
      );
      expect((yield* git(app, ["status", "--porcelain"])).trim()).toBe("M app.ts");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A second repository each side's project tracks beside its root, cloned from one origin. */
const makeLib = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libOrigin = path.join(root, "lib-origin.git");
    const libSeed = path.join(root, "lib-seed");
    const laptopLib = path.join(root, "laptop-lib");
    const boxLib = path.join(root, "box-lib");
    yield* fileSystem.makeDirectory(libSeed);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", libOrigin]);
    yield* git(libSeed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(libSeed, "lib.ts"), "export const lib = 1;\n");
    yield* git(libSeed, ["add", "."]);
    yield* git(libSeed, ["commit", "--quiet", "-m", "start"]);
    yield* git(libSeed, ["push", "--quiet", libOrigin, "main"]);
    yield* git(root, ["clone", "--quiet", libOrigin, laptopLib]);
    yield* git(root, ["clone", "--quiet", libOrigin, boxLib]);
    return { laptopLib, boxLib };
  });

const trackLib = (project: Project, lib: string): Project => ({
  ...project,
  trackedFolders: [{ path: lib, name: "lib" }],
});

it.live("a thread does not arrive without the edits in its project's tracked repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns, undefined, undefined, undefined, [
        trackLib(projectAt("project:laptop", laptopRepo), laptopLib),
      ]);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );

      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the sibling's edit reaches a checkout on the box.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const boxFiles = yield* fileSystem.readDirectory(root, { recursive: true });
      const carried = yield* Effect.forEach(
        boxFiles.filter(
          (file) => file.endsWith("lib.ts") && !file.startsWith("laptop") && !file.includes(".git"),
        ),
        (file) => fileSystem.readFileString(path.join(root, file)),
      );
      expect(carried.some((text) => text.includes("SIBLING_EDIT"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a worktree thread is held to its own task folder's repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);
      // The thread's task folder: a worktree of the project folder and one of the tracked lib.
      const taskRoot = path.join(root, "task");
      const taskApp = path.join(taskRoot, "app");
      const taskLib = path.join(taskRoot, "lib");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "t3/task", taskApp]);
      yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "t3/task", taskLib]);
      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: ProjectId.make("project:laptop"),
        projectRoot: laptopRepo,
        anchor: root,
        projectPath: taskApp,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: laptopLib, worktreePath: taskLib, name: "lib" }],
      };

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
        taskFolder,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskApp);
      // Someone else's work in the lib's own checkout is not this thread's to carry.
      yield* fileSystem.writeFileString(path.join(laptopLib, "notes.md"), "unrelated\n");
      yield* fileSystem.writeFileString(
        path.join(taskLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );
      const move = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      const refused = yield* Effect.flip(move);
      expect(refused.message).toContain("Tracked repository lib has uncommitted changes");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).not.toBe(
        "departed",
      );

      // A stash is saved work, not a change left in the working tree.
      yield* git(taskLib, ["config", "status.showStash", "true"]);
      yield* git(taskLib, ["stash", "push", "--quiet"]);
      yield* move;
      const departed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      expect(departed.thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      // The link onward is broader than the one this thread came in over.
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("started over a limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ lost: 0 }, { lost: 1 }])(
  "a move refused because the branch diverged releases the source thread after $lost lost import replies",
  ({ lost }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(laptopRepo, turns, undefined, yield* Ref.make(lost));
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        // The box has its own commit on the branch the laptop's thread is on.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
        yield* git(boxRepo, ["add", "."]);
        yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "main"]);

        const failed = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failed.message).toContain("commits the handed-off work lacks");
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "failed" });
        // Released: the thread takes turns here again.
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:after-failure"),
          threadId,
          messageId: MessageId.make("message:after-failure"),
          text: "Keep going here then.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        // Nothing was created on the box.
        expect(
          (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
            shell.title.includes("Flaky"),
          ),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a refused retry of a move whose import reply was lost releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      // The box has its own commit on the branch, so it refuses every import.
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, "app.ts"), "export const v = 2;\n");
      yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
      yield* git(boxRepo, ["add", "."]);
      yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "main"]);
      // What an earlier attempt whose import reply was lost leaves behind.
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:fenced"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "fenced-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state === "failed");
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);

      // Dismissing the failure clears it on the thread, so it closes on every client.
      yield* a.handoff.cancel({ threadId, handoffId: "fenced-move" });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move a restart left on an archived thread settles once it is unarchived", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:archived"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "archived-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });
      // A move to an environment that is gone fails at once, which marks the sweep's pass.
      const active = ThreadId.make("thread:laptop-active");
      yield* createThread(a, laptopRepo, active);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:active"),
        threadId: active,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "active-move",
          environmentId: EnvironmentId.make("environment-gone"),
          label: "Gone",
        },
      });
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId,
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, active, ({ thread }) => thread.handoff?.state !== "departing");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departing",
      );
      yield* a.orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("command:unarchive"),
        threadId,
      });
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state !== "departing");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a stalled upload does not block another thread's accepted move", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const uploadStarted = Promise.withResolvers<void>();
    let stalled = false;
    const fetch: typeof nativeFetch = (input, init) => {
      if (
        !stalled &&
        new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)
      ) {
        stalled = true;
        uploadStarted.resolve();
        return new Promise((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return nativeFetch(input, init);
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
        yield* git(laptopRepo, ["checkout", "-qb", "move-branch"]);
        const healthyRepo = path.join(root, "healthy");
        yield* git(root, ["clone", "--quiet", origin, healthyRepo]);
        yield* git(healthyRepo, ["remote", "set-url", "origin", forgeUrl]);
        yield* git(healthyRepo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const healthy = descriptorOf("environment-healthy", "Healthy box");
        const secondServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const c = yield* serveBox(
          healthyRepo,
          path.join(root, "healthy-state"),
          turns,
          undefined,
          healthy,
        ).pipe(Effect.provideContext(secondServer));
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        yield* linkTo(a.links, c, "full-access");
        yield* a.handoff.start_();

        const acceptDuringTurn = Effect.fnUntraced(function* (
          id: ThreadId,
          environmentId: EnvironmentId,
        ) {
          yield* createThread(a, laptopRepo, id);
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Move this thread after you finish.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, id, (p) => p.runs.some((run) => run.status === "running"));
          yield* a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: id,
              thread: {
                threadId: id,
                providerSessionId: id,
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            { environmentId },
          );
          const { turnItems } = yield* a.orchestrator.getThreadProjection(id);
          const card = turnItems.find((item) => item.type === "handoff_request");
          if (card === undefined) return yield* Effect.die("No move card");
          const move = yield* a.handoff.start({
            threadId: id,
            environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId: card.id,
          });
          expect(move.state).toBe("pending");
          yield* Queue.offer(releases, undefined);
        });

        yield* acceptDuringTurn(threadId, box.environmentId);
        yield* Effect.promise(() => uploadStarted.promise);
        const second = ThreadId.make("thread:laptop-other");
        yield* acceptDuringTurn(second, healthy.environmentId);
        yield* idle(a.orchestrator, second);
        yield* until(a.orchestrator, second, (p) => p.thread.handoff?.state === "departed").pipe(
          Effect.timeoutOption("10 seconds"),
        );
        const { thread } = yield* a.orchestrator.getThreadProjection(second);
        expect(thread.handoff?.state).toBe("departed");
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeLaptop(laptopRepo, turns, hold);
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect((yield* a.handoff.options(threadId)).options).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const propose = (input: Parameters<typeof a.handoff.propose>[1]) =>
          a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "test",
              thread: {
                threadId,
                providerSessionId: "session",
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            input,
          );
        const askToMove = propose({
          environmentId: EnvironmentId.make("unlinked-suggestion"),
          continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
        });
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        // A project here is not a move between machines: no card, and the agent hears why.
        for (const input of [
          { projectId: ProjectId.make("project:laptop") },
          { environmentId: laptop.environmentId },
        ]) {
          const refused = yield* propose(input).pipe(Effect.flip);
          expect(refused).toMatchObject({ reason: "refused" });
          expect(refused.message).toContain("Move to project");
        }
        expect(yield* cards).toEqual([]);
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        const moveByHand = a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        });
        expect((yield* accept).state).toBe("pending");
        // A second move while this one is under way, as from another tab, is told it is moving.
        expect(yield* Effect.flip(moveByHand)).toMatchObject({
          reason: "refused",
          refusal: "moving",
        });
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move accepted while startup recovery runs departs when its turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(boxRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      // The startup sweep stops once it has seen the turn still running.
      const sweepSawTurn = yield* Deferred.make<void>();
      const sweepResumes = yield* Deferred.make<void>();
      const pauseSweep = yield* Ref.make(false);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        Ref.getAndSet(pauseSweep, false).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.succeed(sweepSawTurn, undefined).pipe(
                  Effect.andThen(Deferred.await(sweepResumes)),
                )
              : Effect.void,
          ),
        ),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:startup"),
        threadId,
        messageId: MessageId.make("message:startup"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      const card = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "handoff_request",
      );
      if (card === undefined) return yield* Effect.die("no card");
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card.id,
      });
      expect(accepted.state).toBe("pending");

      yield* Ref.set(pauseSweep, true);
      // The turn ends after the sweep looked and before the server watches turns end.
      yield* a.handoff.start_();
      yield* Deferred.await(sweepSawTurn);
      yield* Deferred.succeed(turnEnds, undefined);
      // Its checkpoint lands too: that settles the run once more, and a watcher would see it.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.checkpointId != null),
      );
      yield* Deferred.succeed(sweepResumes, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const encodeTurnItem = Schema.encodeUnknownEffect(OrchestrationV2TurnItem);
/** A move card as clients built before `failure` decode it. */
const decodeBeforeFailure = Schema.decodeUnknownEffect(
  Schema.Struct({
    type: Schema.Literal("handoff_request"),
    handoffStatus: Schema.Literals(["pending", "accepted", "declined", "cancelled"]),
  }),
);

it.live("an agent's accepted move that then fails does not read as accepted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      // A folder with no commit: the move is refused only once it departs.
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* git(laptopFolder, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopFolder, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopFolder);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:move-fails"),
        threadId,
        messageId: MessageId.make("message:move-fails"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId },
      );
      const card = a.orchestrator.getThreadProjection(threadId).pipe(
        Effect.map((projection) =>
          projection.turnItems.find((item) => item.type === "handoff_request"),
        ),
        Effect.filterOrElse(
          (item) => item !== undefined,
          () => Effect.die("no card"),
        ),
      );
      expect(
        (yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          turnItemId: (yield* card).id,
        })).state,
      ).toBe("pending");
      yield* Queue.offer(releases, undefined);
      const failed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "failed",
      );
      expect(failed.thread.handoff).toMatchObject({ state: "failed" });
      // The agent that asked reads the card, not the thread's move: it must carry the failure.
      const lastError =
        failed.thread.handoff?.state === "failed" ? failed.thread.handoff.lastError : "";
      expect(yield* card).toMatchObject({ handoffStatus: "accepted", failure: lastError });
      // Clients built before `failure` existed still decode the card: they knew only these statuses.
      const encoded = yield* encodeTurnItem(yield* card);
      expect(yield* decodeBeforeFailure(encoded)).toEqual({
        type: "handoff_request",
        handoffStatus: "accepted",
      });
      // The agent ended its turn waiting for the move, so the failure wakes it.
      const woken = yield* until(a.orchestrator, threadId, (projection) =>
        projection.messages.some((message) => message.notification?.outcome === "failed"),
      );
      expect(
        woken.messages.find((message) => message.notification?.outcome === "failed")?.text,
      ).toContain(lastError);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves a thread whose title is longer than the import accepts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:rename:long-title"),
        threadId,
        // The flag straddles the limit.
        title: `${"a".repeat(509)} 🇺🇸 tail`,
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
      expect(there.thread.title).toBe("a".repeat(509));
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A move picked mid-turn, with a message and its image queued before the turn ends or is stopped. */
const moveMidTurn = (stop: boolean) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { root, laptopRepo, boxRepo } = yield* makeRepos;
    const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
    const releases = yield* Queue.unbounded<void>();
    const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
    yield* linkTo(a.links, b, "full-access");
    yield* a.handoff.start_();
    yield* createThread(a, laptopRepo);
    const image = {
      type: "image" as const,
      id: "queued-image",
      name: "failure.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    yield* fs.makeDirectory(a.config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(
      path.join(a.config.attachmentsDir, "queued-image.png"),
      new Uint8Array([1, 2, 3, 4]),
    );
    const send = (id: string, text: string, queue: boolean) =>
      a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:send:${id}`),
        threadId,
        messageId: MessageId.make(`message:${id}`),
        text,
        attachments: queue ? [image] : [],
        dispatchMode: queue ? { type: "queue_after_active" } : { type: "start_immediately" },
      });
    yield* send("working", "Fix the flaky login test.", false);
    yield* until(a.orchestrator, threadId, (projection) =>
      projection.runs.some((run) => run.status === "running"),
    );

    const move = yield* a.handoff.start({
      threadId,
      environmentId: box.environmentId,
      projectId: ProjectId.make("project:box"),
    });
    expect(move).toMatchObject({ state: "pending", idle: true });
    yield* send("queued", "QUEUED_THERE: now run the e2e suite.", true);
    if (stop) {
      yield* a.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop"),
        threadId,
      });
    }
    yield* Queue.offer(releases, undefined);

    const moved = (yield* until(
      a.orchestrator,
      threadId,
      (projection) => projection.thread.handoff?.state === "departed",
    )).thread.handoff;
    if (moved?.state !== "departed") return yield* Effect.die("not departed");
    const here = yield* a.orchestrator.getThreadProjection(threadId);
    expect(here.runs.find((run) => run.userMessageId === "message:queued")?.status).toBe(
      "cancelled",
    );
    const there = stop
      ? yield* until(b.orchestrator, moved.threadId, (projection) =>
          projection.runs.some((run) => run.status === "queued"),
        )
      : yield* idle(b.orchestrator, moved.threadId);
    const carried = there.messages.filter((message) => message.text.includes("QUEUED_THERE"));
    expect(carried).toHaveLength(1);
    const [attachment] = carried[0]?.attachments ?? [];
    expect(attachment).toMatchObject({ type: "image", name: "failure.png" });
    expect(attachment?.id.startsWith("pending-")).toBe(false);
    const bytes = yield* fs.readFile(path.join(b.config.attachmentsDir, `${attachment?.id}.png`));
    expect([...bytes]).toEqual([1, 2, 3, 4]);
    return { turns: yield* Ref.get(turns), there };
  });

it.live(
  "the user's move mid-turn waits for the turn to end, and a message queued meanwhile runs there with its image",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { turns } = yield* moveMidTurn(false);
        // It ran there once, as a turn of its own, and not again here.
        expect(turns.at(-1)?.text).toContain("QUEUED_THERE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a queue stopped while its thread waits to move arrives held", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { turns, there } = yield* moveMidTurn(true);
      expect(turns.some((turn) => turn.text.includes("QUEUED_THERE"))).toBe(false);
      expect(there.runs).toMatchObject([{ status: "queued", queueHeld: true }]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a thread moved after its turn was stopped lands with the move recorded and no synthetic reply",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");

        const running = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
        const activeRun = (yield* until(a.orchestrator, threadId, (projection) =>
          projection.runs.some((run) => run.status === "running"),
        )).runs.at(-1)!;
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            {
              id: EventId.make("event:interrupted-command"),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:interrupted-command"),
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 50,
                status: "completed",
                title: "Ran command",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "command_execution",
                input: "git commit -m 'partial work'",
                output: "[main abc1234] partial work",
                exitCode: 0,
              },
            },
            {
              id: EventId.make("event:interrupted-file-change"),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("item:interrupted-file-change"),
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 51,
                status: "completed",
                title: "Changed files",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "file_change",
                fileName: "hosts/david-mb/misc/screen-studio.nix",
                additions: 45,
                deletions: 0,
              },
            },
          ],
        });
        yield* a.orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:stop-before-move"),
          threadId,
        });
        yield* Queue.offer(releases, undefined);
        yield* Fiber.join(running);
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.runs.some((run) => run.id === activeRun.id && run.status === "interrupted"),
        );

        const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        expect(moved.state).toBe("departed");
        if (moved.state !== "departed") return;

        const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
        expect(there.runs).toEqual([]);
        expect(there.messages.some((message) => message.text.includes("partial work"))).toBe(false);
        expect(there.messages.at(-1)).toMatchObject({ role: "user", runId: null });
        expect(isThreadMoveMessage(there.messages.at(-1)!)).toBe(true);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.effect(
  "Auto sends a subagent to the idle box on its parent's commit, and its work comes back",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const worked = yield* Deferred.make<void>();
        const b = yield* serveBox(
          boxRepo,
          path.join(root, "box-state"),
          boxTurns,
          undefined,
          { ...box, capabilities: { ...box.capabilities, delegatedWork: true } },
          Deferred.await(worked),
        );
        const lost = yield* Ref.make(1);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, Effect.never, lost);
        yield* linkTo(a.links, b, "full-access");
        // The parent is on a commit no remote has, with an edit it has not committed.
        yield* fileSystem.writeFileString(path.join(laptopRepo, "parent.ts"), "export {};\n");
        yield* git(laptopRepo, ["add", "."]);
        yield* git(laptopRepo, ["commit", "--quiet", "-m", "parent: unpushed"]);
        const parentTip = (yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim();
        yield* fileSystem.writeFileString(path.join(laptopRepo, "draft.ts"), "export {};\n");
        yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );

        yield* a.settings.updateSettings({
          autoPlacement: { enabled: true, weights: {}, changedAt: 1 },
        });
        const scope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session:laptop",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        };
        const send = (task: string) =>
          a.delegation.delegateToLeastBusy(
            scope,
            { task, isolation: "worktree", clientRequestId: task },
            {
              runs: { modelSelection },
              runtimeMode: "full-access",
              interactionMode: "default",
            },
          );
        expect(yield* send("Test the app on localhost:3000.")).toBeNull();
        // The launch arrives and its reply is lost. Repeats, even two at once and with Auto off
        // and the brief gone since, find the subagent it started.
        const brief = path.join(root, "brief.md");
        yield* fileSystem.writeFileString(brief, "Add fix.ts.\n");
        const fix = `Follow ${brief}.`;
        expect((yield* Effect.flip(send(fix))).code).toBe("orchestration_error");
        yield* fileSystem.remove(brief);
        yield* a.settings.updateSettings({
          autoPlacement: { enabled: false, weights: {}, changedAt: 2 },
        });
        const [first, second] = yield* Effect.all([send(fix), send(fix)], {
          concurrency: "unbounded",
        });
        const { taskId } = first!;
        expect(second).toEqual({ taskId });
        expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
        const taskOf = (projection: OrchestrationV2ThreadProjection) =>
          projection.subagents.find((task) => task.id === taskId);
        const child = taskOf(yield* a.orchestrator.getThreadProjection(threadId))!.remoteChild!;
        const checkout = (yield* b.orchestrator.getThreadProjection(child.threadId)).thread
          .worktreePath!;
        expect((yield* git(checkout, ["rev-parse", "HEAD"])).trim()).toBe(parentTip);
        expect(yield* git(checkout, ["status", "--porcelain"])).toBe("");

        yield* fileSystem.writeFileString(path.join(checkout, "fix.ts"), "export {};\n");
        yield* git(checkout, ["add", "."]);
        yield* git(checkout, ["commit", "--quiet", "-m", "child: fix"]);
        const done = yield* until(
          a.orchestrator,
          threadId,
          (projection) => taskOf(projection)?.result != null,
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.succeed(worked, undefined);
        const task = taskOf(yield* Fiber.join(done))!;

        expect(task.status).toBe("completed");
        expect(task.result).toBe(
          `box replied.\n\nIts work is on the local branch ${child.returnBranch}, not merged.`,
        );
        expect(yield* git(laptopRepo, ["log", "--format=%s", `HEAD..${child.returnBranch}`])).toBe(
          "child: fix\n",
        );
        // Once the thread there goes on, its checkout no longer holds this answer's work alone.
        yield* b.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:follow-up"),
          threadId: child.threadId,
          messageId: MessageId.make("message:follow-up"),
          text: "Now something else.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* until(b.orchestrator, child.threadId, ({ runs }) => runs[1]?.startedAt != null);
        const collected = yield* a.forwarding
          .call(scope, ProjectToolkit.tools.t3_delegated_work, box.environmentId, {
            action: "collect",
            threadId: child.threadId,
            runId: child.runId!,
            workId: "0123456789abcdef",
          })
          .pipe(Effect.flip);
        expect(collected.message).toContain("went on with a later message");
        // The parent's own checkout is untouched.
        expect((yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim()).toBe(parentTip);
        expect(yield* git(laptopRepo, ["status", "--porcelain"])).toBe("?? draft.ts\n");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.effect("Auto sends a review to the idle box in a copy of its parent's checkout", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns, undefined, {
        ...box,
        capabilities: { ...box.capabilities, delegatedWork: true },
      });
      const a = yield* makeLaptop(laptopRepo, laptopTurns, Effect.never);
      yield* linkTo(a.links, b, "full-access");
      // Others pushed since the box last fetched.
      const seed = path.join(root, "seed");
      yield* git(seed, ["commit", "--quiet", "--allow-empty", "-m", "others: pushed"]);
      yield* git(seed, ["push", "--quiet", "origin", "main"]);
      yield* git(laptopRepo, ["switch", "--quiet", "-c", "t3/other"]);
      yield* git(laptopRepo, ["commit", "--quiet", "--allow-empty", "-m", "other: unpushed"]);
      const other = (yield* git(laptopRepo, ["rev-parse", "--short", "HEAD"])).trim();
      yield* git(laptopRepo, ["switch", "--quiet", "-c", "t3/feature", "main"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, ".gitignore"), "notes/\n");
      yield* fileSystem.makeDirectory(path.join(laptopRepo, "notes"));
      yield* fileSystem.writeFileString(path.join(laptopRepo, "notes/plan.md"), "plan\n");
      yield* git(laptopRepo, ["add", "."]);
      yield* git(laptopRepo, ["commit", "--quiet", "-m", "parent: unpushed"]);
      const parentTip = (yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim();
      yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      );
      yield* a.settings.updateSettings({
        autoPlacement: { enabled: true, weights: {}, changedAt: 1 },
      });
      const review = (task: string) =>
        a.delegation.delegateToLeastBusy(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session:laptop",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          { task, role: "review" },
          {
            runs: { modelSelection },
            runtimeMode: "full-access",
            interactionMode: "default",
            copyOf: { cwd: laptopRepo, branch: "t3/feature" },
          },
        );

      // A copy would lack each of these.
      expect(yield* review("Review origin/main...t3/other.")).toBeNull();
      expect(yield* review("Review origin/main...refs/heads/t3/other.")).toBeNull();
      expect(yield* review(`Review commit ${other}.`)).toBeNull();
      expect(yield* review(`Check it against ${laptopRepo}/notes/plan.md.`)).toBeNull();
      yield* git(laptopRepo, ["remote", "add", "upstream", path.join(root, "seed")]);
      expect(yield* review("Review refs/remotes/upstream/main...HEAD.")).toBeNull();
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);

      yield* fileSystem.writeFileString(path.join(laptopRepo, "app.ts"), "// edited\n");
      yield* fileSystem.writeFileString(path.join(laptopRepo, "draft.ts"), "export {};\n");
      const task = `Review origin/main...t3/feature (${parentTip}) in ${laptopRepo}, see ${laptopRepo}/app.ts:1.`;
      const { taskId } = (yield* review(task))!;
      const { subagents } = yield* a.orchestrator.getThreadProjection(threadId);
      const placed = subagents.find(({ id }) => id === taskId)!;
      expect(placed.prompt).toContain(laptopRepo);
      const there = yield* b.orchestrator.getThreadProjection(placed.remoteChild!.threadId);
      const checkout = there.thread.worktreePath!;
      const asked = there.messages[0]!.text;
      expect(asked).toContain(`in ${checkout}, see ${checkout}/app.ts:1.`);
      expect(asked).toContain("HEAD is its branch t3/feature");
      expect(asked).not.toContain(laptopRepo);
      expect((yield* git(checkout, ["rev-parse", "HEAD"])).trim()).toBe(parentTip);
      expect(yield* git(checkout, ["status", "--porcelain"])).toBe(" M app.ts\n?? draft.ts\n");
      expect(placed.remoteChild).not.toHaveProperty("returnBranch");
      expect(
        (yield* git(checkout, ["diff", "--stat", `HEAD`, yield* copiedEdits(checkout)])).trim(),
      ).toContain("2 files changed");
      expect(yield* git(checkout, ["log", "-1", "--format=%s", "origin/main"])).toBe(
        "others: pushed\n",
      );

      // The review of a checkout the parent made beside its own.
      const beside = path.join(root, "beside");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", beside, "t3/other"]);
      expect(yield* review(`Compare ${beside} with ${laptopRepo}.`)).toBeNull();
      const second = (yield* review(`Review the change in ${beside}.`))!;
      const { threadId: secondThere } = (yield* a.orchestrator.getThreadProjection(
        threadId,
      )).subagents.find(({ id }) => id === second.taskId)!.remoteChild!;
      const { thread } = yield* b.orchestrator.getThreadProjection(secondThere);
      expect(yield* git(thread.worktreePath!, ["log", "-1", "--format=%s"])).toBe(
        "other: unpushed\n",
      );

      // Files outside the checkout go along, with those their briefs name.
      const home = path.join(root, "home");
      const write = (name: string, text: string) =>
        fileSystem
          .makeDirectory(path.dirname(path.join(home, name)), { recursive: true })
          .pipe(Effect.andThen(fileSystem.writeFileString(path.join(home, name), text)));
      const fromHome = (task: string) =>
        review(task).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      yield* write("brief.md", `Look at ~/shots/ and at ${laptopRepo}/app.ts.\n`);
      yield* write("shots/.DS_Store", "");
      yield* write("shots/first/a.log", "shot\n");
      yield* write(".ssh/key", "secret\n");
      yield* write("Library/key.db", "secret\n");
      yield* fileSystem.symlink(path.join(home, ".ssh/key"), path.join(home, "key.txt"));
      yield* write("served.md", "The app runs on localhost:3000.\n");
      yield* write("mac.md", "Open it in the iOS simulator.\n");
      yield* write("lost.md", "Follow ~/gone.md.\n");
      yield* write("whole/.env", "TOKEN=secret\n");
      yield* fileSystem.makeDirectory(path.join(home, "out"));
      for (const name of [
        ".ssh/key",
        "Library/key.db",
        "key.txt",
        "whole",
        "served.md",
        "mac.md",
        "lost.md",
        "out/",
        "gone.md",
        "",
        "../beside/app.ts",
        "shots/ and write ~/shots/report.md",
      ]) {
        expect(yield* fromHome(`Read ~/${name} first.`), name).toBeNull();
      }
      expect(yield* fromHome('Read "~/shots of/first.md".')).toBeNull();
      yield* fileSystem.symlink(path.join(home, "shots/first/a.log"), path.join(home, "a.log"));
      const third = (yield* fromHome(`Follow ~/brief.md, then see ${home}/a.log:1.`))!;
      const { threadId: thirdThere, placement } = (yield* a.orchestrator.getThreadProjection(
        threadId,
      )).subagents.find(({ id }) => id === third.taskId)!.remoteChild!;
      expect(placement).toContain(`your commit ${parentTip.slice(0, 7)}, which went along`);
      expect(placement).toContain("what it changes in them stays there");
      const { messages } = yield* b.orchestrator.getThreadProjection(thirdThere);
      const [, brief, log] = /^Follow (\S+), then see (\S+):1\.$/m.exec(messages[0]!.text)!;
      expect(messages[0]!.text).toContain(`${home}/brief.md is ${brief},`);
      expect(brief).not.toContain(home);
      const shots = /\/shots is ([^,]+?)[,.] /.exec(messages[0]!.text)![1]!;
      expect(yield* fileSystem.readDirectory(shots, { recursive: true })).toEqual([
        "first",
        "first/a.log",
      ]);
      expect(yield* fileSystem.readFileString(brief!)).toContain("Look at ~/shots/");
      expect((yield* fileSystem.lstat(log!)).type).toBe("File");
      expect(yield* fileSystem.readFileString(log!)).toBe("shot\n");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.effect("Auto brings the project to an idle box that lacks it, for the next review", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, origin } = yield* makeRepos;
      // A fork, which its clone on the box knows without the original as `upstream`.
      const forkUrl = "git@github.com:me/handoff-app.git";
      yield* git(laptopRepo, ["remote", "rename", "origin", "upstream"]);
      yield* git(laptopRepo, ["remote", "add", "origin", forkUrl]);
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.stubEnv("GIT_CONFIG_COUNT", "1");
          vi.stubEnv("GIT_CONFIG_KEY_0", `url.${origin}.insteadOf`);
          vi.stubEnv("GIT_CONFIG_VALUE_0", forkUrl);
        }),
        () => Effect.sync(() => vi.unstubAllEnvs()),
      );
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      // The original's clone there is another repository: its `main` is not the fork's.
      const original = path.join(root, "original");
      yield* git(root, ["clone", "--quiet", origin, original]);
      const originalUrl = "https://github.com/company/handoff-app.git";
      yield* git(original, ["remote", "set-url", "origin", originalUrl]);
      yield* git(laptopRepo, ["remote", "set-url", "upstream", originalUrl]);
      const projectsThere = [projectAt("project:original", original)];
      const b = yield* serveBox(root, path.join(root, "box-state"), turns, projectsThere, {
        ...box,
        capabilities: { ...box.capabilities, delegatedWork: true },
      });
      yield* b.toolSettings.updateSettings({
        addProjectBaseDirectory: path.join(root, "projects"),
        ghqCloneLayout: true,
      });
      const brought = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Effect.never,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        brought,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      );
      yield* a.settings.updateSettings({
        autoPlacement: { enabled: true, weights: {}, changedAt: 1 },
      });
      const review = a.delegation.delegateToLeastBusy(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session:laptop",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { task: "Review the change.", role: "review" },
        {
          runs: { modelSelection },
          runtimeMode: "full-access",
          interactionMode: "default",
          copyOf: { cwd: laptopRepo, branch: "main" },
        },
      );

      expect(yield* review).toBeNull();
      yield* Deferred.await(brought);
      const { taskId } = (yield* review)!;
      const { subagents } = yield* a.orchestrator.getThreadProjection(threadId);
      const { threadId: there } = subagents.find(({ id }) => id === taskId)!.remoteChild!;
      const checkout = (yield* b.orchestrator.getThreadProjection(there)).thread.worktreePath!;
      expect(
        yield* git(checkout, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      ).toBe(`${path.join(root, "projects/github.com/me/handoff-app/.git")}\n`);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.effect("Auto starts an agent's thread on the idle box, once for a repeated request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const lostReplies = yield* Ref.make(1);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns, Effect.never, lostReplies);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.providerTurns.some((turn) => turn.status === "running"),
      );
      yield* a.settings.updateSettings({
        autoPlacement: { enabled: true, weights: {}, changedAt: 1 },
      });
      const launch = (message: string, clientRequestId: string) =>
        a.delegation.launchOnLeastBusy(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session:laptop",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          {
            projectId: ProjectId.make("project:laptop"),
            title: "Fix the flake",
            message,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: {
              type: "worktree",
              baseRef: GitRefName.make("origin/main"),
              startFromOrigin: true,
            },
            clientRequestId,
            autoPlaced: true,
          },
        );

      expect(yield* launch(`Fix ${laptopRepo}/app.ts.`, "names-a-file-here")).toBeNull();
      expect((yield* Effect.flip(launch("Fix the flake.", "fix"))).message).toContain(
        `environment ${box.environmentId}`,
      );
      const started = yield* launch("Fix the flake.", "fix");
      expect(started).toMatchObject({ environmentId: box.environmentId, projectId: "project:box" });
      const { threads } = yield* b.orchestrator.getShellSnapshot();
      expect(threads).toMatchObject([{ title: "Fix the flake", autoPlaced: true }]);
      expect(started).toMatchObject({ threadId: threads[0]!.id });

      // A client starts its own thread there. It did not write its task on the laptop.
      yield* a.settings.updateSettings({
        autoPlacement: { enabled: true, weights: { [laptop.environmentId]: 0 }, changedAt: 2 },
      });
      const place = (projectId: ProjectId | undefined) =>
        a.delegation.placeForClient(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: undefined,
            client: { sessionId: "session:client", label: "Client", access: "full-access" },
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          { projectId, message: `Fix ${laptopRepo}/app.ts.`, runs: { modelSelection } },
        );
      const { environmentId } = box;
      expect(yield* place(ProjectId.make("project:laptop"))).toEqual({
        environmentId,
        label: box.label,
        projectId: "project:box",
      });
      expect(yield* place(undefined)).toEqual({ environmentId, label: box.label });

      // The agent lost that answer and asks again while the box is out of reach.
      yield* a.links.unlink(box.environmentId);
      expect((yield* Effect.flip(launch("Fix the flake.", "fix"))).message).toContain(
        `environment ${box.environmentId}`,
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
