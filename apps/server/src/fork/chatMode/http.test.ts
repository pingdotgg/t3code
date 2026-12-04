import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSessionId,
  CHAT_THREAD_TAG,
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
  type AuthEnvironmentScope,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import { ChildProcessSpawner } from "effect/process";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Etag from "effect/http/Etag";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../../assets/WorkspacePreviewRevisions.ts";
import { createAttachmentId, createPendingAttachmentId } from "../../attachmentStore.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerHttp from "../../http.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectFaviconResolver from "../../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../../project/T3ProjectFileLoader.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as BuiltInDrivers from "../../sourceControl/builtInDrivers.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { isChatVisibleMessage, isChatVisibleTurnItem } from "./ChatFilter.ts";
import * as ChatModeHttp from "./http.ts";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
  0xde,
]);

const INSTANCE_ID = ProviderInstanceId.make("codex");
const DEFAULT_MODEL = { instanceId: INSTANCE_ID, model: "gpt-5.4" };
const BASE_TIME = DateTime.makeUnsafe("2026-12-03T06:00:00.000Z");

const decodeThread = Schema.decodeSync(OrchestrationV2AppThread);
const decodeRun = Schema.decodeSync(OrchestrationV2Run);
const decodeMessage = Schema.decodeSync(OrchestrationV2ConversationMessage);
const decodeTurnItem = Schema.decodeSync(OrchestrationV2TurnItem);

const advertisedProvider: ServerProvider = {
  instanceId: INSTANCE_ID,
  driver: ProviderDriverKind.make("codex"),
  displayName: "Codex",
  status: "ready",
  installed: true,
  version: "1.0.0",
  enabled: true,
  auth: { status: "authenticated" },
  checkedAt: "2026-12-03T06:00:00.000Z",
  models: [
    {
      slug: "gpt-5.4",
      name: "GPT-5.4",
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
  supportedRuntimeModes: ["approval-required", "auto-accept-edits", "auto", "full-access"],
};

interface AuthErrorJson {
  readonly reason?: string;
  readonly requiredScope?: string;
  readonly requiredPermission?: string;
}

interface ThreadSummaryJson {
  readonly id: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly title: string;
  readonly status: string;
  readonly busy: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface MessageAttachmentJson {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly assetUrl: string;
}

interface MessageJson {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly author?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly editedAt?: string;
  readonly attachments: ReadonlyArray<MessageAttachmentJson>;
}

interface CreateOrSendJson {
  readonly threadId: string;
  readonly title?: string;
  readonly messageId?: string;
  readonly runId?: string;
}

const jsonBody = <T>(response: Response) => Effect.promise(() => response.json() as Promise<T>);

const fakeAdapter = {
  instanceId: INSTANCE_ID,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for ChatModeHttp tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const TOKEN_SCOPES: Readonly<Record<string, ReadonlyArray<AuthEnvironmentScope>>> = {
  "read-token": [AuthOrchestrationReadScope],
  "operate-token": [AuthOrchestrationOperateScope],
  "full-token": [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  "admin-token": [
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
    AuthProvidersManageScope,
  ],
};

function makeThreadRecord(input: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly chat?: boolean;
  readonly createdAt?: DateTime.Utc;
  readonly updatedAt?: DateTime.Utc;
  readonly archivedAt?: DateTime.Utc | null;
  readonly settledOverride?: "settled" | "active" | null;
  readonly deletedAt?: DateTime.Utc | null;
  readonly forkedFrom?: OrchestrationV2AppThread["forkedFrom"];
  readonly lineage?: OrchestrationV2AppThread["lineage"];
  readonly delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"];
}): OrchestrationV2AppThread {
  const createdAt = input.createdAt ?? BASE_TIME;
  const updatedAt = input.updatedAt ?? createdAt;
  return decodeThread({
    id: input.id,
    projectId: input.projectId,
    title: input.title,
    providerInstanceId: INSTANCE_ID,
    modelSelection: DEFAULT_MODEL,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: input.lineage ?? {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    ...(input.delegatedFrom === undefined ? {} : { delegatedFrom: input.delegatedFrom }),
    forkedFrom: input.forkedFrom ?? null,
    createdBy: "user",
    creationSource: "web",
    createdAt,
    updatedAt,
    archivedAt: input.archivedAt ?? null,
    settledOverride: input.settledOverride ?? null,
    settledAt: input.settledOverride === "settled" ? updatedAt : null,
    lastVisitedAt: null,
    deletedAt: input.deletedAt ?? null,
    ...(input.chat === false ? {} : { tags: [CHAT_THREAD_TAG] }),
  });
}

function makeRunRecord(input: {
  readonly id: string;
  readonly threadId: string;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly userMessageId?: string;
  readonly at?: DateTime.Utc;
}): OrchestrationV2Run {
  const at = input.at ?? BASE_TIME;
  return decodeRun({
    id: input.id,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: INSTANCE_ID,
    modelSelection: DEFAULT_MODEL,
    providerThreadId: null,
    userMessageId: input.userMessageId ?? `msg:${input.id}`,
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: at,
    startedAt: at,
    completedAt:
      input.status === "completed" ||
      input.status === "failed" ||
      input.status === "cancelled" ||
      input.status === "interrupted" ||
      input.status === "rolled_back"
        ? at
        : null,
    checkpointId: null,
    contextHandoffId: null,
  });
}

const makeChatHttpHarness = Effect.fn("test.makeChatHttpHarness")(function* (options?: {
  readonly defaultModelSelection?: typeof DEFAULT_MODEL | null;
  readonly defaultRuntimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly supportedRuntimeModes?: ReadonlyArray<
    "approval-required" | "auto-accept-edits" | "auto" | "full-access"
  >;
  readonly scratchProjectId?: ProjectId | null;
  readonly scratchError?: ManagedProjectFolders.ScratchError;
  readonly gitExecute?: GitVcsDriver.GitVcsDriver["Service"]["execute"];
  readonly managedMaxRuntimeMode?:
    | "approval-required"
    | "auto-accept-edits"
    | "auto"
    | "full-access";
}) {
  const layerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-chat-http-test-",
  });
  const runtime = ProviderReplayHarness.layerWithRegistry(
    { name: "chat-http-test" },
    ProviderAdapterRegistry.layerFromAdapters([fakeAdapter]),
    { runEffectWorker: false },
  );
  const settingsLayer = ServerSettings.layerTest(
    {
      defaultModelSelection:
        options?.defaultModelSelection === undefined
          ? DEFAULT_MODEL
          : options.defaultModelSelection,
      defaultRuntimeMode: options?.defaultRuntimeMode ?? "auto-accept-edits",
      ...(options?.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: options.defaultThreadEnvMode }),
    },
    options?.managedMaxRuntimeMode === undefined
      ? undefined
      : {
          organization: "Test Org",
          lockedSettings: [],
          limits: { maxRuntimeMode: options.managedMaxRuntimeMode },
        },
  );

  const platformLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    NodeHttpPlatform.layer,
    Etag.layerWeak,
  );
  const baseLayer = Layer.mergeAll(SqlitePersistence.layerMemory, layerConfig, settingsLayer).pipe(
    Layer.provideMerge(platformLayer),
  );

  const projectStoreLayer = ProjectStore.layer.pipe(Layer.provide(baseLayer));
  const projectRecordsLayer = Layer.unwrap(
    Effect.map(ProjectStore.ProjectStoreV2, (store) =>
      Layer.mock(ProjectService.ProjectService)({
        getById: (projectId: ProjectId) =>
          store.get(projectId).pipe(
            Effect.map(
              Option.map((row) => ({
                id: row.projectId,
                title: row.title,
                hasCustomTitle: row.hasCustomTitle,
                workspaceRoot: row.workspaceRoot,
                defaultModelSelection: row.defaultModelSelection,
                defaultThreadEnvMode: row.defaultThreadEnvMode,
                autoPull: row.autoPull,
                faviconPath: row.faviconPath,
                projectIcon: row.projectIcon,
                scripts: row.scripts,
                trackedFolders: row.trackedFolders,
                pinnedAt: row.pinnedAt,
                archivedAt: row.archivedAt,
                deletedAt: row.deletedAt,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
              })),
            ),
            Effect.orDie,
          ),
        workspaceScanDirectory: (cwd: string) => Effect.succeed(cwd),
      }),
    ),
  ).pipe(Layer.provide(projectStoreLayer));

  const runtimeAndStores = Layer.mergeAll(
    baseLayer,
    projectStoreLayer,
    projectRecordsLayer,
    ProjectionStore.layer.pipe(Layer.provide(baseLayer)),
    runtime.pipe(Layer.provide(baseLayer)),
    CommandReceiptStore.layer.pipe(Layer.provide(baseLayer)),
  );

  const threadManagementLayer = ThreadManagement.layer.pipe(Layer.provide(runtimeAndStores));

  const managedFoldersLayer = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
    namedProjectsRoot: "",
    scratchRoot: Effect.succeedNone,
    ensureScratchProject:
      options?.scratchProjectId !== undefined && options.scratchProjectId !== null
        ? Effect.succeed({ projectId: options.scratchProjectId })
        : Effect.fail(
            options?.scratchError ??
              new ManagedProjectFolders.ScratchUnavailableError({ baseDir: "/tmp" }),
          ),
    isScratchProject: () => Effect.succeed(false),
    folderForThread: () => Effect.succeedNone,
  });

  const provider: ServerProvider =
    options?.supportedRuntimeModes === undefined
      ? advertisedProvider
      : { ...advertisedProvider, supportedRuntimeModes: options.supportedRuntimeModes };
  const providerRegistryLayer = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([provider]),
    refreshWorkspaceSnapshot: () => Effect.succeed([provider]),
  });

  const gitVcsDriverLayer = Layer.mock(GitVcsDriver.GitVcsDriver)(
    options?.gitExecute === undefined ? {} : { execute: options.gitExecute },
  );

  const threadLaunchLayer = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        runtimeAndStores,
        threadManagementLayer,
        managedFoldersLayer,
        providerRegistryLayer,
        IdAllocator.layer,
        WorktreeSetupTracker.layer,
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
        Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          isGitRepository: () => Effect.succeed(false),
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)({
          hasCommit: () => Effect.succeed(false),
          currentBranch: () => Effect.succeed(null),
        }),
        Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
          runForThread: () => Effect.succeed({ status: "no-script" as const }),
        }),
        Layer.mock(TextGeneration.TextGeneration)({
          generateThreadTitle: () => Effect.succeed({ title: "Generated" }),
          generateBranchName: () => Effect.succeed({ branch: "gen" }),
        }),
        Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
        gitVcsDriverLayer,
      ),
    ),
  );

  const authLayer = Layer.mock(EnvironmentAuth.EnvironmentAuth)({
    authenticateHttpRequest: (request) => {
      const header = request.headers.authorization;
      if (!header) {
        return Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}));
      }
      const match = /^Bearer\s+(\S+)$/i.exec(header);
      const scopes = match ? TOKEN_SCOPES[match[1]!] : undefined;
      if (scopes === undefined) {
        return Effect.fail(
          new EnvironmentAuth.ServerAuthInvalidCredentialError({
            diagnostic: "Invalid bearer token.",
          }),
        );
      }
      return Effect.succeed({
        sessionId: AuthSessionId.make(`session:${match![1]!}`),
        subject: "test-user",
        method: "bearer-access-token" as const,
        scopes,
      });
    },
  });

  const assetLayers = Layer.mergeAll(
    WorkspacePaths.layer,
    ProjectFaviconResolver.layer.pipe(
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(T3ProjectFileLoader.layer),
    ),
    NativeAppIconResolver.layer,
    AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
    WorkspacePreviewRevisions.layer,
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
    Layer.succeed(BuiltInDrivers.SourceControlDrivers, []),
    Layer.mock(DocumentText.DocumentText)({
      ensure: () => Effect.undefined,
    }),
  ).pipe(Layer.provide(baseLayer));

  const fullLayer = Layer.mergeAll(
    runtimeAndStores,
    threadManagementLayer,
    threadLaunchLayer,
    managedFoldersLayer,
    authLayer,
    providerRegistryLayer,
    assetLayers,
    gitVcsDriverLayer,
  );

  const services = yield* Layer.build(fullLayer);
  const routes = Layer.mergeAll(ChatModeHttp.layer, ServerHttp.layerAssetRoute).pipe(
    Layer.provideMerge(Layer.succeedContext(services)),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
  yield* Effect.addFinalizer(() => Effect.promise(dispose));

  const config = Context.get(services, ServerConfig.ServerConfig);
  const fs = Context.get(services, FileSystem.FileSystem);
  const path = Context.get(services, Path.Path);
  const projectStore = Context.get(services, ProjectStore.ProjectStoreV2);
  const eventSink = Context.get(services, EventSinkV2);
  const sql = Context.get(services, SqlClient.SqlClient);
  const threadManagement = Context.get(services, ThreadManagement.ThreadManagementService);

  let projectSequence = 0;
  const seedProject = (input: {
    readonly id: string;
    readonly title: string;
    readonly archivedAt?: DateTime.Utc | null;
  }) =>
    Effect.gen(function* () {
      projectSequence += 1;
      const workspaceRoot = path.join(config.baseDir, input.id);
      yield* fs.makeDirectory(workspaceRoot, { recursive: true });
      const baseTimeIso = DateTime.formatIso(BASE_TIME);
      yield* projectStore.apply({
        sequence: projectSequence,
        type: "project.created",
        eventId: EventId.make(`evt:proj:${input.id}`),
        aggregateKind: "project",
        aggregateId: ProjectId.make(input.id),
        occurredAt: baseTimeIso,
        commandId: CommandId.make(`cmd:proj:${input.id}`),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId: ProjectId.make(input.id),
          title: input.title,
          workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: baseTimeIso,
          updatedAt: baseTimeIso,
        },
      });
      if (input.archivedAt !== undefined && input.archivedAt !== null) {
        yield* sql`
          UPDATE projection_projects
          SET archived_at = ${DateTime.formatIso(input.archivedAt)}
          WHERE project_id = ${input.id}
        `;
      }
      return ProjectId.make(input.id);
    });

  const request = (
    method: "GET" | "POST",
    path: string,
    opts?: { readonly token?: string | null; readonly body?: unknown },
  ) =>
    Effect.promise(() =>
      handler(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            ...(opts?.token === null
              ? {}
              : { authorization: `Bearer ${opts?.token ?? "full-token"}` }),
            ...(opts?.body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(opts?.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        }),
      ),
    );

  return { config, fs, path, eventSink, sql, threadManagement, seedProject, request };
});

