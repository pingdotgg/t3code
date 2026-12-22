import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_WEBHOOK_SIGNATURE,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import { BotsLayer } from "../../bots/index.ts";
import * as BotMemoryService from "../../bots/BotMemoryService.ts";
import * as BotService from "../../bots/BotService.ts";
import * as McpSignIn from "../../mcpApps/McpSignIn.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as PreviewManager from "../../preview/Manager.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as HostResources from "../../resourceTelemetry/HostResources.ts";
import * as NativeTelemetryClient from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as ScheduledTaskDispatchHooks from "../../scheduledTasks/ScheduledTaskDispatchHooks.ts";
import * as VcsStatusBroadcaster from "../../vcs/VcsStatusBroadcaster.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "../../workspace/WorkspaceFolders.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpSignInNotices from "../McpSignInNotices.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as PreviewAutomationBroker from "../PreviewAutomationBroker.ts";
import * as WorktreeMcpService from "../WorktreeMcpService.ts";
import * as BotsHandlers from "./bots/handlers.ts";
import { BotsToolkit } from "./bots/tools.ts";
import * as EnvironmentHandlers from "./environment/handlers.ts";
import { EnvironmentToolkit } from "./environment/tools.ts";
import * as PreviewControlsHandlers from "./previewControls/handlers.ts";
import { PreviewControlsToolkit } from "./previewControls/tools.ts";
import * as ProjectHandlers from "./project/handlers.ts";
import { ProjectToolkit } from "./project/tools.ts";
import * as ThreadHandlers from "./thread/handlers.ts";
import { ThreadToolkit } from "./thread/tools.ts";
import * as WorktreeHandlers from "./worktree/handlers.ts";
import { WorktreeToolkit } from "./worktree/tools.ts";

const environmentId = EnvironmentId.make("env-local");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5",
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "expanded-capabilities-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "expanded-capabilities-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const threadScope = (
  threadId: ThreadId,
  extra?: Partial<McpInvocationContext.McpInvocationScope>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `thread:${threadId}`,
  capabilities: new Set(["orchestration", "worktree", "preview", "pull-requests", "issues"]),
  client: undefined,
  issuedAt: 1,
  thread: {
    threadId,
    providerSessionId: `session:${threadId}`,
    providerInstanceId,
  },
  ...extra,
});

const clientScope = (
  access: McpInvocationContext.McpClientCaller["access"],
  extra?: Partial<McpInvocationContext.McpInvocationScope>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `client:${access}`,
  capabilities: new Set(["orchestration", "worktree", "preview", "pull-requests", "issues"]),
  thread: undefined,
  issuedAt: 1,
  client: {
    sessionId: `session:${access}`,
    label: "Test Client",
    access,
  },
  ...extra,
});

const makeExpandedLayer = (options?: {
  readonly baseDir?: string;
  readonly settings?: NonNullable<
    Parameters<typeof McpToolkitSupport.makeMcpTestBaseLayer>[0]
  >["settings"];
}) => {
  const base = Layer.mergeAll(
    DocumentText.layer,
    VcsStatusBroadcaster.layer.pipe(Layer.provide(VcsStatusBroadcaster.layerAutoPullPolicy)),
  ).pipe(
    Layer.provideMerge(
      McpToolkitSupport.makeMcpTestBaseLayer({
        prefix: "t3-expanded-caps-",
        name: "expanded-caps",
        ...(options?.baseDir === undefined ? {} : { baseDir: options.baseDir }),
        ...(options?.settings === undefined ? {} : { settings: options.settings }),
      }),
    ),
  );

  const optionalServices = Layer.mergeAll(
    WorkspaceFileSystem.layer.pipe(Layer.provideMerge(WorkspaceEntries.layer)),
    WorkspaceFolders.layer,
    HostResources.layer.pipe(Layer.provide(NativeTelemetryClient.layerTest())),
    Layer.fresh(McpSignIn.layer).pipe(
      Layer.provide(McpSignInNotices.layer),
      Layer.provide(McpProviderSessions.layer),
    ),
    ThreadCommandExecutor.layer,
    PreviewManager.layer,
    PreviewAutomationBroker.layer,
    WorktreeMcpService.layer,
    BotsLayer.pipe(Layer.provideMerge(ScheduledTaskDispatchHooks.layer)),
  ).pipe(Layer.provideMerge(base));

  const toolkits = Layer.mergeAll(
    McpHttpServer.toolkitRegistration(ThreadToolkit, ThreadHandlers.layer),
    McpHttpServer.toolkitRegistration(ProjectToolkit, ProjectHandlers.layer),
    McpHttpServer.toolkitRegistration(WorktreeToolkit, WorktreeHandlers.layer),
    McpHttpServer.toolkitRegistration(EnvironmentToolkit, EnvironmentHandlers.layer),
    McpHttpServer.toolkitRegistration(PreviewControlsToolkit, PreviewControlsHandlers.layer),
    McpHttpServer.toolkitRegistration(BotsToolkit, BotsHandlers.layer),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(optionalServices),
  );

  return toolkits;
};

