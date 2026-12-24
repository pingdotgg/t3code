import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { type Project } from "@t3tools/contracts/project";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Fiber from "effect/Fiber";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { expect, it } from "@effect/vitest";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import { issueAttachmentUploadUrl } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import * as WorkspacePreviewRevisions from "../../assets/WorkspacePreviewRevisions.ts";
import * as NativeAppIconResolver from "../../assets/NativeAppIconResolver.ts";
import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as BuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinkRequests from "../PeerLinkRequests.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as ClientThreadHandoff from "./ClientThreadHandoff.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };

const fakeProvider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-06T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["approval-required", "full-access"],
};

const capturedTurns = Ref.makeUnsafe<ReadonlyArray<CapturedTurn>>([]);
const adapter = makeCapturingCodexAdapter(capturedTurns, {
  response: "Found the session cookie race.",
  modelSelection,
});

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ClientThreadHandoff.test",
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
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
  );

const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-client-handoff-git-" });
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
  const localRepo = path.join(root, "local-mac");
  const sandboxRepo = path.join(root, "sandbox");
  yield* git(root, ["clone", "--quiet", origin, localRepo]);
  yield* git(root, ["clone", "--quiet", origin, sandboxRepo]);
  const forgeUrl = "https://github.com/acme/client-handoff-app.git";
  for (const repo of [localRepo, sandboxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, localRepo, sandboxRepo, origin, forgeUrl };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  scripts: [],
  createdAt: "2026-10-06T00:00:00.000Z",
  updatedAt: "2026-10-06T00:00:00.000Z",
  deletedAt: null,
  defaultModelSelection: null,
});