it.effect(
  "enforces Bearer auth and orchestration:read / orchestration:operate / providers:manage scopes",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeChatHttpHarness();
        const projectId = yield* harness.seedProject({ id: "proj-auth", title: "Auth Project" });

        const noAuthGet = yield* harness.request("GET", "/api/chat/threads", { token: null });
        expect(noAuthGet.status).toBe(401);
        expect((yield* jsonBody<AuthErrorJson>(noAuthGet)).reason).toBe("missing_credential");

        const badAuthGet = yield* harness.request("GET", "/api/chat/threads", { token: "bogus" });
        expect(badAuthGet.status).toBe(401);
        expect((yield* jsonBody<AuthErrorJson>(badAuthGet)).reason).toBe("invalid_credential");

        const noAuthPost = yield* harness.request("POST", "/api/chat/threads", {
          token: null,
          body: { projectId, title: "Blocked" },
        });
        expect(noAuthPost.status).toBe(401);

        const readList = yield* harness.request("GET", "/api/chat/threads", {
          token: "read-token",
        });
        expect(readList.status).toBe(200);

        const readCreate = yield* harness.request("POST", "/api/chat/threads", {
          token: "read-token",
          body: { projectId, title: "Forbidden create" },
        });
        expect(readCreate.status).toBe(403);
        expect((yield* jsonBody<AuthErrorJson>(readCreate)).requiredScope).toBe(
          AuthOrchestrationOperateScope,
        );

        const operateList = yield* harness.request("GET", "/api/chat/threads", {
          token: "operate-token",
        });
        expect(operateList.status).toBe(403);
        expect((yield* jsonBody<AuthErrorJson>(operateList)).requiredScope).toBe(
          AuthOrchestrationReadScope,
        );

        const created = yield* harness.request("POST", "/api/chat/threads", {
          token: "operate-token",
          body: { projectId, title: "Created by operator" },
        });
        expect(created.status).toBe(200);
        const createdJson = yield* jsonBody<CreateOrSendJson>(created);

        const readPostMsg = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(createdJson.threadId)}/messages`,
          { token: "read-token", body: { text: "Nope" } },
        );
        expect(readPostMsg.status).toBe(403);

        const operateGetMsg = yield* harness.request(
          "GET",
          `/api/chat/threads/${encodeURIComponent(createdJson.threadId)}/messages`,
          { token: "operate-token" },
        );
        expect(operateGetMsg.status).toBe(403);

        const logoutWithoutScope = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(createdJson.threadId)}/messages`,
          { token: "full-token", body: { text: "/logout" } },
        );
        expect(logoutWithoutScope.status).toBe(403);
        expect((yield* jsonBody<AuthErrorJson>(logoutWithoutScope)).requiredPermission).toBe(
          AuthProvidersManageScope,
        );
      }),
    ),
);