const callTool = (
  name: string,
  args: Record<string, unknown>,
  invocation: McpInvocationContext.McpInvocationScope,
) =>
  Effect.flatMap(McpServer.McpServer, (server) =>
    server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      ),
  );

const parseError = (result: McpSchema.CallToolResult) => {
  const first = result.content[0];
  return result.isError === true && first?.type === "text" ? JSON.parse(first.text) : undefined;
};

const seedRunningThread = (
  threadId: ThreadId,
  projectId: ProjectId,
  options?: {
    readonly worktreePath?: string | null;
    readonly runtimeMode?: "approval-required" | "auto" | "full-access";
    readonly interactionMode?: "default" | "plan";
    readonly activeRun?: boolean;
  },
) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const baseShell = McpToolAccessTestkit.liveThreadShell(threadId, {
      ...(options?.runtimeMode === undefined ? {} : { runtimeMode: options.runtimeMode }),
      ...(options?.interactionMode === undefined
        ? {}
        : { interactionMode: options.interactionMode }),
      activeRunId: null,
    });
    const shell = {
      ...baseShell,
      projectId,
      providerInstanceId,
      modelSelection,
      worktreePath: options?.worktreePath ?? null,
    };
    const events: Array<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make(`seed:thread:${threadId}`),
        type: "thread.created",
        threadId,
        occurredAt: shell.createdAt,
        payload: McpToolAccessTestkit.idleThreadProjection(shell).thread,
      },
    ];
    if (options?.activeRun === true) {
      const runId = RunId.make(`run:${threadId}`);
      events.push({
        id: EventId.make(`seed:run:${threadId}`),
        type: "run.created",
        threadId,
        runId,
        occurredAt: shell.createdAt,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`msg:${threadId}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: shell.createdAt,
          startedAt: shell.createdAt,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }
    yield* eventSink.write({ events });
  });

it.effect(
  "covers thread workspace move, project promotion, mode guards, file confinement, worktree bounds, webhook/bot redaction, and preview controls",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-exp-base-" });
        const projADir = path.join(baseDir, "project-a");
        const projBDir = path.join(baseDir, "project-b");
        const customDir = path.join(baseDir, "custom-dir");
        const outsideDir = path.join(baseDir, "outside-dir");
        yield* fs.makeDirectory(projADir, { recursive: true });
        yield* fs.makeDirectory(projBDir, { recursive: true });
        yield* fs.makeDirectory(customDir, { recursive: true });
        yield* fs.makeDirectory(outsideDir, { recursive: true });
        yield* fs.makeDirectory(path.join(projADir, "sub"), { recursive: true });
        yield* fs.writeFileString(path.join(projADir, "sub", "hello.txt"), "hello world");

        yield* Effect.gen(function* () {
          const projects = yield* ProjectService.ProjectService;
          const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const tasks = yield* ScheduledTaskService.ScheduledTaskService;
          const bots = yield* BotService.BotService;
          const botMemory = yield* BotMemoryService.BotMemoryService;
          const sql = yield* SqlClient.SqlClient;

          const projAId = ProjectId.make("exp-proj-a");
          const projBId = ProjectId.make("exp-proj-b");
          yield* projects.create({
            commandId: CommandId.make("exp-create-proj-a"),
            projectId: projAId,
            title: "Project A",
            workspaceRoot: projADir,
          });
          yield* projects.create({
            commandId: CommandId.make("exp-create-proj-b"),
            projectId: projBId,
            title: "Project B",
            workspaceRoot: projBDir,
          });

          // 1. mn_thread_move_workspace: idle moves immediately; directory requires full-access; own active turn defers.
          const idleThreadId = ThreadId.make("exp-thread-idle");
          yield* seedRunningThread(idleThreadId, projAId, { activeRun: false });
          const approvalThreadId = ThreadId.make("exp-thread-approval");
          yield* seedRunningThread(approvalThreadId, projAId, {
            runtimeMode: "approval-required",
            activeRun: false,
          });

          const refusedDir = yield* callTool(
            "mn_thread_move_workspace",
            {
              threadId: approvalThreadId,
              target: { type: "directory", path: customDir },
            },
            clientScope("approval-required"),
          );
          expect(parseError(refusedDir)?.code).toBe("capability_denied");

          const moveToB = yield* callTool(
            "mn_thread_move_workspace",
            {
              threadId: idleThreadId,
              target: { type: "project", projectId: projBId },
            },
            clientScope("full-access"),
          );
          expect(moveToB.isError).not.toBe(true);
          expect(moveToB.structuredContent).toEqual({
            projectId: projBId,
            cwd: projBDir,
            movesWhenTurnEnds: false,
          });

          const moveToScratch = yield* callTool(
            "mn_thread_move_workspace",
            {
              threadId: idleThreadId,
              target: { type: "scratch" },
            },
            clientScope("full-access"),
          );
          expect(moveToScratch.isError).not.toBe(true);
          const scratchResult = moveToScratch.structuredContent as {
            readonly projectId: ProjectId;
            readonly cwd: string;
            readonly movesWhenTurnEnds: boolean;
          };
          expect(scratchResult.movesWhenTurnEnds).toBe(false);
          expect(yield* managedFolders.isScratchProject(scratchResult.projectId)).toBe(true);

          const activeSelfId = ThreadId.make("exp-thread-active-self");
          yield* seedRunningThread(activeSelfId, projAId, { activeRun: true });
          const deferredSelf = yield* callTool(
            "mn_thread_move_workspace",
            {
              target: { type: "project", projectId: projBId },
            },
            threadScope(activeSelfId),
          );
          expect(deferredSelf.isError).not.toBe(true);
          expect(deferredSelf.structuredContent).toEqual({
            projectId: projBId,
            cwd: projBDir,
            movesWhenTurnEnds: true,
          });

          // 2. mn_project_create_from_thread promotes an idle scratch thread into a project in place.
          const scratchRoot = yield* fs.realPath(
            Option.getOrThrow(yield* managedFolders.scratchRoot),
          );
          const promoFolder = path.join(scratchRoot, "scratch-promo-folder");
          yield* fs.makeDirectory(promoFolder, { recursive: true });
          const scratchInfo = yield* managedFolders.ensureScratchProject;
          const promoThreadId = ThreadId.make("exp-thread-promote");
          yield* seedRunningThread(promoThreadId, scratchInfo.projectId, {
            worktreePath: promoFolder,
            activeRun: false,
          });
          const promoted = yield* callTool(
            "mn_project_create_from_thread",
            { threadId: promoThreadId },
            clientScope("full-access"),
          );
          expect(promoted.isError).not.toBe(true);
          const promotedPayload = promoted.structuredContent as {
            readonly projectId: ProjectId;
            readonly promotesWhenTurnEnds: boolean;
          };
          expect(promotedPayload.promotesWhenTurnEnds).toBe(false);
          const promotedShell = yield* threads.getThreadShell(promoThreadId);
          expect(promotedShell?.projectId).toBe(promotedPayload.projectId);
          expect(
            Option.getOrUndefined(yield* projects.getById(promotedPayload.projectId))
              ?.workspaceRoot,
          ).toBe(promoFolder);

          // 3. mn_thread_configure mutates modes and refuses escalation above caller or ceiling.
          const restrictedThreadId = ThreadId.make("exp-thread-restricted");
          yield* seedRunningThread(restrictedThreadId, projAId, {
            runtimeMode: "approval-required",
            interactionMode: "plan",
            activeRun: true,
          });
          const escalatedByCaller = yield* callTool(
            "mn_thread_configure",
            { threadId: idleThreadId, runtimeMode: "full-access" },
            threadScope(restrictedThreadId),
          );
          expect(escalatedByCaller.isError).toBe(true);

          const ceilingBlocked = yield* callTool(
            "mn_thread_configure",
            { threadId: idleThreadId, runtimeMode: "full-access" },
            clientScope("full-access", { runtimeModeCeiling: "auto" }),
          );
          expect(parseError(ceilingBlocked)?.code).toBe("runtime_mode_escalation_denied");

          const validConfigure = yield* callTool(
            "mn_thread_configure",
            { threadId: idleThreadId, interactionMode: "plan", runtimeMode: "auto" },
            clientScope("full-access"),
          );
          expect(validConfigure.isError).not.toBe(true);
          const configuredShell = yield* threads.getThreadShell(idleThreadId);
          expect(configuredShell?.interactionMode).toBe("plan");
          expect(configuredShell?.runtimeMode).toBe("auto");

          // 4. mn_project_files allows contained reads/lists and rejects traversal/absolute escapes.
          const readOk = yield* callTool(
            "mn_project_files",
            { action: "read_file", projectId: projAId, relativePath: "sub/hello.txt" },
            clientScope("read-only"),
          );
          expect(readOk.isError).not.toBe(true);
          expect(
            (readOk.structuredContent as { readonly result: { readonly contents: string } }).result
              .contents,
          ).toBe("hello world");

          for (const badPath of ["/etc/passwd", "../outside-dir/secret.txt", "sub/../../outside"]) {
            const rejectedRead = yield* callTool(
              "mn_project_files",
              { action: "read_file", projectId: projAId, relativePath: badPath },
              clientScope("read-only"),
            );
            expect(rejectedRead.isError).toBe(true);
          }
          const rejectedDirList = yield* callTool(
            "mn_project_files",
            { action: "list_entries", projectId: projAId, directoryPath: "../project-b" },
            clientScope("read-only"),
          );
          expect(rejectedDirList.isError).toBe(true);

          // 5. mn_vcs_worktree rejects create with explicit path outside known workspaces.
          const badWorktreeCreate = yield* callTool(
            "mn_vcs_worktree",
            {
              action: "create",
              projectId: projAId,
              refName: "main",
              path: path.join(outsideDir, "escaped-wt"),
            },
            clientScope("full-access"),
          );
          expect(badWorktreeCreate.isError).toBe(true);

          // 6. mn_scheduled_task_webhooks redacts headers/query and strips webhook secrets, plus refuses mismatched env.
          const taskId = ScheduledTaskId.make("exp-webhook-task");
          const createdWebhook = yield* tasks.upsert({
            id: taskId,
            title: "Webhook task",
            prompt: "Run checks",
            enabled: true,
            schedule: {
              type: "webhook",
              signature: { ...DEFAULT_WEBHOOK_SIGNATURE, secret: "hook-secret" },
            },
            projectId: projAId,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          });
          expect(createdWebhook.task.webhook).toBeDefined();
          yield* sql`
            INSERT INTO scheduled_task_webhook_deliveries (
              delivery_id, task_id, received_at, method, query, headers_json, body,
              body_bytes, body_truncated, outcome, signature_verified,
              missing_fields_json, rendered_prompt, error
            ) VALUES (
              'deliv-1', ${taskId}, '2026-12-15T00:00:00.000Z', 'POST',
              '?token=raw-secret-token&keep=yes',
              '{"authorization":"Bearer raw-jwt","x-api-key":"raw-key","x-safe":"visible"}',
              '{}', 2, 0, 'accepted', 1, '[]', 'Run checks', NULL
            )
          `;
          const deliveryRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "get_delivery", id: taskId, deliveryId: "deliv-1" },
            clientScope("read-only"),
          );
          expect(deliveryRes.isError).not.toBe(true);
          const deliveryPayload = (
            deliveryRes.structuredContent as {
              readonly result: {
                readonly delivery: {
                  readonly query: string;
                  readonly headers: Readonly<Record<string, string>>;
                };
              };
            }
          ).result.delivery;
          expect(deliveryPayload.query).not.toContain("raw-secret-token");
          expect(deliveryPayload.headers["authorization"]).toBe("[redacted]");
          expect(deliveryPayload.headers["x-api-key"]).toBe("[redacted]");
          expect(deliveryPayload.headers["x-safe"]).toBe("visible");

          const narrowToggleRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: taskId, enabled: false },
            clientScope("approval-required"),
          );
          expect(narrowToggleRes.isError).toBe(true);
          expect(parseError(narrowToggleRes)?.code).toBe("runtime_mode_escalation_denied");

          const narrowPlanToggleRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: taskId, enabled: false },
            clientScope("full-access", {
              client: {
                sessionId: "client-1",
                label: "plan-client",
                access: "full-access",
                linked: false,
                narrowedTo: { runtimeMode: "full-access", interactionMode: "plan" },
              },
            }),
          );
          expect(narrowPlanToggleRes.isError).toBe(true);
          expect(parseError(narrowPlanToggleRes)?.code).toBe("interaction_mode_escalation_denied");

          const readOnlyToggleRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: taskId, enabled: false },
            clientScope("read-only"),
          );
          expect(readOnlyToggleRes.isError).toBe(true);
          expect(parseError(readOnlyToggleRes)?.code).toBe("capability_denied");

          const toggleRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: taskId, enabled: false },
            clientScope("full-access"),
          );
          expect(toggleRes.isError).not.toBe(true);
          expect(
            "webhook" in
              (toggleRes.structuredContent as { readonly result: { readonly task: object } }).result
                .task,
          ).toBe(false);

          // Already-disabled full-access task must still deny narrow callers (no-op leak check).
          const narrowNoopRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: taskId, enabled: false },
            clientScope("approval-required"),
          );
          expect(narrowNoopRes.isError).toBe(true);
          expect(parseError(narrowNoopRes)?.code).toBe("runtime_mode_escalation_denied");

          const narrowEnableRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: taskId, enabled: true },
            clientScope("auto"),
          );
          expect(narrowEnableRes.isError).toBe(true);
          expect(parseError(narrowEnableRes)?.code).toBe("runtime_mode_escalation_denied");

          // Fenced linked caller must be rejected.
          const fencedToggleRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: taskId, enabled: true },
            clientScope("full-access", {
              client: {
                sessionId: "peer-1",
                label: "peer",
                access: "auto",
                linked: true,
              },
            }),
          );
          expect(fencedToggleRes.isError).toBe(true);
          expect(parseError(fencedToggleRes)?.code).toBe("capability_denied");
          expect(parseError(fencedToggleRes)?.message).toContain("linked environment");

          // Optimistic guard: if thread_id changes between authorize() and UPDATE, setEnabled refuses.
          const toctouTaskId = ScheduledTaskId.make("task-webhook-toctou-1");
          const toctouThreadId = ThreadId.make("exp-thread-toctou-full");
          yield* seedRunningThread(toctouThreadId, projAId, {
            runtimeMode: "full-access",
            activeRun: false,
          });
          yield* tasks.upsert({
            id: toctouTaskId,
            title: "TOCTOU Webhook",
            prompt: "Run checks",
            enabled: false,
            schedule: {
              type: "webhook",
              signature: { ...DEFAULT_WEBHOOK_SIGNATURE, secret: "hook-secret" },
            },
            projectId: projAId,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          });
          const toctouResult = yield* Effect.exit(
            tasks.setEnabled(
              { id: toctouTaskId, enabled: true },
              {
                authorize: () =>
                  sql`UPDATE scheduled_tasks SET thread_id = ${toctouThreadId} WHERE task_id = ${toctouTaskId}`.pipe(
                    Effect.asVoid,
                  ),
              },
            ),
          );
          expect(toctouResult._tag).toBe("Failure");
          const afterToctou = yield* tasks.find(toctouTaskId);
          expect(afterToctou?.enabled).toBe(false);

          // Bound-thread mode escalation must be checked against the thread's live mode.
          const boundFullAccessThreadId = ThreadId.make("exp-thread-bound-full");
          yield* seedRunningThread(boundFullAccessThreadId, projAId, {
            runtimeMode: "full-access",
            activeRun: false,
          });
          const boundTaskId = ScheduledTaskId.make("task-webhook-bound-1");
          yield* tasks.upsert({
            id: boundTaskId,
            title: "Bound Webhook",
            prompt: "Run checks",
            enabled: false,
            schedule: {
              type: "webhook",
              signature: { ...DEFAULT_WEBHOOK_SIGNATURE, secret: "hook-secret" },
            },
            projectId: projAId,
            threadId: boundFullAccessThreadId,
            threadMode: "continue",
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "approval-required",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          });
          // boundFullAccessThreadId runs in full-access, so an approval-required caller cannot toggle it.
          const boundNarrowRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: boundTaskId, enabled: true },
            clientScope("approval-required"),
          );
          expect(boundNarrowRes.isError).toBe(true);
          expect(parseError(boundNarrowRes)?.code).toBe("runtime_mode_escalation_denied");

          // Agent guard attribution: enabling a user-created routine below the agent interval floor fails.
          const shortUserTaskId = ScheduledTaskId.make("task-short-user-1");
          yield* tasks.upsert({
            id: shortUserTaskId,
            title: "Short User Routine",
            prompt: "Tick",
            enabled: false,
            schedule: { type: "interval", everyMs: 60_000 },
            projectId: projAId,
            workspaceStrategy: { type: "root" },
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            createdBy: "user",
            creationSource: "web",
          });
          const shortEnableRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "set_enabled", id: shortUserTaskId, enabled: true },
            clientScope("full-access"),
          );
          expect(shortEnableRes.isError).toBe(true);
          expect(parseError(shortEnableRes)?.message).toContain("interval");

          const wrongEnvRes = yield* callTool(
            "mn_scheduled_task_webhooks",
            { action: "list_deliveries", id: taskId },
            clientScope("read-only", { environmentId: EnvironmentId.make("wrong-env") }),
          );
          expect(parseError(wrongEnvRes)?.code).toBe("capability_denied");

          // 7. bot_manage enforces approval, blocks IDENTITY.md variants, and strips webhook configs.
          const bot = yield* bots.create({
            name: "Ops Bot",
            rolePrompt: "Assist with ops.",
            assignedProjectIds: [projAId],
            preferredModelSelection: modelSelection,
          });
          yield* botMemory.writeFile(bot, { relativePath: "topics/ops.md", content: "temp" });

          const deleteWithoutApproval = yield* callTool(
            "bot_manage",
            { action: "delete", botId: bot.id },
            clientScope("full-access"),
          );
          expect(deleteWithoutApproval.isError).toBe(true);

          for (const protectedIdentity of [
            "IDENTITY.md",
            "./IDENTITY.md",
            "identity.md",
            "sub/../IDENTITY.md",
          ]) {
            const blockedIdentityDelete = yield* callTool(
              "bot_manage",
              { action: "memory_delete", botId: bot.id, relativePath: protectedIdentity },
              clientScope("full-access"),
            );
            expect(blockedIdentityDelete.isError).toBe(true);
          }

          const deleteTopicRes = yield* callTool(
            "bot_manage",
            { action: "memory_delete", botId: bot.id, relativePath: "topics/ops.md" },
            clientScope("full-access"),
          );
          expect(deleteTopicRes.isError).not.toBe(true);

          const routineSaved = yield* callTool(
            "bot_manage",
            {
              action: "routines_upsert",
              botId: bot.id,
              title: "Daily Digest",
              prompt: "Summarize activity.",
              projectId: projAId,
              schedule: { type: "interval", everyMs: 300_000 },
            },
            clientScope("full-access"),
          );
          expect(routineSaved.isError).not.toBe(true);
          const upsertedRoutine = (
            routineSaved.structuredContent as {
              readonly result: { readonly routine: { readonly task: Record<string, unknown> } };
            }
          ).result.routine;
          expect("webhook" in upsertedRoutine.task).toBe(false);

          const routinesListed = yield* callTool(
            "bot_manage",
            { action: "routines_list", botId: bot.id },
            clientScope("read-only"),
          );
          expect(routinesListed.isError).not.toBe(true);
          const listedRoutines = (
            routinesListed.structuredContent as {
              readonly result: {
                readonly routines: ReadonlyArray<{ readonly task: Record<string, unknown> }>;
              };
            }
          ).result.routines;
          expect(listedRoutines).toHaveLength(1);
          expect("webhook" in listedRoutines[0]!.task).toBe(false);

          // 8. mn_preview_control_get returns read-only preview control state.
          const previewControl = yield* callTool(
            "mn_preview_control_get",
            {},
            threadScope(idleThreadId),
          );
          expect(previewControl.isError).not.toBe(true);
          expect(previewControl.structuredContent).toMatchObject({ holder: "agent" });
        }).pipe(Effect.provide(makeExpandedLayer({ baseDir })));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);
