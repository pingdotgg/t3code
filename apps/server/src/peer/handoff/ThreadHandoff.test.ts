import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  type ChatAttachment,
  ChatAttachmentId,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  linkOriginIsFenced,
  MessageId,
  NodeId,
  OrchestratorMcpFailure,
  OrchestrationMessageContext,
  OrchestrationV2TurnItem,
  type OrchestrationV2ThreadProjection,
  type Project,
  type TaskFolder,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import { NoiseCaller } from "../../auth/noiseTrust.ts";
import {
  createAttachmentId,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import { workspaceFixture } from "../../orchestration-v2/testkit/workspaceFixtures.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as RemoteDelegation from "../RemoteDelegation.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";
import * as PeerLinkRequests from "../PeerLinkRequests.ts";
import * as WorkspaceRepositoryResolver from "../../workspace/WorkspaceRepositoryResolver.ts";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  threadImportProjectSubpath: true,
  threadImportAttachments: true,
});
/** A destination from before imported messages could carry attachments. */
const legacyBox = descriptorOf("environment-box", "Box", { threadImportProjectSubpath: true });
/** A destination from before a project could be placed in a repository subdirectory. */
const noSubpathBox = descriptorOf("environment-old-box", "Old box", {
  threadImportAttachments: true,
});
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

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

/** Projects whose repository identity is read from their real checkouts, as the service does. */
const layerProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effect(
    ProjectService.ProjectService,
    Effect.gen(function* () {
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      return ProjectService.ProjectService.of({
        getById: (id: ProjectId) =>
          Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
        snapshot: Effect.succeed({ projects, updatedAt: projects[0]!.updatedAt }),
        listPage: () =>
          Effect.forEach(projects, (project) =>
            identities
              .resolve(project.workspaceRoot)
              .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
          ).pipe(Effect.map((listed) => ({ projects: listed, nextCursor: null }))),
      } as unknown as ProjectService.ProjectService["Service"]);
    }),
  );

/** What each test runs on: a test HTTP server, git, and Node. */
const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real orchestrator on an in-memory database, with a capturing provider. */
const layerOrchestration = (
  name: string,
  workspace: string | undefined,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  threadGroupsEnabled = false,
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
        ...(workspace === undefined ? {} : { cwd: workspace }),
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
    {
      databaseLayer: layerDatabase,
      threadGroupsEnabled,
      // Handoff tests drive turns explicitly rather than waking threads from background continuations.
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(
      Layer.merge(
        layerOrchestrator,
        // The MCP middleware reads this same service, and gates the `group` an import carries.
        ServerSettings.layerTest(threadGroupsEnabled ? { threadGroupsEnabled: true } : {}),
      ),
    ),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

const unusedServices = Layer.mergeAll(
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({ list: () => Effect.succeed([]) }),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
  Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/p" }),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(PeerForwarding.PeerForwarding)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  // The box takes moves; it never starts one.
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
);

/** The box: its real tools on a real /mcp, with uploads, on its own repo. */
const serveBox = (
  boxRepo: string,
  stateDir: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  projects: ReadonlyArray<Project> = [projectAt("project:box", boxRepo)],
  useThreadWorkingDirectory = false,
  descriptor: ExecutionEnvironmentDescriptor = box,
  threadGroupsEnabled = false,
) =>
  Effect.gen(function* () {
    // Resolved, as the server resolves a real state dir; macOS /var is a symlink.
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(stateDir, { recursive: true });
    const serverConfig = yield* builtServerConfig(yield* fileSystem.realPath(stateDir));
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(
          layerOrchestration(
            "box",
            useThreadWorkingDirectory ? undefined : boxRepo,
            captured,
            undefined,
            threadGroupsEnabled,
          ),
        ),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      // Not merged out: uploads are signed, stored and read with the served peer's own.
      Layer.provide(ServerSecretStore.layer.pipe(Layer.provideMerge(serverConfig))),
      // Imports claim attachments and spend their pending uploads.
      Layer.provide(DocumentText.layer),
      Layer.provideMerge(serverConfig),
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
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
    ).pipe(
      Layer.provide(
        HandoffImport.layer.pipe(
          Layer.provide(HandoffGit.layer),
          Layer.provide(WorkspaceRepositoryResolver.layer),
        ),
      ),
      Layer.provide(
        layerProjects(projects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          listWorktreePaths: () => Effect.succeed([]),
          execute: ({ operation, cwd, args }) =>
            Context.get(core, VcsProcess.VcsProcess)
              .run({ operation, cwd, args, command: "git" })
              .pipe(Effect.orDie),
        }),
      ),
      Layer.provide(unusedServices),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    const served = yield* servePeer(
      descriptor,
      tools,
      ServerHttp.layerAttachmentUploadRoute,
      serverConfig,
    ).pipe(Effect.provide(Layer.merge(layerCore, layerUploads)));
    // The served peer's /mcp reads its own auth-context settings, not the ones in `core`.
    if (threadGroupsEnabled) {
      yield* served.settings.updateSettings({ threadGroupsEnabled: true }).pipe(Effect.orDie);
    }
    return {
      ...served,
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      settings: Context.get(core, ServerSettings.ServerSettingsService),
    };
  });

/** The laptop: a real orchestrator with a thread mid-conversation, linked to the box. */
const makeLaptop = (
  laptopRepo: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  lostImportReplies?: Ref.Ref<number>,
  project: Project = projectAt("project:laptop", laptopRepo),
  suppressImportRun = false,
  pauseFirstPack?: Effect.Effect<void>,
  taskFolder?: TaskFolder,
  // Runs after each settle reads a thread's turns, before it acts on them.
  afterSettleReadsTurns?: Effect.Effect<void>,
  // Pretends to be an older peer that does not accept `threadImport`'s `group`.
  refuseGroupImport = false,
  threadGroupsEnabled = false,
  // Drops the first N import calls before they reach the peer, as a transport failure does.
  dropImportRequests?: Ref.Ref<number>,
  // Records every import call's arguments, so a test can read what the move actually sent.
  capturedImportInputs?: Ref.Ref<ReadonlyArray<unknown>>,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const serverConfig = yield* builtServerConfig({ prefix: "t3-handoff-laptop-" });
    const core = yield* layerOrchestration(
      "laptop",
      laptopRepo,
      captured,
      holdTurn,
      threadGroupsEnabled,
    ).pipe(
      Layer.provideMerge(ServerSecretStore.layer.pipe(Layer.provideMerge(serverConfig))),
      // The move reads this machine's attachments and spends its pending uploads.
      Layer.provideMerge(serverConfig),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const forwarding =
      lostImportReplies === undefined &&
      dropImportRequests === undefined &&
      capturedImportInputs === undefined &&
      !suppressImportRun &&
      !refuseGroupImport
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const peer = yield* PeerForwarding.PeerForwarding;
              return PeerForwarding.PeerForwarding.of({
                ...peer,
                call: (scope, tool, environmentId, input) =>
                  (dropImportRequests !== undefined && tool.name === "t3_thread_import"
                    ? Ref.getAndUpdate(dropImportRequests, (count) => Math.max(0, count - 1)).pipe(
                        Effect.flatMap((count) =>
                          count > 0
                            ? Effect.fail(
                                new OrchestratorMcpFailure({
                                  code: "orchestration_error",
                                  message: "The linked environment stopped answering.",
                                }),
                              )
                            : peer.call(scope, tool, environmentId, input),
                        ),
                      )
                    : refuseGroupImport &&
                        tool.name === "t3_thread_import" &&
                        typeof input === "object" &&
                        input !== null &&
                        "group" in input
                      ? Effect.fail(
                          new OrchestratorMcpFailure({
                            code: "invalid_request",
                            message:
                              "Invalid parameters for tool 't3_thread_import': Unknown arguments \"group\". Accepted arguments: source, projectId.",
                          }),
                        )
                      : peer.call(scope, tool, environmentId, input)
                  ).pipe(
                    Effect.tap(() =>
                      tool.name === "t3_thread_import" && capturedImportInputs !== undefined
                        ? Ref.update(capturedImportInputs, (inputs) => [...inputs, input])
                        : Effect.void,
                    ),
                    Effect.map((result) =>
                      suppressImportRun &&
                      tool.name === "t3_thread_import" &&
                      typeof result === "object" &&
                      result !== null
                        ? { ...result, runId: null }
                        : result,
                    ),
                    Effect.tap(() =>
                      tool.name === "t3_thread_import" && lostImportReplies !== undefined
                        ? Ref.getAndUpdate(lostImportReplies, (count) =>
                            Math.max(0, count - 1),
                          ).pipe(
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
      afterSettleReadsTurns === undefined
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
                          ? afterSettleReadsTurns
                          : Effect.void,
                      ),
                    );
                },
              });
            }),
          ).pipe(Layer.provide(Layer.succeedContext(core)));
    const layerHere = ThreadHandoff.layer.pipe(
      Layer.provideMerge(forwarding),
      Layer.provide(handoffGit),
      Layer.provide(
        Layer.mock(TaskFolders.TaskFolders)({
          find: (target) =>
            Effect.succeed(
              taskFolder !== undefined && target.startsWith(taskFolder.root) ? taskFolder : null,
            ),
        }),
      ),
      Layer.provide(
        layerProjects([project]).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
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
      linksSql: Context.get(linking, SqlClient.SqlClient),
      sink: Context.get(core, EventSink.EventSinkV2),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      projections: Context.get(core, ProjectionStore.ProjectionStoreV2),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
      settings: Context.get(core, ServerSettings.ServerSettingsService),
      config: Context.get(core, ServerConfig.ServerConfig),
    };
  });

