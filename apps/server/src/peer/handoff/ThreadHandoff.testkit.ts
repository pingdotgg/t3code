// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentHttpApi,
  type AuthMcpClientAccess,
  type ExecutionEnvironmentDescriptor,
  MessageId,
  type OrchestrationV2ThreadProjection,
  OrchestratorMcpFailure,
  type Project,
  ProjectId,
  ProviderInstanceId,
  type TaskFolder,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../../auth/http.ts";
import * as McpOAuth from "../../auth/McpOAuth.ts";
import * as McpOAuthHttp from "../../auth/mcpOAuthHttp.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as CloudLink from "../../cloud/CloudLink.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../../mcp/McpSessionRegistry.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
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
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import * as PeerHttp from "../http.ts";
import * as PeerClientPairing from "../PeerClientPairing.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinkRequests from "../PeerLinkRequests.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment } from "../PeerLinks.testkit.ts";
import * as RemoteDelegation from "../RemoteDelegation.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

/** For toolkit tests that never move a thread: the services its tools declare. */
export const layerUnused = Layer.merge(
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(HandoffImport.HandoffImport)({}),
);

export const laptop = descriptorOf("environment-laptop", "Laptop");
export const box = descriptorOf("environment-box", "Box");
export const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

export const git = (cwd: string, args: ReadonlyArray<string>) =>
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
export const makeRepos = Effect.gen(function* () {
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

export const projectAt = (id: string, workspaceRoot: string): Project => ({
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

/** What each test runs on: git and Node. Each environment listens on a server of its own. */
export const layerTestHost = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/**
 * In memory, or in `file` so that building the same layer again over it is a restart. Each
 * database gets a file of its own: two clients writing one file would contend for its lock.
 */
const layerDatabase = (file: string | undefined) =>
  file === undefined
    ? SqlitePersistence.layerMemory
    : SqlitePersistence.layerFromPath(file).pipe(Layer.provide(NodeServices.layer));

/** A real orchestrator with a capturing provider, on `databaseFile` or in memory. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  options: {
    readonly holdTurn?: Effect.Effect<void> | undefined;
    readonly databaseFile: string | undefined;
  },
) => {
  const database = layerDatabase(options.databaseFile);
  const layerStores = Layer.mergeAll(
    database,
    EventStore.layer.pipe(Layer.provideMerge(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database)),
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
        ...(options.holdTurn === undefined ? {} : { holdTurn: options.holdTurn }),
      }),
    ),
    { databaseLayer: database },
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(database))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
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
  // The served tools only take moves; the environment's own ThreadHandoff starts them.
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
);

class EnvironmentApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .add(EnvironmentHttpApi.groups.peerLink) {}

/**
 * `servePeer` from the peer testkit, with its sessions kept in `stateDir` and listening on
 * `port`: a link made to it still holds once it is built again there.
 */
const serve = <E, R, E2, R2, E3>(input: {
  readonly descriptor: ExecutionEnvironmentDescriptor;
  readonly tools: Layer.Layer<never, E, R>;
  readonly routes: Layer.Layer<never, E2, R2>;
  readonly config: Layer.Layer<ServerConfig.ServerConfig, E3>;
  readonly databaseFile: string | undefined;
  readonly port: number;
}) =>
  Effect.gen(function* () {
    const authContext = yield* EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provideMerge(ServerSettings.layerTest({ linkedEnvironmentsEnabled: true })),
      Layer.provide(layerDatabase(input.databaseFile)),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provideMerge(input.config),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.fresh,
      Layer.build,
    );
    const layerEnvironment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(input.descriptor.environmentId),
      getDescriptor: Effect.succeed(input.descriptor),
    });
    const layerRoutes = Layer.mergeAll(
      HttpApiBuilder.layer(EnvironmentApi).pipe(
        Layer.provide(
          McpOAuthHttp.layer.pipe(
            Layer.provide(McpOAuth.layer),
            Layer.provide(
              Layer.mock(CloudLink.CloudLink)({
                linkState: () =>
                  Effect.succeed({
                    linked: false,
                    cloudUserId: null,
                    relayUrl: null,
                    relayIssuer: null,
                    publishAgentActivity: false,
                  }),
              }),
            ),
          ),
        ),
        Layer.provide(PeerHttp.layer.pipe(Layer.provide(PeerClientPairing.layerIssuer))),
        Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
      ),
      McpHttpServer.layerMcpTransport(input.tools).pipe(
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        Layer.provide(McpOAuth.layerMcpClientAuthenticator),
      ),
      input.routes,
    ).pipe(Layer.provide(layerEnvironment), Layer.provide(Layer.succeedContext(authContext)));
    const listening = yield* HttpRouter.serve(layerRoutes, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(() => NodeHttp.createServer(), {
          port: input.port,
          host: "127.0.0.1",
        }),
      ),
      Layer.provide(Layer.succeedContext(authContext)),
      Layer.fresh,
      Layer.build,
    );
    const address = Context.get(listening, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    return {
      url: `http://127.0.0.1:${address.port}`,
      port: address.port,
      auth: Context.get(authContext, EnvironmentAuth.EnvironmentAuth),
    };
  });

/** Wraps forwarding so the first `lost` import replies never arrive, after the import ran there. */
const layerLosingImportReplies = (lost: Ref.Ref<number>) =>
  Layer.effect(
    PeerForwarding.PeerForwarding,
    Effect.gen(function* () {
      const peer = yield* PeerForwarding.PeerForwarding;
      return PeerForwarding.PeerForwarding.of({
        ...peer,
        call: (scope, tool, environmentId, input) =>
          peer.call(scope, tool, environmentId, input).pipe(
            Effect.tap(() =>
              tool.name === "t3_thread_import"
                ? Ref.getAndUpdate(lost, (count) => Math.max(0, count - 1)).pipe(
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

const layerPausingFirstPack = (pause: Effect.Effect<void>) =>
  Layer.effect(
    HandoffGit.HandoffGit,
    Effect.gen(function* () {
      const handoffGit = yield* HandoffGit.HandoffGit;
      const first = yield* Ref.make(true);
      return HandoffGit.HandoffGit.of({
        ...handoffGit,
        pack: (input) =>
          Ref.getAndSet(first, false).pipe(
            Effect.flatMap((paused) => (paused ? pause : Effect.void)),
            Effect.andThen(handoffGit.pack(input)),
          ),
      });
    }),
  ).pipe(Layer.provide(HandoffGit.layer));

export interface EnvironmentOptions {
  /** The temp directory the test works in; the environment keeps its state under it. */
  readonly root: string;
  readonly repo: string;
  readonly captured: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  /** Its projects; one at `repo`, `project:<name>`, by default. */
  readonly projects?: ReadonlyArray<Project>;
  /** Holds each turn open until this completes. */
  readonly holdTurn?: Effect.Effect<void>;
  /** While positive, an import reply is lost after the import ran there, and it counts down. */
  readonly lostImportReplies?: Ref.Ref<number> | undefined;
  /** Runs before the first move is packaged, so a test can act mid-move. */
  readonly pauseFirstPack?: Effect.Effect<void>;
  /**
   * Keeps its databases on disk under `root`. Built again with the same `root` and the `port`
   * it listened on, it is the same environment after a restart, and its links still hold.
   */
  readonly durable?: boolean;
  readonly port?: number;
  readonly taskFolder?: TaskFolder;
  readonly afterSettleReadsTurns?: Effect.Effect<void>;
}

/**
 * An environment as a server runs it: a real orchestrator, its real tools on a real /mcp
 * with uploads, links of its own, and the ThreadHandoff that moves its threads.
 */
export const makeEnvironment = (
  descriptor: ExecutionEnvironmentDescriptor,
  options: EnvironmentOptions,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const name = descriptor.label.toLowerCase();
    const stateDir = path.join(options.root, `${name}-state`);
    const databaseFile = (database: string) =>
      options.durable === true ? path.join(stateDir, `${database}.sqlite`) : undefined;
    const projects = options.projects ?? [projectAt(`project:${name}`, options.repo)];
    const layerConfig = ServerConfig.layerTest(process.cwd(), stateDir).pipe(
      Layer.provide(NodeServices.layer),
    );
    // Uploads are signed, stored and read with the environment's own secrets and directories.
    const layerSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(NodeServices.layer),
    );
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(
          layerOrchestration(name, options.repo, options.captured, {
            holdTurn: options.holdTurn,
            databaseFile: databaseFile("orchestration"),
          }),
        ),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provide(layerSecrets),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(layerSecrets),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
    ).pipe(
      Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
      Layer.provide(
        layerProjects(projects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          listWorktreePaths: () => Effect.succeed([]),
        }),
      ),
      Layer.provide(unusedServices),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(PendingUploadOwners.layer),
      Layer.provide(NodeCrypto.layer),
    );
    const served = yield* serve({
      descriptor,
      tools,
      routes: ServerHttp.layerAttachmentUploadRoute,
      config: layerConfig,
      databaseFile: databaseFile("auth"),
      port: options.port ?? 0,
    }).pipe(Effect.provide(Layer.merge(layerCore, layerUploads)));

    // Never the developer's own open initiatives: they would hold real checkouts.
    const initiativesDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-handoff-initiatives-",
    });
    const linksFile = databaseFile("links");
    const linking = yield* layerLinkingEnvironment(
      descriptor,
      layerSecrets,
      linksFile === undefined ? SqlitePersistence.layerMemory : layerDatabase(linksFile),
    ).pipe(Layer.build);
    const afterSettleReadsTurns = options.afterSettleReadsTurns;
    const threadsHere =
      afterSettleReadsTurns === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                getThreadRecords: (id, kinds, query) => {
                  const read: ReadonlyArray<string> = kinds;
                  return threads
                    .getThreadRecords(id, kinds, query)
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
          ).pipe(Layer.provide(layerCore));
    const here = yield* ThreadHandoff.layer.pipe(
      Layer.provideMerge(
        options.lostImportReplies === undefined
          ? PeerForwarding.layer
          : layerLosingImportReplies(options.lostImportReplies),
      ),
      Layer.provide(
        options.pauseFirstPack === undefined
          ? HandoffGit.layer
          : layerPausingFirstPack(options.pauseFirstPack),
      ),
      Layer.provide(
        layerProjects(projects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(descriptor.environmentId),
          getDescriptor: Effect.succeed(descriptor),
        }),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(threadsHere),
      Layer.provide(layerCore),
      Layer.provide(
        Layer.mock(TaskFolders.TaskFolders)({
          find: (target) =>
            Effect.succeed(
              options.taskFolder !== undefined && target.startsWith(options.taskFolder.root)
                ? options.taskFolder
                : null,
            ),
        }),
      ),
      Layer.provide(
        Layer.succeed(HostProcess.Environment, {
          ...process.env,
          DISPATCH_INITIATIVES_ROOT: initiativesDir,
        }),
      ),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
      Layer.build,
    );
    return {
      ...served,
      initiativesDir,
      sink: Context.get(core, EventSink.EventSinkV2),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      settings: Context.get(core, ServerSettings.ServerSettingsService),
      links: Context.get(linking, PeerLinks.PeerLinks),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
    };
  });

export type Environment = Effect.Success<ReturnType<typeof makeEnvironment>>;

/** Links `from` to `to` with a fresh pairing code from `to`. */
export const link = (from: Environment, to: Environment, access: AuthMcpClientAccess) =>
  to.auth
    .issuePairingCredential()
    .pipe(
      Effect.flatMap((pairing) =>
        from.links.link({ url: to.url, pairingCode: pairing.credential, access }),
      ),
    );

export const threadId = ThreadId.make("thread:laptop-login");

/** The thread's projection once `done` holds, read after each of its events. */
export const until = (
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

export const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

/** The laptop's thread, on the laptop's checkout, before any turn. */
export const createThread = (
  laptopEnv: { readonly orchestrator: Orchestrator.OrchestratorV2["Service"] },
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

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
export const seedThread = (
  laptopEnv: { readonly orchestrator: Orchestrator.OrchestratorV2["Service"] },
  laptopRepo: string,
) =>
  Effect.gen(function* () {
    yield* createThread(laptopEnv, laptopRepo);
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