it.effect(
  "lists non-deleted t3:chat threads newest-first with status, projectId, busy, and limit",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeChatHttpHarness();
        const projA = yield* harness.seedProject({ id: "proj-a", title: "Project Alpha" });
        const projB = yield* harness.seedProject({ id: "proj-b", title: "Project Beta" });

        const t1 = DateTime.makeUnsafe("2026-12-03T06:01:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-12-03T06:02:00.000Z");
        const t3 = DateTime.makeUnsafe("2026-12-03T06:03:00.000Z");
        const t4 = DateTime.makeUnsafe("2026-12-03T06:04:00.000Z");
        const t5 = DateTime.makeUnsafe("2026-12-03T06:05:00.000Z");

        const openOld = makeThreadRecord({
          id: "chat-open-old",
          projectId: projA,
          title: "Open Old",
          createdAt: t1,
          updatedAt: t1,
        });
        const openNew = makeThreadRecord({
          id: "chat-open-new",
          projectId: projB,
          title: "Open New",
          createdAt: t2,
          updatedAt: t4,
        });
        const settled = makeThreadRecord({
          id: "chat-settled",
          projectId: projA,
          title: "Settled",
          createdAt: t2,
          updatedAt: t3,
          settledOverride: "settled",
        });
        const archived = makeThreadRecord({
          id: "chat-archived",
          projectId: projB,
          title: "Archived",
          createdAt: t2,
          updatedAt: t2,
          archivedAt: t2,
        });
        const deleted = makeThreadRecord({
          id: "chat-deleted",
          projectId: projA,
          title: "Deleted",
          createdAt: t5,
          updatedAt: t5,
          deletedAt: t5,
        });
        const classic = makeThreadRecord({
          id: "classic-thread",
          projectId: projA,
          title: "Classic",
          chat: false,
          createdAt: t5,
          updatedAt: t5,
        });

        const activeRun = makeRunRecord({
          id: "run-active",
          threadId: openNew.id,
          ordinal: 1,
          status: "running",
          at: t4,
        });
        const completedRun = makeRunRecord({
          id: "run-done",
          threadId: openOld.id,
          ordinal: 1,
          status: "completed",
          at: t1,
        });

        yield* harness.eventSink.write({
          events: [
            {
              id: EventId.make("e1"),
              type: "thread.created",
              threadId: openOld.id,
              occurredAt: t1,
              payload: openOld,
            },
            {
              id: EventId.make("e2"),
              type: "thread.created",
              threadId: openNew.id,
              occurredAt: t2,
              payload: openNew,
            },
            {
              id: EventId.make("e3"),
              type: "thread.created",
              threadId: settled.id,
              occurredAt: t2,
              payload: settled,
            },
            {
              id: EventId.make("e4"),
              type: "thread.created",
              threadId: archived.id,
              occurredAt: t2,
              payload: archived,
            },
            {
              id: EventId.make("e5"),
              type: "thread.created",
              threadId: deleted.id,
              occurredAt: t5,
              payload: deleted,
            },
            {
              id: EventId.make("e6"),
              type: "thread.created",
              threadId: classic.id,
              occurredAt: t5,
              payload: classic,
            },
            {
              id: EventId.make("e7"),
              type: "run.created",
              threadId: openNew.id,
              runId: activeRun.id,
              occurredAt: t4,
              payload: activeRun,
            },
            {
              id: EventId.make("e8"),
              type: "run.created",
              threadId: openOld.id,
              runId: completedRun.id,
              occurredAt: t1,
              payload: completedRun,
            },
          ],
        });

        const openResp = yield* harness.request("GET", "/api/chat/threads");
        expect(openResp.status).toBe(200);
        const openBody = yield* jsonBody<{ readonly threads: ReadonlyArray<ThreadSummaryJson> }>(
          openResp,
        );
        expect(openBody.threads).toEqual([
          {
            id: "chat-open-new",
            projectId: "proj-b",
            projectName: "Project Beta",
            title: "Open New",
            status: "open",
            busy: true,
            createdAt: "2026-12-03T06:02:00.000Z",
            updatedAt: "2026-12-03T06:04:00.000Z",
          },
          {
            id: "chat-open-old",
            projectId: "proj-a",
            projectName: "Project Alpha",
            title: "Open Old",
            status: "open",
            busy: false,
            createdAt: "2026-12-03T06:01:00.000Z",
            updatedAt: "2026-12-03T06:01:00.000Z",
          },
        ]);

        const doneResp = yield* harness.request("GET", "/api/chat/threads?status=done");
        expect(doneResp.status).toBe(200);
        const doneBody = yield* jsonBody<{ readonly threads: ReadonlyArray<ThreadSummaryJson> }>(
          doneResp,
        );
        expect(doneBody.threads.map((t) => [t.id, t.status])).toEqual([
          ["chat-settled", "done"],
          ["chat-archived", "done"],
        ]);

        const projAResp = yield* harness.request(
          "GET",
          "/api/chat/threads?status=all&projectId=proj-a",
        );
        expect(projAResp.status).toBe(200);
        const projABody = yield* jsonBody<{ readonly threads: ReadonlyArray<ThreadSummaryJson> }>(
          projAResp,
        );
        expect(projABody.threads.map((t) => t.id)).toEqual(["chat-settled", "chat-open-old"]);

        const limitOne = yield* harness.request("GET", "/api/chat/threads?status=all&limit=1");
        expect(
          (yield* jsonBody<{ readonly threads: ReadonlyArray<ThreadSummaryJson> }>(limitOne))
            .threads,
        ).toHaveLength(1);

        const limitZeroClamped = yield* harness.request(
          "GET",
          "/api/chat/threads?status=all&limit=0",
        );
        expect(
          (yield* jsonBody<{ readonly threads: ReadonlyArray<ThreadSummaryJson> }>(
            limitZeroClamped,
          )).threads,
        ).toHaveLength(1);

        const invalidStatus = yield* harness.request("GET", "/api/chat/threads?status=bogus");
        expect(invalidStatus.status).toBe(400);

        const invalidLimit = yield* harness.request("GET", "/api/chat/threads?limit=abc");
        expect(invalidLimit.status).toBe(400);
      }),
    ),
);