const threadId = ThreadId.make("thread:laptop-login");

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const createThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  id = threadId,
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
    branch: null,
    worktreePath: laptopRepo,
  });

const seedThread = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, laptopRepo: string) =>
  Effect.gen(function* () {
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-login"),
      threadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Flaky login test",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: laptopRepo,
    });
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

it.live("refuses a multi-repository workspace before moving any work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopEnv = yield* makeLaptop(laptopRepo, turns);
      yield* createThread(laptopEnv, laptopRepo);
      const base = workspaceFixture({ projectId: ProjectId.make("project:laptop") });
      const workspace = {
        ...base,
        resources: base.resources.map((resource, i) =>
          i === 0 ? { ...resource, checkoutRoot: laptopRepo } : resource,
        ),
        bindings: base.bindings.map((binding, i) =>
          i === 0 ? { ...binding, executionPath: laptopRepo } : binding,
        ),
      };
      yield* laptopEnv.orchestrator.dispatch({
        type: "thread.workspace.bind",
        commandId: CommandId.make("command:bind-multi-repo"),
        threadId,
        expectedWorkspaceRevisionId: null,
        workspace,
      });
      const failure = yield* laptopEnv.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure.message).toContain("multiple repositories");
      const source = yield* laptopEnv.orchestrator.getThreadProjection(threadId);
      expect(source.thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("refuses a current checkout when the project tracks another folder", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { root, laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopEnv = yield* makeLaptop(laptopRepo, turns, undefined, undefined, {
        ...projectAt("project:laptop", laptopRepo),
        trackedFolders: [{ path: `${root}/external`, name: "external" }],
      });
      yield* createThread(laptopEnv, laptopRepo);
      const failure = yield* laptopEnv.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure.message).toContain("multiple repositories");
      expect(
        (yield* laptopEnv.orchestrator.getThreadProjection(threadId)).thread.handoff,
      ).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("refuses a current checkout with a nested repository discovered on disk", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { laptopRepo } = yield* makeRepos;
      const nested = path.join(laptopRepo, "nested");
      yield* fs.makeDirectory(nested);
      yield* git(nested, ["init", "--quiet"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* createThread(source, laptopRepo);
      const failure = yield* source.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failure.message).toContain("multiple repositories");
      expect(
        (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff,
      ).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("does not move a plain folder's conversation without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, boxRepo } = yield* makeRepos;
      const plain = path.join(root, "plain");
      yield* fs.makeDirectory(plain);
      yield* fs.writeFileString(path.join(plain, "notes.txt"), "untracked work");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(plain, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* createThread(source, plain);
      const failure = yield* source.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.flip);
      expect(failure.message).toContain("Git repository");
      expect(
        (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff?.state,
      ).not.toBe("departed");
      expect(yield* fs.readFileString(path.join(plain, "notes.txt"))).toBe("untracked work");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("preflight finds nothing to block a normal Git thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* createThread(source, laptopRepo);
      expect(yield* source.handoff.preflight(threadId)).toEqual({});
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("preflight refuses a folder that is not a Git repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root } = yield* makeRepos;
      const plain = path.join(root, "plain");
      yield* fs.makeDirectory(plain);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const source = yield* makeLaptop(plain, turns);
      yield* createThread(source, plain);
      const preflight = yield* source.handoff.preflight(threadId);
      expect(preflight.blockedReason).toContain("not a Git repository");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("preflight reports a multi-repository workspace", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* createThread(source, laptopRepo);
      const base = workspaceFixture({ projectId: ProjectId.make("project:laptop") });
      const workspace = {
        ...base,
        resources: base.resources.map((resource, i) =>
          i === 0 ? { ...resource, checkoutRoot: laptopRepo } : resource,
        ),
        bindings: base.bindings.map((binding, i) =>
          i === 0 ? { ...binding, executionPath: laptopRepo } : binding,
        ),
      };
      yield* source.orchestrator.dispatch({
        type: "thread.workspace.bind",
        commandId: CommandId.make("command:bind-multi-repo"),
        threadId,
        expectedWorkspaceRevisionId: null,
        workspace,
      });
      const preflight = yield* source.handoff.preflight(threadId);
      expect(preflight.blockedReason).toContain("multiple repositories");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("preflight reports an archived thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* createThread(source, laptopRepo);
      yield* source.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId,
      });
      expect((yield* source.handoff.preflight(threadId)).blockedReason).toBe(
        "Unarchive the thread to move it.",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("preflight reports a thread still held to a limited link", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* source.orchestrator.dispatch({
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
      expect((yield* source.handoff.preflight(threadId)).blockedReason).toContain("limited link");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("preflight reports background subagents still working", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* seedThread(source, laptopRepo);
      const records = yield* source.threads.getThreadRecords(threadId, ["providerThreads"]);
      const providerThread = records.providerThreads[0];
      if (providerThread === undefined) return yield* Effect.die("no provider thread");
      const now = yield* DateTime.now;
      yield* source.projections.apply({
        id: EventId.make("event:handoff-subagent"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          updatedAt: now,
          pendingBackgroundTasks: [
            { taskId: "native-task:review", kind: "subagent", description: "Review" },
          ],
        },
      });
      expect((yield* source.handoff.preflight(threadId)).blockedReason).toContain(
        "Background subagents",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const decodeMessageContext = Schema.decodeEffect(OrchestrationMessageContext);

/** One built config, as a layer with no requirements, so a peer's routes and tools share it. */
const builtServerConfig = (baseDirOrPrefix: string | { readonly prefix: string }) =>
  Layer.build(ServerConfig.layerTest(process.cwd(), baseDirOrPrefix)).pipe(
    Effect.map((context) =>
      Layer.succeed(ServerConfig.ServerConfig, Context.get(context, ServerConfig.ServerConfig)),
    ),
  );

/** A message a client wrote into the history without a run, as imported history looks. */
const appendHistoryMessage = (
  env: Effect.Success<ReturnType<typeof makeLaptop>>,
  input: {
    readonly id: string;
    readonly text: string;
    readonly at: DateTime.Utc;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly context?: OrchestrationMessageContext;
  },
) =>
  env.projections.apply({
    id: EventId.make(`event:${input.id}`),
    type: "message.updated",
    threadId,
    occurredAt: input.at,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: MessageId.make(input.id),
      threadId,
      runId: null,
      nodeId: null,
      role: "user",
      text: input.text,
      ...(input.context === undefined ? {} : { context: input.context }),
      attachments: input.attachments ?? [],
      streaming: false,
      createdAt: input.at,
      updatedAt: input.at,
    },
  });

/** Writes a source attachment where the move reads it. */
const writeSourceAttachment = (
  env: Effect.Success<ReturnType<typeof makeLaptop>>,
  input: { readonly attachmentId: string; readonly extension: string; readonly contents: string },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.makeDirectory(env.config.attachmentsDir, { recursive: true });
    const attachmentPath = `${env.config.attachmentsDir}/${input.attachmentId}.${input.extension}`;
    yield* fileSystem.writeFileString(attachmentPath, input.contents);
    expect(
      resolveAttachmentPathById({
        attachmentsDir: env.config.attachmentsDir,
        attachmentId: input.attachmentId,
      }),
    ).toBe(attachmentPath);
    return attachmentPath;
  });

it.live("moves a conversation with image and file attachments", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);
      const imageId = createAttachmentId(threadId, ".png");
      const imageOnlyId = createAttachmentId(threadId, ".png");
      const fileId = createAttachmentId(threadId, ".txt");
      expect(imageId).not.toBeNull();
      expect(imageOnlyId).not.toBeNull();
      expect(fileId).not.toBeNull();
      const imagePath = yield* writeSourceAttachment(source, {
        attachmentId: imageId!,
        extension: "png",
        contents: "IMAGE-BYTES",
      });
      yield* writeSourceAttachment(source, {
        attachmentId: imageOnlyId!,
        extension: "png",
        contents: "ONLY-IMAGE",
      });
      const filePath = yield* writeSourceAttachment(source, {
        attachmentId: fileId!,
        extension: "txt",
        contents: "FILE-BYTES",
      });
      const at = yield* DateTime.now;
      yield* appendHistoryMessage(source, {
        id: "message:attachments",
        text: "ATTACHMENT_MARKER: read both.",
        at,
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make(imageId!),
            name: "diagram.png",
            mimeType: "image/png",
            sizeBytes: 11,
          },
          {
            type: "file",
            id: ChatAttachmentId.make(fileId!),
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 10,
          },
        ],
      });
      yield* appendHistoryMessage(source, {
        id: "message:image-only",
        text: "",
        at,
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make(imageOnlyId!),
            name: "screenshot.png",
            mimeType: "IMAGE/PNG",
            sizeBytes: 10,
          },
        ],
      });

      const moved = yield* source.handoff.start({
        threadId,
        environmentId: box.environmentId,
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      const history = there.messages.find((message) => message.text.includes("ATTACHMENT_MARKER"));
      expect(history?.attachments).toHaveLength(2);
      const imageOnly = there.messages.find(
        (message) =>
          message.text === "" &&
          message.attachments.some((attachment) => attachment.name === "screenshot.png"),
      );
      expect(imageOnly?.attachments).toHaveLength(1);
      expect(imageOnly?.attachments[0]?.mimeType).toBe("image/png");
      for (const attachment of history?.attachments ?? []) {
        expect(parseThreadSegmentFromAttachmentId(attachment.id)).not.toBe("pending");
        expect(
          resolveAttachmentPathById({
            attachmentsDir: destination.config.attachmentsDir,
            attachmentId: attachment.id,
          }),
        ).not.toBeNull();
      }
      const image = history?.attachments.find((attachment) => attachment.type === "image");
      const file = history?.attachments.find((attachment) => attachment.type === "file");
      expect(
        yield* fileSystem.readFileString(
          resolveAttachmentPathById({
            attachmentsDir: destination.config.attachmentsDir,
            attachmentId: image!.id,
          })!,
        ),
      ).toBe("IMAGE-BYTES");
      expect(
        yield* fileSystem.readFileString(
          resolveAttachmentPathById({
            attachmentsDir: destination.config.attachmentsDir,
            attachmentId: file!.id,
          })!,
        ),
      ).toBe("FILE-BYTES");
      // The source keeps its own attachments; only the destination's pending uploads are spent.
      expect(yield* fileSystem.exists(imagePath)).toBe(true);
      expect(yield* fileSystem.exists(filePath)).toBe(true);
      const targetFiles = yield* fileSystem.readDirectory(destination.config.attachmentsDir);
      expect(targetFiles.some((name) => name.startsWith("pending-"))).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("caps one message's imported attachments at the schema's limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);
      const attachments: Array<ChatAttachment> = [];
      for (let index = 0; index < 21; index++) {
        const attachmentId = createAttachmentId(threadId, ".txt");
        expect(attachmentId).not.toBeNull();
        yield* writeSourceAttachment(source, {
          attachmentId: attachmentId!,
          extension: "txt",
          contents: `attachment ${index}`,
        });
        attachments.push({
          type: "file",
          id: ChatAttachmentId.make(attachmentId!),
          name: `notes-${index}.txt`,
          mimeType: "text/plain",
          sizeBytes: 20,
        });
      }
      const at = yield* DateTime.now;
      yield* appendHistoryMessage(source, {
        id: "message:many-attachments",
        text: "MANY_ATTACHMENTS_MARKER",
        at,
        attachments,
      });

      const moved = yield* source.handoff.start({
        threadId,
        environmentId: box.environmentId,
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      const history = there.messages.find((message) =>
        message.text.includes("MANY_ATTACHMENTS_MARKER"),
      );
      // The schema takes at most 20; the rest travel as notes instead of failing the import.
      expect(history?.attachments).toHaveLength(20);
      expect(history?.text).toContain("[Attachment omitted: notes-20.txt]");
      expect(history?.text).not.toContain("[Attachment omitted: notes-0.txt]");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("packs before uploading history attachments, so a failed pack uploads nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);
      const attachmentId = createAttachmentId(threadId, ".txt");
      expect(attachmentId).not.toBeNull();
      yield* writeSourceAttachment(source, {
        attachmentId: attachmentId!,
        extension: "txt",
        contents: "UNSENT",
      });
      const at = yield* DateTime.now;
      yield* appendHistoryMessage(source, {
        id: "message:before-failed-pack",
        text: "BEFORE_FAILED_PACK",
        at,
        attachments: [
          {
            type: "file",
            id: ChatAttachmentId.make(attachmentId!),
            name: "notes.txt",
            mimeType: "text/plain",
            sizeBytes: 6,
          },
        ],
      });
      // An LFS pointer in the working tree makes git.pack refuse before the conversation uploads.
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, "zz-large.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );

      const result = yield* Effect.result(
        source.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      expect(result._tag).toBe("Failure");
      const uploaded = yield* fileSystem
        .readDirectory(destination.config.attachmentsDir)
        .pipe(Effect.orElseSucceed(() => [] as Array<string>));
      expect(uploaded.filter((name) => name.startsWith("pending-"))).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("converts structured composer context to text when a thread moves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);
      const context = yield* decodeMessageContext({
        version: 1,
        records: [
          {
            version: 1,
            contextId: "ctx-skill",
            label: "t3-fork-sync",
            kind: "skill",
            name: "t3-fork-sync",
          },
          {
            version: 1,
            contextId: "ctx-mention",
            label: "src/login.ts",
            kind: "mention",
            path: "src/login.ts",
          },
        ],
      });
      yield* appendHistoryMessage(source, {
        id: "message:context",
        text: "CONTEXT_MARKER: use these.",
        at: yield* DateTime.now,
        context,
      });

      const moved = yield* source.handoff.start({
        threadId,
        environmentId: box.environmentId,
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      const history = there.messages.find((message) => message.text.includes("CONTEXT_MARKER"));
      expect(history?.text).toContain("name: t3-fork-sync");
      expect(history?.text).toContain("path: src/login.ts");
      expect(history?.text).not.toContain("ctx-skill");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("truncates an overlong message instead of refusing the move", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);
      yield* appendHistoryMessage(source, {
        id: "message:overlong",
        text: `LONG_MESSAGE_START:${"x".repeat(250_000)}`,
        at: yield* DateTime.now,
      });

      const moved = yield* source.handoff.start({
        threadId,
        environmentId: box.environmentId,
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      const history = there.messages.find((message) => message.text.includes("LONG_MESSAGE_START"));
      expect(history).toBeDefined();
      expect(history!.text.length).toBeLessThanOrEqual(200_000);
      expect(history!.text).toContain("[… truncated during thread move]");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("keeps the newest messages when a conversation is too large to move whole", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);
      const base = yield* DateTime.now;
      for (let index = 0; index < 25; index++) {
        yield* appendHistoryMessage(source, {
          id: `message:long-${index}`,
          text: `LONG_${index}:${"x".repeat(200_000)}`,
          at: DateTime.add(base, { seconds: index }),
        });
      }

      const moved = yield* source.handoff.start({
        threadId,
        environmentId: box.environmentId,
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      const imported = there.messages.filter((message) => message.runId === null);
      expect(imported.length).toBeGreaterThan(0);
      expect(imported.length).toBeLessThanOrEqual(2_000);
      expect(imported[0]!.text.startsWith("[Earlier conversation history omitted")).toBe(true);
      expect(imported.some((message) => message.text.includes("LONG_24:"))).toBe(true);
      expect(imported.some((message) => message.text.includes("LONG_0:"))).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("degrades attachments to text when the destination cannot take them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        turns,
        undefined,
        false,
        legacyBox,
      );
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);
      const imageId = createAttachmentId(threadId, ".png");
      expect(imageId).not.toBeNull();
      const imagePath = yield* writeSourceAttachment(source, {
        attachmentId: imageId!,
        extension: "png",
        contents: "IMAGE-BYTES",
      });
      yield* appendHistoryMessage(source, {
        id: "message:legacy-attachment",
        text: "LEGACY_ATTACHMENT_MARKER",
        at: yield* DateTime.now,
        attachments: [
          {
            type: "image",
            id: ChatAttachmentId.make(imageId!),
            name: "diagram.png",
            mimeType: "image/png",
            sizeBytes: 11,
          },
        ],
      });

      const moved = yield* source.handoff.start({
        threadId,
        environmentId: box.environmentId,
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      const history = there.messages.find((message) =>
        message.text.includes("LEGACY_ATTACHMENT_MARKER"),
      );
      expect(history?.text).toContain("[Attachment omitted: diagram.png]");
      expect(history?.attachments).toEqual([]);
      // A destination that cannot take the file never receives it.
      expect(yield* fileSystem.exists(imagePath)).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("retries an upload answered with a temporary gateway error", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const fetch = yield* FetchHttpClient.Fetch;
      let failedOnce = false;
      const source = yield* makeLaptop(laptopRepo, turns).pipe(
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
          const url = new URL(String(input));
          if (!url.pathname.startsWith("/api/attachments/upload/")) return fetch(input, init);
          if (!failedOnce) {
            failedOnce = true;
            return Promise.resolve(new Response("try later", { status: 503 }));
          }
          return fetch(input, init);
        }),
      );
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);

      const moved = yield* source.handoff.start({
        threadId,
        environmentId: box.environmentId,
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("cancels a move that is already departing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const source = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        false,
        Deferred.succeed(packaging, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      );
      yield* linkTo(source.links, destination, "full-access");
      yield* createThread(source, laptopRepo);
      const request = yield* source.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      expect((yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departing",
      );

      yield* source.handoff.cancel({ threadId });
      expect(
        (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff,
      ).toBeUndefined();
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.await(request);
      expect(
        (yield* destination.orchestrator.getShellSnapshot()).threads.some((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("fails an unconfirmed import the destination says was never created", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(source.links, destination, "full-access");
      yield* createThread(source, laptopRepo);
      yield* source.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:unconfirmed"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "handoff-unconfirmed",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:missing"),
          confirmingImport: true,
        },
      });

      yield* source.handoff.settle(threadId);
      const after = (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(after).toMatchObject({ state: "failed" });
      expect(after?.state === "failed" ? after.lastError : "").toContain(
        "The project was not found.",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("keeps the continuation prompt visible when the imported first run did not start", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const source = yield* makeLaptop(laptopRepo, turns, undefined, undefined, undefined, true);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);
      const result = yield* source.handoff.start({ threadId, environmentId: box.environmentId });
      expect(result.state).toBe("departed");
      if (result.state !== "departed") return;
      expect(result.continuationPrompt).toContain("Continue where it left off");
      expect(
        (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff,
      ).toMatchObject({
        state: "departed",
        continuationPrompt: result.continuationPrompt,
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an ordinary host moves a thread over a saved link even when a Noise caller asks", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      // The saved link records no host pin, but this host has no Noise-only policy either.
      expect(
        yield* a.handoff.options(threadId).pipe(Effect.provideService(NoiseCaller, true)),
      ).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: "project:box",
          reason: null,
        },
      ]);

      const moved = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.provideService(NoiseCaller, true));
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a Noise-only host asks for a pin or trusted origin instead of claiming a saved link is asleep",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { laptopRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const a = yield* makeLaptop(laptopRepo, turns).pipe(
          Effect.provide(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_NOISE_ONLY: "true" } })),
          ),
        );
        // A link saved before this host became Noise-only, with no pin recorded.
        yield* a.linksSql`
          INSERT INTO peer_environment_links (
            environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
          ) VALUES (
            ${box.environmentId}, 'strict-secret', 'Box',
            ${JSON.stringify(["https://box.example.ts.net:8443"])}, 'full-access',
            '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 1
          )
        `;
        yield* createThread(a, laptopRepo);

        const options = yield* a.handoff.options(threadId);
        expect(options).toMatchObject([
          {
            environmentId: box.environmentId,
            label: "Box",
            reason: PeerLinks.NOISE_LINK_POLICY_BLOCKED,
          },
        ]);
        expect(options[0]?.reason).not.toBe("Not answering right now.");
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
        undefined,
        false,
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
  { lost: 0, subdirectory: false, checkoutRemoved: false },
  { lost: 2, subdirectory: false, checkoutRemoved: false },
  { lost: 0, subdirectory: true, checkoutRemoved: false },
  { lost: 2, subdirectory: false, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (subdirectory: $subdirectory, checkout removed: $checkoutRemoved)",
  ({ lost, subdirectory, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const subpath = subdirectory ? "apps/login" : "";
        const laptopProject = path.join(laptopRepo, subpath);
        const boxProject = path.join(boxRepo, subpath);
        if (subdirectory) {
          for (const project of [laptopProject, boxProject]) {
            yield* fileSystem.makeDirectory(project, { recursive: true });
            yield* fileSystem.writeFileString(path.join(project, "module.ts"), "export {};\n");
          }
        }
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(
          boxProject,
          path.join(root, "box-state"),
          boxTurns,
          undefined,
          subdirectory,
        );
        const dropped = yield* Ref.make(lost);
        const a = yield* makeLaptop(laptopProject, laptopTurns, undefined, dropped);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopProject);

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

        expect(yield* a.handoff.options(threadId)).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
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

        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          true,
        );
        const [firstTurn] = yield* Ref.get(boxTurns);
        expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree =
          there.thread.workspace?.resources[0]?.checkoutRoot ?? there.thread.worktreePath!;
        if (subdirectory) {
          expect(there.thread.workspace?.resources[0]?.ownership).toBe("managed");
          expect(there.thread.workspace?.bindings[0]?.relativeSubpath).toBe(subpath);
          expect(there.thread.worktreePath).toBe(path.join(worktree, subpath));
          expect(firstTurn?.cwd).toBe(there.thread.worktreePath);
          expect(yield* fileSystem.exists(path.join(worktree, subpath, "module.ts"))).toBe(true);
        }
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

it.live("a thread whose subagents were stopped moves with their task and their work", () =>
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
      // The thread's own turn ends; its subagent is still at work.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("subagents are still working");

      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = (yield* a.orchestrator.getThreadProjection(threadId)).subagents[0]!
        .childThreadId!;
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
      // Nothing here delivers the stop note to the thread, which is what clears the task.
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: stopped!.id,
      });
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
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
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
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

it.live("a thread on a branch ending in a nonbreaking space lands on that branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const branch = "topic\u00a0";
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", branch]);

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return expect.fail(`not departed: ${moved?.state}`);

      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.branch).toBe(branch);
      expect(yield* git(there.thread.worktreePath!, ["symbolic-ref", "--short", "HEAD"])).toBe(
        `${branch}\n`,
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move offers every checkout there that has the thread's repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const secondRepo = path.join(root, "box-second");
      yield* git(root, ["clone", "--quiet", boxRepo, secondRepo]);
      yield* git(secondRepo, [
        "remote",
        "set-url",
        "origin",
        "https://github.com/acme/handoff-app.git",
      ]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:box", boxRepo),
        projectAt("project:box-second", secondRepo),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      expect(yield* a.handoff.options(threadId)).toMatchObject([
        {
          environmentId: box.environmentId,
          projectId: null,
          projectSelectionRequired: true,
          projectChoices: [
            { id: "project:box", workspaceRoot: boxRepo },
            { id: "project:box-second", workspaceRoot: secondRepo },
          ],
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a destination that cannot place a project in a subdirectory is not offered", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const subpath = "apps/login";
      const laptopProject = path.join(laptopRepo, subpath);
      const boxProject = path.join(boxRepo, subpath);
      for (const project of [laptopProject, boxProject]) {
        yield* fs.makeDirectory(project, { recursive: true });
        yield* fs.writeFileString(path.join(project, "module.ts"), "export {};\n");
      }
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const old = yield* serveBox(
        boxProject,
        path.join(root, "old-box-state"),
        turns,
        undefined,
        undefined,
        noSubpathBox,
      );
      const source = yield* makeLaptop(laptopProject, turns);
      yield* linkTo(source.links, old, "full-access");
      yield* createThread(source, laptopProject);

      expect(yield* source.handoff.options(threadId)).toMatchObject([
        {
          environmentId: noSubpathBox.environmentId,
          projectId: null,
          reason: "Update the destination to move a project in a repository subdirectory.",
        },
      ]);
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
      expect(refused.message).toContain("limited link");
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

it.live.each([
  { status: 502, type: "text/html", body: "<!DOCTYPE html>Bad Gateway", retry: true },
  { status: 524, type: "text/html", body: "<!DOCTYPE html>Timed Out", retry: true },
  { status: 413, type: "text/plain", body: "Upload exceeds the destination limit.", retry: false },
  {
    status: 409,
    type: "text/plain",
    body: "Upload conflicts with destination.",
    retry: false,
    bounded: true,
  },
  {
    status: 401,
    type: "text/plain",
    body: "Upload authorization was rejected.",
    retry: false,
    reflectCredentials: true,
  },
  {
    status: 400,
    type: "text/plain",
    body: "Upload request was rejected.",
    retry: false,
    reflectCredentials: true,
    bounded: true,
  },
  { status: 403, type: "text/html", body: "<!DOCTYPE html>Forbidden", retry: false },
])(
  "persists an actionable upload failure for HTTP $status",
  ({ status, type, body, retry, bounded, reflectCredentials }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const fetch = yield* FetchHttpClient.Fetch;
        let bodyReads = 0;
        let uploadPath = "";
        let uploadAuthorization = "";
        const responseBody = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              bodyReads++;
              if (bounded && bodyReads === 1) {
                const firstChunk = reflectCredentials
                  ? `${body.padStart(992, " ")} ${uploadPath}`
                  : body.padEnd(1024, " ");
                controller.enqueue(new TextEncoder().encode(firstChunk));
                return;
              }
              controller.enqueue(
                new TextEncoder().encode(
                  reflectCredentials ? `${body} ${uploadAuthorization} ${uploadPath}` : body,
                ),
              );
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        const a = yield* makeLaptop(laptopRepo, turns).pipe(
          Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
            const url = new URL(String(input));
            if (!url.pathname.startsWith("/api/attachments/upload/")) return fetch(input, init);
            uploadPath = `${url.pathname}${url.search}`;
            uploadAuthorization = new Headers(init?.headers).get("authorization") ?? "";
            return Promise.resolve(
              new Response(responseBody, { status, headers: { "content-type": type } }),
            );
          }),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);

        const failed = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failed.message).toContain(`HTTP ${status}`);
        if (retry) expect(failed.message).toMatch(/try again/i);
        if (type === "text/html") expect(failed.message).not.toContain(body);
        else expect(failed.message).toContain(body);
        if (reflectCredentials) {
          expect(uploadAuthorization).toMatch(/^Bearer \S+$/);
          expect(failed.message).not.toContain(uploadAuthorization);
          expect(failed.message).not.toContain(uploadPath);
          if (bounded) expect(failed.message).not.toContain(uploadPath.slice(0, 31));
          else expect(failed.message).toContain("[redacted upload path]");
        }
        expect(bodyReads).toBe(type === "text/html" ? 0 : 1);
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "failed", lastError: failed.message });
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:after-upload-failure"),
          threadId,
          messageId: MessageId.make("message:after-upload-failure"),
          text: "Keep working here.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move refused because the worktree is unavailable releases the source thread", () =>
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
      const checkoutParent = path.join(root, "blocked-checkout");
      yield* fileSystem.writeFileString(checkoutParent, "not a directory");
      yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });

      const failed = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failed.message).toContain("A checkout already sits where this one would go.");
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

it.live(
  "a move whose branch diverged on the destination lands on a fallback branch without touching theirs",
  () =>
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
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
        const laptopTip = (yield* git(laptopRepo, ["rev-parse", "HEAD"])).trim();

        yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
        yield* git(boxRepo, ["add", "."]);
        yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
        const boxBranchTip = (yield* git(boxRepo, ["rev-parse", "fix/login"])).trim();
        yield* git(boxRepo, ["checkout", "--quiet", "main"]);

        const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
        expect(moved.state).toBe("departed");
        if (moved.state !== "departed") throw new Error("expected departed");
        const there = yield* b.orchestrator.getThreadProjection(moved.threadId);
        expect(there.thread.branch).toMatch(/^fix\/login-handoff-/);
        expect((yield* git(boxRepo, ["rev-parse", "fix/login"])).trim()).toBe(boxBranchTip);
        expect((yield* git(there.thread.worktreePath!, ["rev-parse", "HEAD"])).trim()).toBe(
          laptopTip,
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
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
        expect(yield* a.handoff.options(threadId)).toMatchObject([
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
        const askToMove = a.handoff.propose(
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
          {
            environmentId: EnvironmentId.make("unlinked-suggestion"),
            continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
          },
        );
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
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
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
      yield* seedThread(a, laptopFolder);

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
      const there = yield* idle(b.orchestrator, moved.threadId);
      const cwd = there.thread.worktreePath ?? boxFolder;
      expect(yield* fileSystem.exists(path.join(cwd, "notes.md"))).toBe(true);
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
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        trackLib(projectAt("project:laptop", laptopRepo), laptopLib),
      );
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
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, "app.ts"), "export const v = 2;\n");
      yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
      yield* git(boxRepo, ["add", "."]);
      yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "main"]);
      // A diverged branch alone now lands on a fallback branch instead of refusing (see the
      // fallback test above). Make the box unable to place any checkout so the retry is refused.
      const checkoutParent = path.join(root, "blocked-checkout");
      yield* fileSystem.writeFileString(checkoutParent, "not a directory");
      yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });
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

      yield* a.handoff.settle(threadId);

      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toMatchObject({ state: "failed" });
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);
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
          false,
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

it.live("a move keeps the thread's group, but lands ungrouped on a peer that rejects it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      // An older box refuses `group` during argument validation.
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        true,
        true,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.group.set",
        commandId: CommandId.make("command:group:join"),
        threadId,
        group: { id: "team", name: "Team" },
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a retried move resends the subagent branches stored on the bundle it already sent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      // The first import attempt never reaches the box; the retry after the source is gone does.
      const dropped = yield* Ref.make(2);
      const source = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        false,
        false,
        dropped,
      );
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);

      // A subagent worked in a checkout of its own.
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* git(own, ["add", "bisect.md"]);
      yield* git(own, ["commit", "--quiet", "-m", "Bisect the flake"]);
      const childId = ThreadId.make("thread:laptop-subagent");
      yield* source.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:laptop-subagent"),
        threadId: childId,
        projectId: ProjectId.make("project:laptop"),
        title: "Bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "sub/bisect",
        worktreePath: own,
      });
      const now = yield* DateTime.now;
      yield* source.sink.write({
        events: [
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:handoff-subagent-branch"),
            occurredAt: now,
            payload: {
              id: NodeId.make("native-task:handoff-subagent-branch"),
              threadId,
              runId: null,
              parentNodeId: NodeId.make("node:handoff-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: modelSelection.instanceId,
              providerThreadId: null,
              childThreadId: childId,
              nativeTaskRef: null,
              prompt: "Bisect the flake in your own checkout.",
              title: null,
              model: null,
              status: "completed",
              result: "Found the first bad commit.",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const failed = yield* source.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failed.message).toContain("stopped answering");
      const departing = (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(departing).toMatchObject({ state: "departing", confirmingImport: true });
      if (departing?.state !== "departing") return;
      const sentBranch = `t3code/moved/${departing.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(departing.sentBundle?.subagentBranches).toHaveLength(1);
      expect(departing.sentBundle?.subagentBranches?.[0]?.branch).toBe(sentBranch);
      expect(departing.sentBundle?.subagentBranches?.[0]?.commit).toEqual(expect.any(String));
      // The bundle always records all three keys, including the no-LFS case.
      expect(departing.sentBundle?.lfs).toBe(false);
      expect(departing.sentBundle?.subagentLfs).toBe(false);

      // The source checkout is gone before the retried import.
      yield* fileSystem.remove(laptopRepo, { recursive: true });
      yield* source.handoff.settle(threadId);

      const moved = (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      expect(there.thread.movedSubagentBranches).toEqual([sentBranch]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a reused sent bundle without subagent metadata imports the thread alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fetch = yield* FetchHttpClient.Fetch;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      // The first import attempt never reaches the box; the retry after the record was
      // downgraded does. The first upload succeeds, the retried one fails.
      const dropped = yield* Ref.make(2);
      const uploads = { fail: false };
      const source = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        false,
        false,
        dropped,
      ).pipe(
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
          const url = new URL(String(input));
          if (!uploads.fail || !url.pathname.startsWith("/api/attachments/upload/")) {
            return fetch(input, init);
          }
          return Promise.resolve(
            new Response("Upload exceeds the destination limit.", {
              status: 413,
              headers: { "content-type": "text/plain" },
            }),
          );
        }),
      );
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);

      // A subagent worked in a checkout of its own.
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* git(own, ["add", "bisect.md"]);
      yield* git(own, ["commit", "--quiet", "-m", "Bisect the flake"]);
      const childId = ThreadId.make("thread:laptop-subagent");
      yield* source.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:laptop-subagent"),
        threadId: childId,
        projectId: ProjectId.make("project:laptop"),
        title: "Bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "sub/bisect",
        worktreePath: own,
      });
      const now = yield* DateTime.now;
      yield* source.sink.write({
        events: [
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:handoff-subagent-branch"),
            occurredAt: now,
            payload: {
              id: NodeId.make("native-task:handoff-subagent-branch"),
              threadId,
              runId: null,
              parentNodeId: NodeId.make("node:handoff-root"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: modelSelection.instanceId,
              providerThreadId: null,
              childThreadId: childId,
              nativeTaskRef: null,
              prompt: "Bisect the flake in your own checkout.",
              title: null,
              model: null,
              status: "completed",
              result: "Found the first bad commit.",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });

      const failed = yield* source.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(failed.message).toContain("stopped answering");
      const departing = (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(departing).toMatchObject({ state: "departing", confirmingImport: true });
      if (departing?.state !== "departing" || departing.sentBundle === undefined) return;

      // A record made before the metadata keys existed: it has none of them.
      const oldBundle = {
        attachmentId: departing.sentBundle.attachmentId,
        branch: departing.sentBundle.branch,
        tip: departing.sentBundle.tip,
        snapshot: departing.sentBundle.snapshot,
      };
      yield* source.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:old-bundle"),
        threadId,
        expected: "departing",
        handoff: { ...departing, sentBundle: oldBundle },
      });

      // The source checkout is still there, so the retry packs the branch again; the upload
      // fails, so it reuses the old bundle, which never carried the branch. The thread still
      // lands, but nothing claims the subagent's newer commit went with it.
      uploads.fail = true;
      yield* source.handoff.settle(threadId);

      const moved = (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* idle(destination.orchestrator, moved.threadId);
      expect(there.thread.movedSubagentBranches).toBeUndefined();
      expect(there.thread.worktreePath).not.toBeNull();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move keeps the thread's group when the peer supports thread groups", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      // Thread groups is on at both ends: the destination must keep the group the import carries.
      const b = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        turns,
        undefined,
        false,
        box,
        true,
      );
      const imports = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        undefined,
        false,
        true,
        undefined,
        imports,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.group.set",
        commandId: CommandId.make("command:group:join"),
        threadId,
        group: { id: "team", name: "Team" },
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      // The import the move sent carries the thread's group, so a peer with Thread groups on
      // keeps it instead of landing the thread ungrouped.
      const withGroup = (yield* Ref.get(imports)).find(
        (input): input is { readonly group?: { readonly id: string; readonly name: string } } =>
          typeof input === "object" && input !== null && "group" in input,
      );
      expect(withGroup?.group).toEqual({ id: "team", name: "Team" });
      // And the destination keeps it on the thread it created.
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.group).toEqual({ id: "team", name: "Team" });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a manual recovery prompt keeps the LFS download guidance", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destination = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      // The destination accepts the thread but starts no first run, so the prompt is manual.
      const source = yield* makeLaptop(laptopRepo, turns, undefined, undefined, undefined, true);
      yield* linkTo(source.links, destination, "full-access");
      yield* seedThread(source, laptopRepo);

      // The moved work holds an LFS pointer the remote already carries, so the move proceeds.
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(laptopRepo, ["add", "asset.bin"]);
      yield* git(laptopRepo, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(laptopRepo, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);

      const result = yield* source.handoff.start({ threadId, environmentId: box.environmentId });
      expect(result.state).toBe("departed");
      if (result.state !== "departed") return;
      expect(result.continuationPrompt).toContain(
        "Git LFS files in this checkout arrived as pointers.",
      );
      expect(result.continuationPrompt).toContain("LFS endpoint already trusted on this machine");
      expect(
        (yield* source.orchestrator.getThreadProjection(threadId)).thread.handoff,
      ).toMatchObject({
        state: "departed",
        continuationPrompt: result.continuationPrompt,
      });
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