const makeEnvironment = (options: {
  readonly environmentId: string;
  readonly label: string;
  readonly project: Project;
  readonly peerForwardCalls?: Ref.Ref<number>;
}) =>
  Effect.gen(function* () {
    const envId = EnvironmentId.make(options.environmentId);
    const layerNodeDeps = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const dbCtx = yield* Layer.build(SqlitePersistence.layerMemory.pipe(Layer.fresh));
    const layerDatabase = Layer.succeedContext(dbCtx);
    const layerConfigBuilt = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), {
        prefix: `t3-client-handoff-${options.environmentId}-`,
      }).pipe(Layer.provide(layerNodeDeps), Layer.fresh),
    );
    const layerConfig = Layer.succeedContext(layerConfigBuilt);
    const layerSecretsBuilt = yield* Layer.build(
      ServerSecretStore.layer.pipe(
        Layer.provideMerge(layerConfig),
        Layer.provide(layerNodeDeps),
        Layer.fresh,
      ),
    );
    const layerSecrets = Layer.succeedContext(layerSecretsBuilt);
    const layerSignerBuilt = yield* Layer.build(
      AssetSigner.layer.pipe(Layer.provideMerge(layerSecrets), Layer.fresh),
    );
    const layerSigner = Layer.succeedContext(layerSignerBuilt);
    const layerSettings = ServerSettings.layerTest().pipe(Layer.fresh);
    const layerStores = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase)),
    );
    const layerOrchestration = ProviderReplayHarness.layerWithRegistry(
      { name: `client-handoff-${options.environmentId}` },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase },
    ).pipe(Layer.provideMerge(layerStores));
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provideMerge(layerOrchestration),
      Layer.provideMerge(layerSettings),
    );
    const layerEnvironmentMock = Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(envId),
      getDescriptor: Effect.succeed({
        environmentId: envId,
        label: options.label,
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0-test",
        capabilities: { repositoryIdentity: true, clientThreadHandoff: true },
      }),
    });
    const layerProjectMock = Layer.mock(ProjectService.ProjectService)({
      getById: (id) =>
        Effect.succeed(id === options.project.id ? Option.some(options.project) : Option.none()),
    });
    const layerTaskFoldersMock = Layer.mock(TaskFolders.TaskFolders)({
      find: () => Effect.succeed(null),
    });
    const layerManagedFoldersMock = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      isScratchProject: () => Effect.succeed(false),
      namedProjectsRoot: "/unused/projects",
    });
    const layerProvidersMock = Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([fakeProvider]),
    });
    const layerPeerForwardingMock = Layer.mock(PeerForwarding.PeerForwarding)({
      call: () =>
        (options.peerForwardCalls
          ? Ref.update(options.peerForwardCalls, (count) => count + 1)
          : Effect.void
        ).pipe(
          Effect.andThen(Effect.die("PeerForwarding should not run for clientBrokered threads")),
        ),
    });
    const layerPeerLinksMock = Layer.mock(PeerLinks.PeerLinks)({
      list: Effect.succeed([]),
    });
    const layerPeerLinkRequestsMock = Layer.mock(PeerLinkRequests.PeerLinkRequests)({});

    const layerVcs = VcsProcess.layer.pipe(Layer.provide(layerNodeDeps));
    const layerHandoffGit = HandoffGit.layer.pipe(
      Layer.provideMerge(layerVcs),
      Layer.provide(layerNodeDeps),
    );
    const layerHandoffImport = HandoffImport.layer.pipe(
      Layer.provideMerge(layerHandoffGit),
      Layer.provideMerge(PendingUploadOwners.layer),
      Layer.provide(layerConfig),
      Layer.provide(layerSettings),
      Layer.provide(layerNodeDeps),
    );
    const layerThreadImport = ThreadImportService.layer.pipe(
      Layer.provide(layerThreads),
      Layer.provide(layerNodeDeps),
    );
    const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(layerNodeDeps));
    const layerAssets = Layer.mergeAll(
      DocumentText.layer.pipe(Layer.provide(layerNodeDeps)),
      NodeHttpPlatform.layer,
      Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
      SourceControlRateLimit.layer,
      layerWorkspacePaths,
      ProjectFaviconResolver.layer.pipe(
        Layer.provide(layerWorkspacePaths),
        Layer.provide(T3ProjectFileLoader.layer.pipe(Layer.provide(layerNodeDeps))),
      ),
      WorkspacePreviewRevisions.layer,
      NativeAppIconResolver.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerNodeDeps)),
      RepositoryIdentityResolver.layer.pipe(Layer.provide(layerVcs), Layer.provide(layerNodeDeps)),
      PendingUploadOwners.layer,
    );

    const layerAll = Layer.mergeAll(
      layerThreads,
      layerThreadImport,
      layerHandoffGit,
      layerHandoffImport,
      layerAssets,
      layerConfig,
      layerSettings,
      layerSecrets,
      layerSigner,
      layerEnvironmentMock,
      layerProjectMock,
      layerTaskFoldersMock,
      layerManagedFoldersMock,
      layerProvidersMock,
      layerPeerForwardingMock,
      layerPeerLinksMock,
      layerPeerLinkRequestsMock,
    ).pipe(Layer.provideMerge(layerNodeDeps));

    const layerCore = Layer.mergeAll(ClientThreadHandoff.layer, ThreadHandoff.layer).pipe(
      Layer.provideMerge(layerAll),
    );

    const ctx = yield* Layer.build(layerCore);
    const httpRoutes = Layer.mergeAll(
      ServerHttp.layerAssetRoute,
      ServerHttp.layerAttachmentUploadRoute,
    );
    const httpCtx = yield* HttpRouter.serve(httpRoutes, {
      disableListenLog: true,
      disableLogger: true,
    }).pipe(
      Layer.provide(Layer.succeedContext(ctx)),
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.fresh,
      Layer.build,
    );
    const serverAddress = Context.get(httpCtx, HttpServer.HttpServer).address;
    if (serverAddress._tag === "UnixPathAddress") {
      return yield* Effect.die("expected TCP address");
    }

    return {
      httpBaseUrl: `http://127.0.0.1:${serverAddress.port}`,
      config: Context.get(ctx, ServerConfig.ServerConfig),
      orchestrator: Context.get(ctx, Orchestrator.OrchestratorV2),
      threads: Context.get(ctx, ThreadManagement.ThreadManagementService),
      clientHandoff: Context.get(ctx, ClientThreadHandoff.ClientThreadHandoff),
      handoff: Context.get(ctx, ThreadHandoff.ThreadHandoff),
      mintUploadUrl: (input: { name: string; mimeType: string; sizeBytes: number }) =>
        issueAttachmentUploadUrl({ type: "file", ...input }).pipe(
          Effect.provide(Layer.succeedContext(ctx)),
        ),
    };
  });