it.effect(
  "reads published-only messages, supports before/after/limit, fork ancestors, 404 on Classic, and thread-scoped signed assetUrls",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeChatHttpHarness();
        const proj = yield* harness.seedProject({ id: "proj-read", title: "Read Project" });
        const t1 = DateTime.makeUnsafe("2026-12-03T06:01:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-12-03T06:02:00.000Z");
        const t3 = DateTime.makeUnsafe("2026-12-03T06:03:00.000Z");
        const t4 = DateTime.makeUnsafe("2026-12-03T06:04:00.000Z");

        const parentThread = makeThreadRecord({
          id: "chat-parent",
          projectId: proj,
          title: "Parent Chat",
          createdAt: t1,
          updatedAt: t2,
        });
        const parentRun1 = makeRunRecord({
          id: "run-parent-1",
          threadId: parentThread.id,
          ordinal: 1,
          status: "completed",
          userMessageId: "msg-parent-u1",
          at: t1,
        });
        const parentRun2 = makeRunRecord({
          id: "run-parent-2",
          threadId: parentThread.id,
          ordinal: 2,
          status: "completed",
          userMessageId: "msg-parent-u2",
          at: t2,
        });

        const childThread = makeThreadRecord({
          id: "chat-child",
          projectId: proj,
          title: "Child Chat",
          createdAt: t3,
          updatedAt: t4,
          forkedFrom: { type: "run", threadId: parentThread.id, runId: parentRun1.id },
        });
        const childRun1 = makeRunRecord({
          id: "run-child-1",
          threadId: childThread.id,
          ordinal: 1,
          status: "completed",
          userMessageId: "msg-child-u1",
          at: t3,
        });
        const classicThread = makeThreadRecord({
          id: "classic-only",
          projectId: proj,
          title: "Classic",
          chat: false,
          createdAt: t1,
          updatedAt: t1,
        });
        const deletedThread = makeThreadRecord({
          id: "chat-gone",
          projectId: proj,
          title: "Deleted",
          createdAt: t1,
          updatedAt: t1,
          deletedAt: t2,
        });

        const parentAttId = ChatAttachmentId.make(createAttachmentId(parentThread.id)!);
        const childAttId = ChatAttachmentId.make(createAttachmentId(childThread.id)!);
        const foreignAttId = ChatAttachmentId.make(createAttachmentId("unrelated-thread")!);
        yield* harness.fs.makeDirectory(harness.config.attachmentsDir, { recursive: true });
        yield* harness.fs.writeFile(
          harness.path.join(harness.config.attachmentsDir, `${parentAttId}.png`),
          PNG_BYTES,
        );
        yield* harness.fs.writeFile(
          harness.path.join(harness.config.attachmentsDir, `${childAttId}.png`),
          PNG_BYTES,
        );
        yield* harness.fs.writeFile(
          harness.path.join(harness.config.attachmentsDir, `${foreignAttId}.png`),
          PNG_BYTES,
        );

        const parentAtt = {
          type: "image" as const,
          id: parentAttId,
          name: "parent.png",
          mimeType: "image/png",
          sizeBytes: PNG_BYTES.byteLength,
        };
        const childAtt = {
          type: "image" as const,
          id: childAttId,
          name: "child.png",
          mimeType: "image/png",
          sizeBytes: PNG_BYTES.byteLength,
        };
        const foreignAtt = {
          type: "image" as const,
          id: foreignAttId,
          name: "foreign.png",
          mimeType: "image/png",
          sizeBytes: PNG_BYTES.byteLength,
        };

        const userMsg = (
          id: string,
          threadId: string,
          runId: string,
          text: string,
          at: DateTime.Utc,
          attachments: readonly (typeof parentAtt)[] = [],
        ): OrchestrationV2ConversationMessage =>
          decodeMessage({
            id,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text,
            attachments: [...attachments],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: at,
            updatedAt: at,
          });

        const userItem = (
          id: string,
          messageId: string,
          threadId: string,
          runId: string,
          ordinal: number,
          text: string,
          at: DateTime.Utc,
          attachments: readonly (typeof parentAtt)[] = [],
        ): OrchestrationV2TurnItem =>
          decodeTurnItem({
            id,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            type: "user_message",
            status: "completed",
            title: null,
            messageId,
            inputIntent: "turn_start",
            text,
            attachments: [...attachments],
            createdBy: "user",
            creationSource: "web",
            startedAt: at,
            completedAt: at,
            updatedAt: at,
          });

        const replyMsg = (
          id: string,
          threadId: string,
          runId: string,
          text: string,
          at: DateTime.Utc,
          editedAt?: string,
          attachments: readonly (typeof parentAtt)[] = [],
        ): OrchestrationV2ConversationMessage =>
          decodeMessage({
            id,
            threadId,
            runId,
            nodeId: null,
            role: "assistant",
            text,
            attachments: [...attachments],
            streaming: false,
            createdBy: "agent",
            creationSource: "mcp",
            createdAt: at,
            updatedAt: editedAt ? DateTime.makeUnsafe(editedAt) : at,
            ...(editedAt === undefined ? {} : { editedAt }),
          });

        const replyItem = (
          messageId: string,
          threadId: string,
          runId: string,
          ordinal: number,
          text: string,
          at: DateTime.Utc,
          editedAt?: string,
          attachments: readonly (typeof parentAtt)[] = [],
        ): OrchestrationV2TurnItem =>
          decodeTurnItem({
            id: `turn-item:${messageId}`,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            type: "assistant_message",
            status: "completed",
            title: null,
            messageId,
            text,
            ...(attachments.length === 0 ? {} : { attachments: [...attachments] }),
            streaming: false,
            ...(editedAt === undefined ? {} : { editedAt }),
            startedAt: at,
            completedAt: at,
            updatedAt: editedAt ? DateTime.makeUnsafe(editedAt) : at,
          });

        const rawAssistantItem = decodeTurnItem({
          id: "item-raw-assistant",
          threadId: childThread.id,
          runId: childRun1.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          type: "assistant_message",
          status: "completed",
          title: null,
          messageId: "msg-raw-assistant",
          text: "SECRET_RAW_ASSISTANT_TEXT",
          streaming: false,
          startedAt: t3,
          completedAt: t3,
          updatedAt: t3,
        });

        const reasoningItem = decodeTurnItem({
          id: "item-reasoning",
          threadId: childThread.id,
          runId: childRun1.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          type: "reasoning",
          status: "completed",
          title: null,
          text: "SECRET_REASONING_THOUGHT",
          streaming: false,
          startedAt: t3,
          completedAt: t3,
          updatedAt: t3,
        });

        const toolItem = decodeTurnItem({
          id: "item-cmd",
          threadId: childThread.id,
          runId: childRun1.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 4,
          type: "command_execution",
          status: "completed",
          title: "SECRET_TOOL_CMD",
          input: "cat /etc/passwd",
          output: "SECRET_CMD_OUTPUT",
          startedAt: t3,
          completedAt: t3,
          updatedAt: t3,
        });

        const hiddenAgentWakeItem = decodeTurnItem({
          id: "item-agent-wake",
          threadId: childThread.id,
          runId: childRun1.id,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 5,
          type: "user_message",
          status: "completed",
          title: null,
          messageId: "msg-internal-wake",
          inputIntent: "turn_start",
          text: "SECRET_INTERNAL_AGENT_WAKE",
          attachments: [],
          createdBy: "agent",
          creationSource: "mcp",
          startedAt: t3,
          completedAt: t3,
          updatedAt: t3,
        });

        yield* harness.eventSink.write({
          events: [
            {
              id: EventId.make("f1"),
              type: "thread.created",
              threadId: parentThread.id,
              occurredAt: t1,
              payload: parentThread,
            },
            {
              id: EventId.make("f2"),
              type: "run.created",
              threadId: parentThread.id,
              runId: parentRun1.id,
              occurredAt: t1,
              payload: parentRun1,
            },
            {
              id: EventId.make("f3"),
              type: "message.updated",
              threadId: parentThread.id,
              runId: parentRun1.id,
              occurredAt: t1,
              payload: userMsg(
                "msg-parent-u1",
                parentThread.id,
                parentRun1.id,
                "Parent question",
                t1,
                [parentAtt],
              ),
            },
            {
              id: EventId.make("f4"),
              type: "turn-item.updated",
              threadId: parentThread.id,
              runId: parentRun1.id,
              occurredAt: t1,
              payload: userItem(
                "item-parent-u1",
                "msg-parent-u1",
                parentThread.id,
                parentRun1.id,
                1,
                "Parent question",
                t1,
                [parentAtt],
              ),
            },
            {
              id: EventId.make("f5"),
              type: "message.updated",
              threadId: parentThread.id,
              runId: parentRun1.id,
              occurredAt: t1,
              payload: replyMsg(
                "chat-reply:p1",
                parentThread.id,
                parentRun1.id,
                "Parent published reply",
                t1,
              ),
            },
            {
              id: EventId.make("f6"),
              type: "turn-item.updated",
              threadId: parentThread.id,
              runId: parentRun1.id,
              occurredAt: t1,
              payload: replyItem(
                "chat-reply:p1",
                parentThread.id,
                parentRun1.id,
                2,
                "Parent published reply",
                t1,
              ),
            },
            {
              id: EventId.make("f7"),
              type: "run.created",
              threadId: parentThread.id,
              runId: parentRun2.id,
              occurredAt: t2,
              payload: parentRun2,
            },
            {
              id: EventId.make("f8"),
              type: "message.updated",
              threadId: parentThread.id,
              runId: parentRun2.id,
              occurredAt: t2,
              payload: userMsg(
                "msg-parent-u2",
                parentThread.id,
                parentRun2.id,
                "POST_FORK_PARENT_MESSAGE",
                t2,
              ),
            },
            {
              id: EventId.make("f9"),
              type: "turn-item.updated",
              threadId: parentThread.id,
              runId: parentRun2.id,
              occurredAt: t2,
              payload: userItem(
                "item-parent-u2",
                "msg-parent-u2",
                parentThread.id,
                parentRun2.id,
                3,
                "POST_FORK_PARENT_MESSAGE",
                t2,
              ),
            },

            {
              id: EventId.make("f10"),
              type: "thread.created",
              threadId: childThread.id,
              occurredAt: t3,
              payload: childThread,
            },
            {
              id: EventId.make("f11"),
              type: "run.created",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t3,
              payload: childRun1,
            },
            {
              id: EventId.make("f12"),
              type: "message.updated",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t3,
              payload: userMsg("msg-child-u1", childThread.id, childRun1.id, "Child question", t3),
            },
            {
              id: EventId.make("f13"),
              type: "turn-item.updated",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t3,
              payload: userItem(
                "item-child-u1",
                "msg-child-u1",
                childThread.id,
                childRun1.id,
                1,
                "Child question",
                t3,
              ),
            },
            {
              id: EventId.make("f14"),
              type: "turn-item.updated",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t3,
              payload: rawAssistantItem,
            },
            {
              id: EventId.make("f15"),
              type: "turn-item.updated",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t3,
              payload: reasoningItem,
            },
            {
              id: EventId.make("f16"),
              type: "turn-item.updated",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t3,
              payload: toolItem,
            },
            {
              id: EventId.make("f17"),
              type: "turn-item.updated",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t3,
              payload: hiddenAgentWakeItem,
            },
            {
              id: EventId.make("f18"),
              type: "message.updated",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t4,
              payload: replyMsg(
                "chat-reply:c1",
                childThread.id,
                childRun1.id,
                "Child edited reply",
                t3,
                "2026-12-03T06:04:00.000Z",
                [childAtt, foreignAtt],
              ),
            },
            {
              id: EventId.make("f19"),
              type: "turn-item.updated",
              threadId: childThread.id,
              runId: childRun1.id,
              occurredAt: t4,
              payload: replyItem(
                "chat-reply:c1",
                childThread.id,
                childRun1.id,
                6,
                "Child edited reply",
                t3,
                "2026-12-03T06:04:00.000Z",
                [childAtt, foreignAtt],
              ),
            },

            {
              id: EventId.make("f20"),
              type: "thread.created",
              threadId: classicThread.id,
              occurredAt: t1,
              payload: classicThread,
            },
            {
              id: EventId.make("f21"),
              type: "thread.created",
              threadId: deletedThread.id,
              occurredAt: t1,
              payload: deletedThread,
            },
          ],
        });

        expect(
          (yield* harness.request("GET", "/api/chat/threads/classic-only/messages")).status,
        ).toBe(404);
        expect((yield* harness.request("GET", "/api/chat/threads/chat-gone/messages")).status).toBe(
          404,
        );
        expect(
          (yield* harness.request("GET", "/api/chat/threads/does-not-exist/messages")).status,
        ).toBe(404);

        const resp = yield* harness.request("GET", "/api/chat/threads/chat-child/messages");
        expect(resp.status).toBe(200);
        const rawText = yield* Effect.promise(() => resp.text());
        expect(rawText).not.toContain("SECRET_RAW_ASSISTANT_TEXT");
        expect(rawText).not.toContain("SECRET_REASONING_THOUGHT");
        expect(rawText).not.toContain("SECRET_TOOL_CMD");
        expect(rawText).not.toContain("SECRET_CMD_OUTPUT");
        expect(rawText).not.toContain("SECRET_INTERNAL_AGENT_WAKE");
        expect(rawText).not.toContain("POST_FORK_PARENT_MESSAGE");
        expect(rawText).not.toContain(foreignAttId);

        const body = JSON.parse(rawText) as {
          readonly thread: ThreadSummaryJson;
          readonly messages: ReadonlyArray<MessageJson>;
        };
        expect(body.thread.id).toBe("chat-child");
        expect(body.thread.projectName).toBe("Read Project");
        expect(body.messages.map((m) => [m.id, m.role, m.text])).toEqual([
          ["msg-parent-u1", "user", "Parent question"],
          ["chat-reply:p1", "agent", "Parent published reply"],
          ["msg-child-u1", "user", "Child question"],
          ["chat-reply:c1", "agent", "Child edited reply"],
        ]);
        expect(body.messages[3]?.editedAt).toBe("2026-12-03T06:04:00.000Z");

        expect(body.messages[0]?.attachments).toHaveLength(1);
        expect(body.messages[0]?.attachments[0]?.id).toBe(parentAttId);
        expect(body.messages[0]?.attachments[0]?.assetUrl).toMatch(
          /^\/api\/assets\/.+\/parent\.png$/,
        );

        expect(body.messages[3]?.attachments).toHaveLength(1);
        expect(body.messages[3]?.attachments[0]?.id).toBe(childAttId);
        expect(body.messages[3]?.attachments[0]?.assetUrl).toMatch(
          /^\/api\/assets\/.+\/child\.png$/,
        );

        const assetResp = yield* harness.request(
          "GET",
          body.messages[3]!.attachments[0]!.assetUrl,
          {
            token: null,
          },
        );
        expect(assetResp.status).toBe(200);
        expect(new Uint8Array(yield* Effect.promise(() => assetResp.arrayBuffer()))).toEqual(
          PNG_BYTES,
        );

        const latest2 = yield* harness.request(
          "GET",
          "/api/chat/threads/chat-child/messages?limit=2",
        );
        expect(
          (yield* jsonBody<{ readonly messages: ReadonlyArray<MessageJson> }>(
            latest2,
          )).messages.map((m) => m.id),
        ).toEqual(["msg-child-u1", "chat-reply:c1"]);

        const beforeChild = yield* harness.request(
          "GET",
          "/api/chat/threads/chat-child/messages?before=msg-child-u1&limit=1",
        );
        expect(
          (yield* jsonBody<{ readonly messages: ReadonlyArray<MessageJson> }>(
            beforeChild,
          )).messages.map((m) => m.id),
        ).toEqual(["chat-reply:p1"]);

        const afterParent = yield* harness.request(
          "GET",
          "/api/chat/threads/chat-child/messages?after=msg-parent-u1&limit=2",
        );
        expect(
          (yield* jsonBody<{ readonly messages: ReadonlyArray<MessageJson> }>(
            afterParent,
          )).messages.map((m) => m.id),
        ).toEqual(["chat-reply:p1", "msg-child-u1"]);

        const privateCursor = yield* harness.request(
          "GET",
          "/api/chat/threads/chat-child/messages?after=msg-raw-assistant",
        );
        expect(privateCursor.status).toBe(200);
        expect(
          (yield* jsonBody<{ readonly messages: ReadonlyArray<MessageJson> }>(privateCursor))
            .messages,
        ).toEqual([]);
      }),
    ),
);

it.effect(
  "creates t3:chat threads using t3_thread_launch defaults resolution and enforces requestId idempotency",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeChatHttpHarness({
          defaultModelSelection: DEFAULT_MODEL,
          defaultRuntimeMode: "auto-accept-edits",
          scratchProjectId: ProjectId.make("proj-default"),
        });
        const defaultProj = yield* harness.seedProject({
          id: "proj-default",
          title: "Default Project",
        });

        const first = yield* harness.request("POST", "/api/chat/threads", {
          body: {
            title: "New Chat via HTTP",
            text: "Hello from external bridge",
            requestId: "create-req-1",
          },
        });
        expect(first.status).toBe(200);
        const firstJson = yield* jsonBody<CreateOrSendJson>(first);
        expect(firstJson.threadId).toBeTruthy();
        expect(firstJson.messageId).toBeTruthy();
        expect(firstJson.runId).toBeTruthy();

        const shell = yield* harness.threadManagement.getThreadShell(
          ThreadId.make(firstJson.threadId),
        );
        expect(shell).not.toBeNull();
        expect(shell?.projectId).toBe(defaultProj);
        expect(shell?.tags).toContain(CHAT_THREAD_TAG);
        expect(shell?.modelSelection).toEqual(DEFAULT_MODEL);
        expect(shell?.runtimeMode).toBe("auto-accept-edits");
        expect(shell?.interactionMode).toBe("default");

        const replay = yield* harness.request("POST", "/api/chat/threads", {
          body: {
            title: "New Chat via HTTP",
            text: "Hello from external bridge",
            requestId: "create-req-1",
          },
        });
        expect(replay.status).toBe(200);
        expect(yield* jsonBody<CreateOrSendJson>(replay)).toEqual(firstJson);

        const msgsResp = yield* harness.request(
          "GET",
          `/api/chat/threads/${encodeURIComponent(firstJson.threadId)}/messages`,
        );
        expect(msgsResp.status).toBe(200);
        const msgsBody = yield* jsonBody<{ readonly messages: ReadonlyArray<MessageJson> }>(
          msgsResp,
        );
        expect(msgsBody.messages).toHaveLength(1);
        expect(msgsBody.messages[0]).toMatchObject({
          id: firstJson.messageId,
          role: "user",
          text: "Hello from external bridge",
        });

        const emptyThread = yield* harness.request("POST", "/api/chat/threads", {
          body: { projectId: defaultProj, title: "Empty Chat" },
        });
        expect(emptyThread.status).toBe(200);
        const emptyJson = yield* jsonBody<CreateOrSendJson>(emptyThread);
        expect(emptyJson.threadId).toBeTruthy();
        expect(emptyJson.messageId).toBeUndefined();
        expect(emptyJson.runId).toBeUndefined();
      }),
    ),
);