const transferViaHttp = Effect.fn("transferViaHttp")(function* (
  sourceHttpBaseUrl: string,
  downloadRelativeUrl: string,
  target: Effect.Success<ReturnType<typeof makeEnvironment>>,
  snapshot: string,
) {
  const http = yield* HttpClient.HttpClient;
  const downloaded = yield* http.get(`${sourceHttpBaseUrl}${downloadRelativeUrl}`);
  expect(downloaded.status).toBe(200);
  const buffer = yield* downloaded.arrayBuffer;
  const bytes = new Uint8Array(buffer);
  const upload = yield* target.mintUploadUrl({
    name: `${snapshot.slice(0, 12)}.bundle`,
    mimeType: "application/x-git-bundle",
    sizeBytes: bytes.byteLength,
  });
  const uploaded = yield* http.execute(
    HttpClientRequest.post(`${target.httpBaseUrl}${upload.relativeUrl}`, {
      body: HttpBody.uint8Array(bytes, "application/x-git-bundle"),
    }),
  );
  expect(uploaded.status).toBe(204);
  return upload.attachmentId;
});

const seedConversation = (
  env: Effect.Success<ReturnType<typeof makeEnvironment>>,
  projectId: ProjectId,
  threadId: ThreadId,
  worktreePath: string,
  branch: string | null,
) =>
  Effect.gen(function* () {
    yield* env.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`cmd:create:${threadId}`),
      threadId,
      projectId,
      title: "Fix local auth edge case",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch,
      worktreePath,
    });
    const waiter = yield* env.orchestrator.streamStoredEvents.pipe(
      Stream.filter((stored) => stored.event.threadId === threadId),
      Stream.mapEffect(() => env.orchestrator.getThreadProjection(threadId)),
      Stream.filter(
        (projection) =>
          projection.runs.length > 0 &&
          projection.runs.every(
            (run) =>
              !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
          ),
      ),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.orDie,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* env.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`cmd:msg:${threadId}`),
      threadId,
      messageId: MessageId.make(`msg:user:${threadId}`),
      text: "Check the session redirect race.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    const current = yield* env.orchestrator.getThreadProjection(threadId);
    const settled =
      current.runs.length > 0 &&
      current.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      );
    if (!settled) {
      yield* Fiber.join(waiter);
    }
  });

const outerTestLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  VcsProcess.layer.pipe(Layer.provide(NodeServices.layer)),
  FetchHttpClient.layer,
);