it.effect(
  "posts messages with visible external author attribution, 404 on Classic, and requestId idempotency",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeChatHttpHarness();
        const proj = yield* harness.seedProject({ id: "proj-post", title: "Post Project" });

        const classicThread = makeThreadRecord({
          id: "classic-post",
          projectId: proj,
          title: "Classic",
          chat: false,
        });
        const archivedChat = makeThreadRecord({
          id: "chat-archived-post",
          projectId: proj,
          title: "Archived",
          archivedAt: BASE_TIME,
        });
        yield* harness.eventSink.write({
          events: [
            {
              id: EventId.make("p1"),
              type: "thread.created",
              threadId: classicThread.id,
              occurredAt: BASE_TIME,
              payload: classicThread,
            },
            {
              id: EventId.make("p2"),
              type: "thread.created",
              threadId: archivedChat.id,
              occurredAt: BASE_TIME,
              payload: archivedChat,
            },
          ],
        });

        expect(
          (yield* harness.request("POST", "/api/chat/threads/classic-post/messages", {
            body: { text: "Hi" },
          })).status,
        ).toBe(404);
        expect(
          (yield* harness.request("POST", "/api/chat/threads/missing-id/messages", {
            body: { text: "Hi" },
          })).status,
        ).toBe(404);

        expect(
          (yield* harness.request("POST", "/api/chat/threads/chat-archived-post/messages", {
            body: { text: "Hi" },
          })).status,
        ).toBe(400);

        const createResp = yield* harness.request("POST", "/api/chat/threads", {
          body: { projectId: proj, title: "Bridge Target" },
        });
        const { threadId } = yield* jsonBody<CreateOrSendJson>(createResp);

        expect(
          (yield* harness.request(
            "POST",
            `/api/chat/threads/${encodeURIComponent(threadId)}/messages`,
            {
              body: { text: "Hello", author: "Alice\nBob" },
            },
          )).status,
        ).toBe(400);

        const foreignAttId = ChatAttachmentId.make(createAttachmentId("other-thread")!);
        expect(
          (yield* harness.request(
            "POST",
            `/api/chat/threads/${encodeURIComponent(threadId)}/messages`,
            {
              body: {
                text: "Hello",
                attachments: [
                  {
                    type: "image",
                    id: foreignAttId,
                    name: "x.png",
                    mimeType: "image/png",
                    sizeBytes: 10,
                  },
                ],
              },
            },
          )).status,
        ).toBe(400);

        const send1 = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(threadId)}/messages`,
          {
            body: {
              text: "Checking in from Discord",
              author: "Alice (Discord)",
              requestId: "send-req-42",
            },
          },
        );
        expect(send1.status).toBe(200);
        const send1Json = yield* jsonBody<CreateOrSendJson>(send1);
        expect(send1Json.threadId).toBe(threadId);
        expect(send1Json.messageId).toBeTruthy();
        expect(send1Json.runId).toBeTruthy();

        const projection = yield* harness.threadManagement.getProjectThreadRecords(
          { projectId: proj, threadId: ThreadId.make(threadId) },
          ["messages", "turnItems"],
        );
        const stored = projection.messages.find(
          (m) => m.id === MessageId.make(send1Json.messageId!),
        );
        const storedItem = projection.turnItems.find(
          (item) =>
            item.type === "user_message" && item.messageId === MessageId.make(send1Json.messageId!),
        );
        expect(stored).toBeDefined();
        expect(storedItem).toBeDefined();
        expect(stored?.createdBy).toBe("user");
        expect(stored?.creationSource).toBe("mcp");
        expect(stored?.senderThreadId).toBeUndefined();
        expect(stored?.context).toEqual({
          version: 1,
          records: [
            {
              version: 1,
              contextId: "chat-author",
              kind: "chat-author",
              label: "Alice (Discord)",
              payload: { author: "Alice (Discord)" },
            },
          ],
        });
        expect(isChatVisibleMessage(stored!)).toBe(true);
        expect(isChatVisibleTurnItem(storedItem!)).toBe(true);

        const send2 = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(threadId)}/messages`,
          {
            body: {
              text: "Checking in from Discord",
              author: "Alice (Discord)",
              requestId: "send-req-42",
            },
          },
        );
        expect(send2.status).toBe(200);
        expect(yield* jsonBody<CreateOrSendJson>(send2)).toEqual(send1Json);

        const readResp = yield* harness.request(
          "GET",
          `/api/chat/threads/${encodeURIComponent(threadId)}/messages`,
        );
        expect(readResp.status).toBe(200);
        const readJson = yield* jsonBody<{ readonly messages: ReadonlyArray<MessageJson> }>(
          readResp,
        );
        expect(readJson.messages).toHaveLength(1);
        expect(readJson.messages[0]).toMatchObject({
          id: send1Json.messageId,
          role: "user",
          text: "Checking in from Discord",
          author: "Alice (Discord)",
        });

        const countRows = yield* harness.sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM orchestration_v2_projection_messages
          WHERE thread_id = ${threadId}
        `;
        expect(countRows[0]?.n).toBe(1);
      }),
    ),
);

it.effect(
  "scopes requestId idempotency per authenticated caller across thread creation and message sends (#533)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeChatHttpHarness();
        const proj = yield* harness.seedProject({ id: "proj-scope", title: "Scoped Project" });

        const createA = yield* harness.request("POST", "/api/chat/threads", {
          token: "full-token",
          body: {
            projectId: proj,
            title: "Caller A Thread",
            text: "Hello from caller A",
            requestId: "shared-launch-id",
          },
        });
        expect(createA.status).toBe(200);
        const createAJson = yield* jsonBody<CreateOrSendJson>(createA);

        const createB = yield* harness.request("POST", "/api/chat/threads", {
          token: "operate-token",
          body: {
            projectId: proj,
            title: "Caller B Thread",
            text: "Hello from caller B",
            requestId: "shared-launch-id",
          },
        });
        expect(createB.status).toBe(200);
        const createBJson = yield* jsonBody<CreateOrSendJson>(createB);

        expect(createBJson.threadId).not.toBe(createAJson.threadId);
        expect(createBJson.messageId).not.toBe(createAJson.messageId);
        expect(createBJson.runId).not.toBe(createAJson.runId);

        const replayA = yield* harness.request("POST", "/api/chat/threads", {
          token: "full-token",
          body: {
            projectId: proj,
            title: "Caller A Thread",
            text: "Hello from caller A",
            requestId: "shared-launch-id",
          },
        });
        expect(replayA.status).toBe(200);
        expect(yield* jsonBody<CreateOrSendJson>(replayA)).toEqual(createAJson);

        const sendA = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(createAJson.threadId)}/messages`,
          {
            token: "full-token",
            body: { text: "Message from A", requestId: "shared-send-id" },
          },
        );
        expect(sendA.status).toBe(200);
        const sendAJson = yield* jsonBody<CreateOrSendJson>(sendA);

        const sendB = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(createAJson.threadId)}/messages`,
          {
            token: "operate-token",
            body: { text: "Message from B", requestId: "shared-send-id" },
          },
        );
        expect(sendB.status).toBe(200);
        const sendBJson = yield* jsonBody<CreateOrSendJson>(sendB);

        expect(sendBJson.messageId).not.toBe(sendAJson.messageId);
        expect(sendBJson.runId).not.toBe(sendAJson.runId);

        const replaySendA = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(createAJson.threadId)}/messages`,
          {
            token: "full-token",
            body: { text: "Message from A", requestId: "shared-send-id" },
          },
        );
        expect(replaySendA.status).toBe(200);
        expect(yield* jsonBody<CreateOrSendJson>(replaySendA)).toEqual(sendAJson);

        const replaySendB = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(createAJson.threadId)}/messages`,
          {
            token: "operate-token",
            body: { text: "Message from B", requestId: "shared-send-id" },
          },
        );
        expect(replaySendB.status).toBe(200);
        expect(yield* jsonBody<CreateOrSendJson>(replaySendB)).toEqual(sendBJson);

        const stored = yield* harness.threadManagement.getProjectThreadRecords(
          { projectId: proj, threadId: ThreadId.make(createAJson.threadId) },
          ["messages"],
        );
        expect(stored.messages.map((m) => m.text)).toEqual([
          "Hello from caller A",
          "Message from A",
          "Message from B",
        ]);
      }),
    ),
);

it.effect(
  "fails explicitly instead of falling back to unrelated or archived projects when Scratch setup fails (#530)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const unavailableHarness = yield* makeChatHttpHarness({
          scratchError: new ManagedProjectFolders.ScratchUnavailableError({ baseDir: "/tmp" }),
        });
        const activeProj = yield* unavailableHarness.seedProject({
          id: "proj-active",
          title: "Active Project",
        });
        yield* unavailableHarness.seedProject({
          id: "proj-archived",
          title: "Archived Project",
          archivedAt: BASE_TIME,
        });

        const omittedUnavailable = yield* unavailableHarness.request("POST", "/api/chat/threads", {
          body: { title: "Should not land in active or archived" },
        });
        expect(omittedUnavailable.status).toBe(400);

        const countAfterUnavailable = yield* unavailableHarness.sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM orchestration_v2_projection_threads
        `;
        expect(countAfterUnavailable[0]?.n).toBe(0);

        const explicitOk = yield* unavailableHarness.request("POST", "/api/chat/threads", {
          body: { projectId: activeProj, title: "Explicit Project Works" },
        });
        expect(explicitOk.status).toBe(200);

        const archivedOnlyHarness = yield* makeChatHttpHarness({
          scratchError: new ManagedProjectFolders.ScratchUnavailableError({ baseDir: "/tmp" }),
        });
        yield* archivedOnlyHarness.seedProject({
          id: "proj-only-archived",
          title: "Only Archived",
          archivedAt: BASE_TIME,
        });
        const omittedArchived = yield* archivedOnlyHarness.request("POST", "/api/chat/threads", {
          body: { title: "Should not land in archived" },
        });
        expect(omittedArchived.status).toBe(400);

        const folderErrHarness = yield* makeChatHttpHarness({
          scratchError: new ManagedProjectFolders.ScratchFolderError({
            folder: "/tmp/scratch",
            cause: new Error("EACCES"),
          }),
        });
        yield* folderErrHarness.seedProject({
          id: "proj-existing",
          title: "Existing Project",
        });
        const omittedInternalErr = yield* folderErrHarness.request("POST", "/api/chat/threads", {
          body: { title: "Should fail 500 on Scratch error" },
        });
        expect(omittedInternalErr.status).toBe(500);

        const countAfterErr = yield* folderErrHarness.sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM orchestration_v2_projection_threads
        `;
        expect(countAfterErr[0]?.n).toBe(0);
      }),
    ),
);

it.effect(
  "replays accepted POST /api/chat/* requests without re-claiming swept pending uploads (#532)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeChatHttpHarness();
        const proj = yield* harness.seedProject({ id: "proj-upload", title: "Upload Project" });
        yield* harness.fs.makeDirectory(harness.config.attachmentsDir, { recursive: true });

        const createPendingId = ChatAttachmentId.make(createPendingAttachmentId());
        const createPendingPath = harness.path.join(
          harness.config.attachmentsDir,
          `${createPendingId}.png`,
        );
        yield* harness.fs.writeFile(createPendingPath, PNG_BYTES);
        const createAttachment = {
          type: "image" as const,
          id: createPendingId,
          name: "initial.png",
          mimeType: "image/png",
          sizeBytes: PNG_BYTES.byteLength,
        };

        const firstCreate = yield* harness.request("POST", "/api/chat/threads", {
          body: {
            projectId: proj,
            title: "Thread With Upload",
            text: "See attached",
            attachments: [createAttachment],
            requestId: "create-upload-1",
          },
        });
        expect(firstCreate.status).toBe(200);
        const firstCreateJson = yield* jsonBody<CreateOrSendJson>(firstCreate);
        expect(firstCreateJson.messageId).toBeTruthy();
        expect(firstCreateJson.runId).toBeTruthy();

        // Simulate the pending-upload sweeper deleting the original pending file.
        yield* harness.fs.remove(createPendingPath);

        const retryCreate = yield* harness.request("POST", "/api/chat/threads", {
          body: {
            projectId: proj,
            title: "Thread With Upload",
            text: "See attached",
            attachments: [createAttachment],
            requestId: "create-upload-1",
          },
        });
        expect(retryCreate.status).toBe(200);
        expect(yield* jsonBody<CreateOrSendJson>(retryCreate)).toEqual(firstCreateJson);

        const createReadResp = yield* harness.request(
          "GET",
          `/api/chat/threads/${encodeURIComponent(firstCreateJson.threadId)}/messages`,
        );
        expect(createReadResp.status).toBe(200);
        const createReadBody = yield* jsonBody<{ readonly messages: ReadonlyArray<MessageJson> }>(
          createReadResp,
        );
        expect(createReadBody.messages).toHaveLength(1);
        expect(createReadBody.messages[0]?.attachments).toHaveLength(1);
        expect(createReadBody.messages[0]?.attachments[0]?.assetUrl).toMatch(
          /^\/api\/assets\/.+\/initial\.png$/,
        );

        const emptyThread = yield* harness.request("POST", "/api/chat/threads", {
          body: { projectId: proj, title: "Thread For Send Upload" },
        });
        expect(emptyThread.status).toBe(200);
        const emptyThreadJson = yield* jsonBody<CreateOrSendJson>(emptyThread);

        const sendPendingId = ChatAttachmentId.make(createPendingAttachmentId());
        const sendPendingPath = harness.path.join(
          harness.config.attachmentsDir,
          `${sendPendingId}.png`,
        );
        yield* harness.fs.writeFile(sendPendingPath, PNG_BYTES);
        const sendAttachment = {
          type: "image" as const,
          id: sendPendingId,
          name: "followup.png",
          mimeType: "image/png",
          sizeBytes: PNG_BYTES.byteLength,
        };

        const firstSend = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(emptyThreadJson.threadId)}/messages`,
          {
            body: {
              text: "Follow-up with image",
              attachments: [sendAttachment],
              requestId: "send-upload-1",
            },
          },
        );
        expect(firstSend.status).toBe(200);
        const firstSendJson = yield* jsonBody<CreateOrSendJson>(firstSend);

        // Simulate pending-upload sweep before retry.
        yield* harness.fs.remove(sendPendingPath);

        const retrySend = yield* harness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(emptyThreadJson.threadId)}/messages`,
          {
            body: {
              text: "Follow-up with image",
              attachments: [sendAttachment],
              requestId: "send-upload-1",
            },
          },
        );
        expect(retrySend.status).toBe(200);
        expect(yield* jsonBody<CreateOrSendJson>(retrySend)).toEqual(firstSendJson);

        const sendReadResp = yield* harness.request(
          "GET",
          `/api/chat/threads/${encodeURIComponent(emptyThreadJson.threadId)}/messages`,
        );
        expect(sendReadResp.status).toBe(200);
        const sendReadBody = yield* jsonBody<{ readonly messages: ReadonlyArray<MessageJson> }>(
          sendReadResp,
        );
        expect(sendReadBody.messages).toHaveLength(1);
        expect(sendReadBody.messages[0]?.attachments).toHaveLength(1);
        expect(sendReadBody.messages[0]?.attachments[0]?.assetUrl).toMatch(
          /^\/api\/assets\/.+\/followup\.png$/,
        );
      }),
    ),
);

it.effect(
  "rejects mismatched initial text or attachments when replaying a title-only POST /api/chat/threads requestId (#528)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeChatHttpHarness();
        const proj = yield* harness.seedProject({ id: "proj-title-only", title: "Title Only" });

        const created = yield* harness.request("POST", "/api/chat/threads", {
          body: { projectId: proj, title: "Empty Initial", requestId: "title-only-1" },
        });
        expect(created.status).toBe(200);
        const createdJson = yield* jsonBody<CreateOrSendJson>(created);
        expect(createdJson.messageId).toBeUndefined();
        expect(createdJson.runId).toBeUndefined();

        const replayWithText = yield* harness.request("POST", "/api/chat/threads", {
          body: {
            projectId: proj,
            title: "Empty Initial",
            text: "Unexpected extra message",
            requestId: "title-only-1",
          },
        });
        expect(replayWithText.status).toBe(400);

        const pendingId = ChatAttachmentId.make(createPendingAttachmentId(".png"));
        const replayWithAttachment = yield* harness.request("POST", "/api/chat/threads", {
          body: {
            projectId: proj,
            title: "Empty Initial",
            attachments: [
              {
                type: "image",
                id: pendingId,
                name: "x.png",
                mimeType: "image/png",
                sizeBytes: PNG_BYTES.byteLength,
              },
            ],
            requestId: "title-only-1",
          },
        });
        expect(replayWithAttachment.status).toBe(400);

        const exactReplay = yield* harness.request("POST", "/api/chat/threads", {
          body: { projectId: proj, title: "Empty Initial", requestId: "title-only-1" },
        });
        expect(exactReplay.status).toBe(200);
        expect(yield* jsonBody<CreateOrSendJson>(exactReplay)).toEqual(createdJson);

        const msgCount = yield* harness.sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM orchestration_v2_projection_messages
          WHERE thread_id = ${createdJson.threadId}
        `;
        const runCount = yield* harness.sql<{ readonly n: number }>`
          SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs
          WHERE thread_id = ${createdJson.threadId}
        `;
        expect(msgCount[0]?.n).toBe(0);
        expect(runCount[0]?.n).toBe(0);
      }),
    ),
);

it.effect(
  "resolves HTTP launch defaults for model validation, missing default model, and runtime mode limits (#531)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const noDefaultHarness = yield* makeChatHttpHarness({ defaultModelSelection: null });
        const noDefaultProj = yield* noDefaultHarness.seedProject({
          id: "proj-no-model",
          title: "No Default Model",
        });

        const missingModel = yield* noDefaultHarness.request("POST", "/api/chat/threads", {
          body: { projectId: noDefaultProj, title: "Missing Model" },
        });
        expect(missingModel.status).toBe(400);

        const unknownModel = yield* noDefaultHarness.request("POST", "/api/chat/threads", {
          body: {
            projectId: noDefaultProj,
            title: "Unknown Model",
            modelSelection: { instanceId: INSTANCE_ID, model: "does-not-exist" },
          },
        });
        expect(unknownModel.status).toBe(400);

        const narrowHarness = yield* makeChatHttpHarness({
          defaultModelSelection: DEFAULT_MODEL,
          defaultRuntimeMode: "full-access",
          supportedRuntimeModes: ["approval-required", "auto-accept-edits"],
        });
        const narrowProj = yield* narrowHarness.seedProject({
          id: "proj-narrow",
          title: "Narrow Provider",
        });

        const rejectedMode = yield* narrowHarness.request("POST", "/api/chat/threads", {
          body: {
            projectId: narrowProj,
            title: "Explicit Unsupported Mode",
            runtimeMode: "full-access",
          },
        });
        expect(rejectedMode.status).toBe(400);

        const steppedDown = yield* narrowHarness.request("POST", "/api/chat/threads", {
          body: { projectId: narrowProj, title: "Stepped Down Default Mode" },
        });
        expect(steppedDown.status).toBe(200);
        const steppedDownJson = yield* jsonBody<CreateOrSendJson>(steppedDown);
        const shell = yield* narrowHarness.threadManagement.getThreadShell(
          ThreadId.make(steppedDownJson.threadId),
        );
        expect(shell?.runtimeMode).toBe("auto-accept-edits");

        const worktreeHarness = yield* makeChatHttpHarness({
          defaultModelSelection: DEFAULT_MODEL,
          defaultThreadEnvMode: "worktree",
          gitExecute: () =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(128),
              stdout: "",
              stderr: "fatal: not a git repository (or any of the parent directories): .git",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        });
        const nonRepoProj = yield* worktreeHarness.seedProject({
          id: "proj-non-repo",
          title: "Plain Folder",
        });
        const nonRepoRes = yield* worktreeHarness.request("POST", "/api/chat/threads", {
          body: { projectId: nonRepoProj, title: "Plain Folder Chat" },
        });
        expect(nonRepoRes.status).toBe(200);
      }),
    ),
);