it.live(
  "moves a thread with git work over HTTP download/upload without PeerLinks or continuation turn",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { localRepo, sandboxRepo } = yield* makeRepos;

        const localProject = projectAt("project:mac", localRepo);
        const sandboxProject = projectAt("project:sandbox", sandboxRepo);
        const mac = yield* makeEnvironment({
          environmentId: "env-mac",
          label: "My Mac",
          project: localProject,
        });
        const sandbox = yield* makeEnvironment({
          environmentId: "env-sandbox",
          label: "Dev Sandbox",
          project: sandboxProject,
        });

        const threadId = ThreadId.make("thread:mac-1");
        yield* seedConversation(mac, localProject.id, threadId, localRepo, "main");

        // Unpushed local commit + dirty tracked file + untracked file on `feat/handoff-test`.
        yield* git(localRepo, ["checkout", "--quiet", "-b", "feat/handoff-test"]);
        yield* fileSystem.writeFileString(
          path.join(localRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(localRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(localRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(localRepo, "notes.md"), "wip notes\n");

        const exported = yield* mac.clientHandoff.exportThread({
          threadId,
          targetEnvironmentId: EnvironmentId.make("env-sandbox"),
          targetLabel: "Dev Sandbox",
        });
        expect(exported.bundle).toBeDefined();
        const bundle = exported.bundle!;

        const stagedPath = resolveAttachmentPathById({
          attachmentsDir: mac.config.attachmentsDir,
          attachmentId: bundle.attachmentId,
        });
        expect(stagedPath).not.toBeNull();
        expect(yield* fileSystem.exists(stagedPath!)).toBe(true);

        const uploadedAttachmentId = yield* transferViaHttp(
          mac.httpBaseUrl,
          bundle.downloadRelativeUrl,
          sandbox,
          bundle.snapshot,
        );

        const imported = yield* sandbox.clientHandoff.importThread({
          source: {
            environmentId: exported.sourceEnvironmentId,
            threadId: exported.threadId,
            handoffId: exported.handoffId,
          },
          projectId: sandboxProject.id,
          title: exported.title,
          modelSelection: exported.modelSelection,
          runtimeMode: exported.runtimeMode,
          interactionMode: exported.interactionMode,
          messages: exported.messages,
          branchConflict: "fallback",
          bundle: {
            attachmentId: uploadedAttachmentId,
            branch: bundle.branch,
            tip: bundle.tip,
            snapshot: bundle.snapshot,
          },
        });
        expect(imported.created).toBe(true);
        expect(imported.runId).toBeNull();
        expect(imported.branch).toBe("feat/handoff-test");
        expect(imported.worktreePath).not.toBeNull();

        const landed = yield* sandbox.orchestrator.getThreadProjection(imported.threadId);
        expect(landed.thread.createdBy).toBe("user");
        expect(landed.thread.creationSource).toBe("server");
        expect(landed.thread.historyOrigin).toBe("v1_import");
        expect(landed.thread.linkOrigin).toBeUndefined();
        expect(landed.runs).toHaveLength(0);
        expect(
          landed.messages.some((message) =>
            message.text.includes("Check the session redirect race."),
          ),
        ).toBe(true);
        expect(yield* fileSystem.readFileString(path.join(imported.worktreePath!, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(
          yield* fileSystem.readFileString(path.join(imported.worktreePath!, "notes.md")),
        ).toBe("wip notes\n");

        const completed = yield* mac.clientHandoff.completeExport({
          threadId,
          handoffId: exported.handoffId,
          bundleAttachmentId: bundle.attachmentId,
          outcome: {
            type: "departed",
            targetEnvironmentId: EnvironmentId.make("env-sandbox"),
            targetLabel: "Dev Sandbox",
            targetThreadId: imported.threadId,
          },
        });
        expect(completed.handoff).toEqual({
          state: "departed",
          handoffId: exported.handoffId,
          environmentId: EnvironmentId.make("env-sandbox"),
          label: "Dev Sandbox",
          threadId: imported.threadId,
        });
        expect(yield* fileSystem.exists(stagedPath!)).toBe(false);
      }).pipe(Effect.provide(outerTestLayer)),
    ),
);

it.live(
  "round-trips a checked-out main branch via fallback naming without compounding suffixes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { localRepo, sandboxRepo } = yield* makeRepos;
        const mac = yield* makeEnvironment({
          environmentId: "env-mac",
          label: "My Mac",
          project: projectAt("project:mac", localRepo),
        });
        const sandbox = yield* makeEnvironment({
          environmentId: "env-sandbox",
          label: "Dev Sandbox",
          project: projectAt("project:sandbox", sandboxRepo),
        });

        const macThreadId = ThreadId.make("thread:rt-mac");
        yield* seedConversation(mac, ProjectId.make("project:mac"), macThreadId, localRepo, "main");
        yield* fileSystem.writeFileString(
          path.join(localRepo, "app.ts"),
          "export const version = 42;\n",
        );

        // 1. Move Mac -> Sandbox while `main` is checked out on Sandbox -> lands on `main-handoff-...`.
        const firstExport = yield* mac.clientHandoff.exportThread({
          threadId: macThreadId,
          targetEnvironmentId: EnvironmentId.make("env-sandbox"),
          targetLabel: "Dev Sandbox",
          handoffId: "111111aaaaaa",
        });
        const firstUploadId = yield* transferViaHttp(
          mac.httpBaseUrl,
          firstExport.bundle!.downloadRelativeUrl,
          sandbox,
          firstExport.bundle!.snapshot,
        );
        const firstImport = yield* sandbox.clientHandoff.importThread({
          source: {
            environmentId: firstExport.sourceEnvironmentId,
            threadId: firstExport.threadId,
            handoffId: firstExport.handoffId,
          },
          projectId: ProjectId.make("project:sandbox"),
          title: firstExport.title,
          modelSelection: firstExport.modelSelection,
          messages: firstExport.messages,
          branchConflict: "fallback",
          bundle: {
            attachmentId: firstUploadId,
            branch: firstExport.bundle!.branch,
            tip: firstExport.bundle!.tip,
            snapshot: firstExport.bundle!.snapshot,
          },
        });
        expect(firstImport.branch).toBe("main-handoff-111111");

        // Create a diverged `main-handoff-111111` branch on Mac and edit in Sandbox so moving back strips the suffix cleanly.
        yield* git(localRepo, ["checkout", "--quiet", "-b", "main-handoff-111111"]);
        yield* fileSystem.writeFileString(
          path.join(localRepo, "diverged.ts"),
          "export const diverged = true;\n",
        );
        yield* git(localRepo, ["add", "diverged.ts"]);
        yield* git(localRepo, ["commit", "--quiet", "-m", "diverged mac branch"]);
        yield* git(localRepo, ["checkout", "--quiet", "main"]);
        yield* fileSystem.writeFileString(
          path.join(firstImport.worktreePath!, "app.ts"),
          "export const version = 43;\n",
        );

        // 2. Move Sandbox -> Mac while `main-handoff-111111` diverged on Mac -> strips old suffix!
        const secondExport = yield* sandbox.clientHandoff.exportThread({
          threadId: firstImport.threadId,
          targetEnvironmentId: EnvironmentId.make("env-mac"),
          targetLabel: "My Mac",
          handoffId: "222222bbbbbb",
        });
        const secondUploadId = yield* transferViaHttp(
          sandbox.httpBaseUrl,
          secondExport.bundle!.downloadRelativeUrl,
          mac,
          secondExport.bundle!.snapshot,
        );
        const secondImport = yield* mac.clientHandoff.importThread({
          source: {
            environmentId: secondExport.sourceEnvironmentId,
            threadId: secondExport.threadId,
            handoffId: secondExport.handoffId,
          },
          projectId: ProjectId.make("project:mac"),
          title: secondExport.title,
          modelSelection: secondExport.modelSelection,
          messages: secondExport.messages,
          branchConflict: "fallback",
          bundle: {
            attachmentId: secondUploadId,
            branch: secondExport.bundle!.branch,
            tip: secondExport.bundle!.tip,
            snapshot: secondExport.bundle!.snapshot,
          },
        });
        expect(secondImport.branch).toBe("main-handoff-222222");
      }).pipe(Effect.provide(outerTestLayer)),
    ),
);

it.live(
  "clears handoff state and deletes staged bundle on cancel, and marks interrupted clientBrokered moves failed on startup",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const peerForwardCalls = yield* Ref.make(0);
        const { localRepo } = yield* makeRepos;
        const mac = yield* makeEnvironment({
          environmentId: "env-mac",
          label: "My Mac",
          project: projectAt("project:mac", localRepo),
          peerForwardCalls,
        });

        const threadId = ThreadId.make("thread:cancel-recover");
        yield* seedConversation(mac, ProjectId.make("project:mac"), threadId, localRepo, "main");

        // Cancel clears state and deletes the staged bundle.
        const exported = yield* mac.clientHandoff.exportThread({
          threadId,
          targetEnvironmentId: EnvironmentId.make("env-sandbox"),
          targetLabel: "Dev Sandbox",
        });
        const stagedPath = resolveAttachmentPathById({
          attachmentsDir: mac.config.attachmentsDir,
          attachmentId: exported.bundle!.attachmentId,
        })!;
        expect(yield* fileSystem.exists(stagedPath)).toBe(true);

        const cancelled = yield* mac.clientHandoff.completeExport({
          threadId,
          handoffId: exported.handoffId,
          bundleAttachmentId: exported.bundle!.attachmentId,
          outcome: { type: "cancelled" },
        });
        expect(cancelled.handoff).toBeNull();
        expect(yield* fileSystem.exists(stagedPath)).toBe(false);
        expect(
          (yield* mac.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();

        // Start a second export and simulate server restart mid-move.
        const second = yield* mac.clientHandoff.exportThread({
          threadId,
          targetEnvironmentId: EnvironmentId.make("env-sandbox"),
          targetLabel: "Dev Sandbox",
        });
        expect(
          (yield* mac.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toMatchObject({
          state: "departing",
          handoffId: second.handoffId,
          clientBrokered: true,
        });

        yield* mac.handoff.start_();
        const recovered = yield* mac.orchestrator.streamStoredEvents.pipe(
          Stream.mapEffect(() => mac.orchestrator.getThreadProjection(threadId)),
          Stream.filter(({ thread }) => thread.handoff?.state === "failed"),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        );
        expect(recovered.thread.handoff).toMatchObject({
          state: "failed",
          handoffId: second.handoffId,
        });
        expect(yield* Ref.get(peerForwardCalls)).toBe(0);
      }).pipe(Effect.provide(outerTestLayer)),
    ),
);