it.effect(
  "enforces C6 (managed maxRuntimeMode clamping, unknown instanceId 400), C7 (lineage/delegatedFrom filter), C8 (deleted replay 400 & concurrent lock), and C11 (canonical title & message projectId check)",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        // C6: managedPolicy.limits.maxRuntimeMode clamps omitted runtimeMode & unknown instanceId -> 400.
        const managedHarness = yield* makeChatHttpHarness({
          defaultModelSelection: DEFAULT_MODEL,
          defaultRuntimeMode: "full-access",
          managedMaxRuntimeMode: "auto-accept-edits",
        });
        const managedProj = yield* managedHarness.seedProject({
          id: "proj-managed",
          title: "Managed Project",
        });
        const otherProj = yield* managedHarness.seedProject({
          id: "proj-other",
          title: "Other Project",
        });

        const clampedRes = yield* managedHarness.request("POST", "/api/chat/threads", {
          body: { projectId: managedProj, title: "First line\nSecond line" },
        });
        expect(clampedRes.status).toBe(200);
        const clampedJson = yield* jsonBody<CreateOrSendJson>(clampedRes);
        // C11: canonical title echoed.
        expect(clampedJson.title).toBe("First line");
        const clampedShell = yield* managedHarness.threadManagement.getThreadShell(
          ThreadId.make(clampedJson.threadId),
        );
        expect(clampedShell?.runtimeMode).toBe("auto-accept-edits");

        const unknownInstanceRes = yield* managedHarness.request("POST", "/api/chat/threads", {
          body: {
            projectId: managedProj,
            title: "Unknown Instance",
            modelSelection: {
              instanceId: ProviderInstanceId.make("unknown-provider"),
              model: "any-model",
            },
          },
        });
        expect(unknownInstanceRes.status).toBe(400);

        // C11: optional projectId check on POST /api/chat/threads/:threadId/messages (404 on mismatch).
        const wrongProjSend = yield* managedHarness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(clampedJson.threadId)}/messages`,
          { body: { projectId: otherProj, text: "Wrong project" } },
        );
        expect(wrongProjSend.status).toBe(404);

        const rightProjSend = yield* managedHarness.request(
          "POST",
          `/api/chat/threads/${encodeURIComponent(clampedJson.threadId)}/messages`,
          { body: { projectId: managedProj, text: "Right project" } },
        );
        expect(rightProjSend.status).toBe(200);

        // C7: GET /api/chat/threads excludes sideChat, subagent, workflowStep, and delegatedFrom.
        const listedChat = makeThreadRecord({
          id: "chat-listed",
          projectId: managedProj,
          title: "Listed Chat",
        });
        const sideChat = makeThreadRecord({
          id: "chat-side",
          projectId: managedProj,
          title: "Side Chat",
          lineage: {
            rootThreadId: ThreadId.make("chat-listed"),
            parentThreadId: ThreadId.make("chat-listed"),
            relationshipToParent: "fork",
            sideChat: true,
          },
        });
        const subagentChat = makeThreadRecord({
          id: "chat-subagent",
          projectId: managedProj,
          title: "Subagent Chat",
          lineage: {
            rootThreadId: ThreadId.make("chat-listed"),
            parentThreadId: ThreadId.make("chat-listed"),
            relationshipToParent: "subagent",
          },
        });
        const workflowChat = makeThreadRecord({
          id: "chat-workflow",
          projectId: managedProj,
          title: "Workflow Chat",
          lineage: {
            rootThreadId: ThreadId.make("chat-workflow"),
            parentThreadId: null,
            relationshipToParent: null,
            workflowStep: true,
          },
        });
        const delegatedChat = makeThreadRecord({
          id: "chat-delegated",
          projectId: managedProj,
          title: "Delegated Chat",
          delegatedFrom: {
            environmentId: EnvironmentId.make("remote-env"),
            threadId: ThreadId.make("remote-parent"),
            title: "Remote Parent",
          },
        });
        yield* managedHarness.eventSink.write({
          events: [listedChat, sideChat, subagentChat, workflowChat, delegatedChat].map(
            (thread) => ({
              id: EventId.make(`evt:c7:${thread.id}`),
              type: "thread.created" as const,
              threadId: thread.id,
              occurredAt: BASE_TIME,
              payload: thread,
            }),
          ),
        });
        const listRes = yield* managedHarness.request(
          "GET",
          `/api/chat/threads?projectId=${encodeURIComponent(managedProj)}&status=all`,
        );
        expect(listRes.status).toBe(200);
        const listJson = yield* jsonBody<{
          readonly threads: ReadonlyArray<{ readonly id: string }>;
        }>(listRes);
        const listedIds = listJson.threads.map((t) => t.id);
        expect(listedIds).toContain("chat-listed");
        expect(listedIds).not.toContain("chat-side");
        expect(listedIds).not.toContain("chat-subagent");
        expect(listedIds).not.toContain("chat-workflow");
        expect(listedIds).not.toContain("chat-delegated");

        // C8: replaying a deleted thread's requestId returns HTTP 400 (not 500).
        const toDeleteRes = yield* managedHarness.request("POST", "/api/chat/threads", {
          body: { projectId: managedProj, title: "Will Delete", requestId: "delete-replay-1" },
        });
        expect(toDeleteRes.status).toBe(200);
        const toDeleteJson = yield* jsonBody<CreateOrSendJson>(toDeleteRes);
        yield* managedHarness.sql`
          UPDATE orchestration_v2_projection_threads
          SET deleted_at = ${DateTime.formatIso(BASE_TIME)}
          WHERE thread_id = ${toDeleteJson.threadId}
        `;
        const deletedReplayRes = yield* managedHarness.request("POST", "/api/chat/threads", {
          body: { projectId: managedProj, title: "Will Delete", requestId: "delete-replay-1" },
        });
        expect(deletedReplayRes.status).toBe(400);

        // C8: concurrent POST /api/chat/threads sharing a requestId serialize cleanly.
        const [concTitleOnly, concWithText] = yield* Effect.all(
          [
            managedHarness.request("POST", "/api/chat/threads", {
              body: { projectId: managedProj, title: "Concurrent", requestId: "conc-req-1" },
            }),
            managedHarness.request("POST", "/api/chat/threads", {
              body: {
                projectId: managedProj,
                title: "Concurrent",
                text: "Initial message",
                requestId: "conc-req-1",
              },
            }),
          ],
          { concurrency: "unbounded" },
        );
        // Whichever ran first succeeded (200); if title-only ran first, with-text gets 400;
        // if with-text ran first, title-only replays the accepted launch (200) cleanly.
        expect([200, 400]).toContain(concTitleOnly.status);
        expect([200, 400]).toContain(concWithText.status);
        expect(concTitleOnly.status === 200 || concWithText.status === 200).toBe(true);
      }),
    ),
);
