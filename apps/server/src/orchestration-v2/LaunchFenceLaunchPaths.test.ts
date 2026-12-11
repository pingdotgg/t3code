import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  type LaunchFenceHold,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { LaunchFence } from "../launchFence/LaunchFence.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import * as ProjectHandlers from "../mcp/toolkits/project/handlers.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DecisionAnswerFlow from "../pluginCards/core/decisionAnswerFlow.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import type { DispatchDecisionRecord } from "../pluginCards/dispatch/decisionRecord.ts";
import {
  decisionCardId,
  type DispatchDecisionSource,
} from "../pluginCards/dispatch/decisionSource.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Repositories from "../sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadImport from "./ThreadImportService.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const fenceMessage = "This account is paused for an update. Try again after the update finishes.";
const closed = { state: "closed" } satisfies LaunchFenceHold;
const heldCases = [
  { held: closed, message: fenceMessage },
  {
    held: { state: "stale" },
    message: `${fenceMessage} The fence has expired but has not been released.`,
  },
  {
    held: { state: "unreadable", reason: "the file is empty" },
    message: `${fenceMessage} The fence record cannot be read (the file is empty).`,
  },
] satisfies ReadonlyArray<{ held: LaunchFenceHold; message: string }>;

const projectId = ProjectId.make("project:fence-paths");
const threadId = ThreadId.make("thread:fence-launch");
const parentId = ThreadId.make("thread:mcp-parent");
const targetId = ThreadId.make("thread:message-target");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5" };
const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("These tests stop at durable admission"),
};
const provider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-21T10:00:00Z",
  models: [{ slug: "gpt-5", name: "gpt-5", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
} as const;

const launchInput = {
  commandId: CommandId.make("launch:first-message"),
  threadId,
  projectId,
  title: "Fence test",
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  workspaceStrategy: { type: "root", branch: "main" },
  initialMessage: { messageId: MessageId.make("message:launch"), text: "Start", attachments: [] },
  createdBy: "user",
  creationSource: "web",
} as const satisfies ThreadLaunch.ThreadLaunchInput;

const threadScope = {
  environmentId: EnvironmentId.make("environment:fence-paths"),
  requestNamespace: "thread:mcp-parent",
  thread: {
    threadId: parentId,
    providerSessionId: "provider-session:parent",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
} satisfies McpInvocationContext.McpInvocationScope;

const clientScope = (linked: boolean): McpInvocationContext.McpInvocationScope => ({
  ...threadScope,
  thread: undefined,
  requestNamespace: linked ? "client:peer" : "client:local",
  client: { sessionId: "mcp-client", label: "Workstation", access: "full-access", linked },
});

const withFence = Effect.fnUntraced(function* <A, E, R>(
  test: (fixture: {
    hold: Ref.Ref<LaunchFenceHold | null>;
    folderRequests: Ref.Ref<number>;
  }) => Effect.Effect<A, E, R>,
) {
  const hold = yield* Ref.make<LaunchFenceHold | null>(null);
  const folderRequests = yield* Ref.make(0);
  const fence = Layer.succeed(LaunchFence, { enforced: false, read: Ref.get(hold) });
  const database = SqlitePersistence.layerMemory;
  const registry = ProviderAdapterRegistry.layerFromAdapters([adapter]);
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    { name: "launch-fence-paths" },
    registry,
    { databaseLayer: database, runEffectWorker: false },
  ).pipe(Layer.provide(fence));
  const receipts = CommandReceiptStore.layer.pipe(Layer.provide(database));
  const settings = ServerSettings.layerTest();
  const threads = ThreadManagement.layer.pipe(
    Layer.provide(Layer.mergeAll(orchestration, receipts, settings)),
  );
  const node = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const config = ServerConfig.layerTest("/workspace", { prefix: "t3-fence-paths-" }).pipe(
    Layer.provide(node),
  );
  const projects = Layer.mock(ProjectService.ProjectService)({
    getById: (id) =>
      Effect.succeed(
        id !== projectId
          ? Option.none()
          : Option.some({
              id,
              title: "Project",
              workspaceRoot: "/workspace",
              repositoryIdentity: null,
              faviconPath: null,
              defaultModelSelection: modelSelection,
              defaultThreadEnvMode: "local",
              scripts: [],
              trackedFolders: [],
              pinnedAt: null,
              archivedAt: null,
              createdAt: "2026-11-21T10:00:00Z",
              updatedAt: "2026-11-21T10:00:00Z",
              deletedAt: null,
            }),
      ),
  });
  const dependencies = Layer.mergeAll(
    node,
    config,
    fence,
    projects,
    orchestration,
    receipts,
    registry,
    threads,
    settings,
    IdAllocator.layer,
    ProjectionStore.layer.pipe(Layer.provide(Layer.merge(database, NodeCrypto.layer))),
    DocumentText.layer.pipe(Layer.provide(node)),
    ProviderRegistryMock.layer([provider]),
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
      folderForThread: () =>
        Ref.update(folderRequests, (count) => count + 1).pipe(Effect.as(Option.none())),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({ currentBranch: () => Effect.succeed("main") }),
    Layer.mock(CheckpointStore.CheckpointStore)({}),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
    Layer.mock(TerminalManager.TerminalManager)({}),
    Layer.mock(TextGeneration.TextGeneration)({}),
    Layer.mock(TaskFolders.TaskFolders)({}),
    Layer.mock(GitVcsDriver.GitVcsDriver)({}),
    Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
    Layer.mock(SecretRequests.SecretRequests)({}),
    Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    Layer.mock(Repositories.SourceControlRepositoryService)({}),
    Layer.mock(HandoffImport.HandoffImport)({}),
    Layer.mock(ThreadImport.ThreadImportService)({}),
  );
  const launchDependencies = ThreadLaunch.layer.pipe(Layer.provideMerge(dependencies));
  const mcp = OrchestratorMcp.layer.pipe(Layer.provideMerge(launchDependencies));
  return yield* test({ hold, folderRequests }).pipe(Effect.provide(mcp));
});

const seedThread = Effect.fnUntraced(function* (id: ThreadId, withMessage = false) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${id}`),
    threadId: id,
    projectId,
    title: "Existing thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    ...(withMessage
      ? {
          initialMessage: {
            messageId: MessageId.make("message:parent"),
            text: "Work",
            attachments: [],
          },
        }
      : {}),
  });
});

it.effect.each(heldCases)(
  "refuses a new launch before preparing its workspace when the fence is $held.state",
  ({ held, message }) =>
    withFence(({ hold, folderRequests }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        yield* Ref.set(hold, held);
        const error = yield* ThreadMessageIntake.launchThread(launchInput).pipe(Effect.flip);
        expect(error).toMatchObject({ cause: { _tag: "LaunchFenceHeldError", message } });
        expect(yield* Ref.get(folderRequests)).toBe(0);
        expect(yield* threads.getThreadShell(threadId)).toBeNull();
        expect(yield* receipts.getByCommandId(launchInput.commandId)).toEqual(Option.none());

        yield* Ref.set(hold, null);
        const accepted = yield* ThreadMessageIntake.launchThread(launchInput);
        expect(accepted.threadId).toBe(threadId);
        expect(accepted.resumed).toBe(false);
        expect(accepted.projection.runs.map((run) => run.userMessageId)).toEqual([
          "message:launch",
        ]);
        expect(accepted.projection.messages.map((message) => message.text)).toEqual(["Start"]);
      }),
    ),
);

it.effect(
  "refuses concurrent copies of a new launch and replays the accepted launch after the fence closes again",
  () =>
    withFence(({ hold, folderRequests }) =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launch = ThreadMessageIntake.launchThread(launchInput);
        yield* Ref.set(hold, closed);
        const rejected = yield* Effect.all([Effect.flip(launch), Effect.flip(launch)], {
          concurrency: 2,
        });
        expect(rejected).toMatchObject([
          { cause: { _tag: "LaunchFenceHeldError" } },
          { cause: { _tag: "LaunchFenceHeldError" } },
        ]);
        expect(yield* Ref.get(folderRequests)).toBe(0);
        expect(yield* threads.getThreadShell(threadId)).toBeNull();

        yield* Ref.set(hold, null);
        const accepted = yield* launch;
        yield* Ref.set(hold, closed);
        const replayed = yield* launch;
        expect(replayed.resumed).toBe(true);
        expect(replayed.sequence).toBe(accepted.sequence);
        expect(replayed.projection.runs.map((run) => run.userMessageId)).toEqual([
          "message:launch",
        ]);
      }),
    ),
);

it.effect("creates a thread without an initial message while held", () =>
  withFence(({ hold }) =>
    Effect.gen(function* () {
      const { initialMessage: _initialMessage, ...empty } = launchInput;
      yield* Ref.set(hold, closed);
      const result = yield* ThreadMessageIntake.launchThread(empty);
      expect(result.projection.thread.id).toBe(threadId);
      expect(result.projection.runs).toEqual([]);
      expect(result.projection.messages).toEqual([]);
    }),
  ),
);

const uploadImage = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const id = ChatAttachmentId.make(createPendingAttachmentId()!);
  const pending = `${id}.png`;
  yield* fs.writeFile(path.join(attachmentsDir, pending), new Uint8Array([1, 2, 3]));
  return {
    pending,
    files: fs.readDirectory(attachmentsDir),
    attachment: {
      type: "image",
      id,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 3,
    } as const,
  };
});

it.effect(
  "keeps the pending upload and releases the claimed copy of a refused attachment-only launch",
  () =>
    withFence(({ hold }) =>
      Effect.gen(function* () {
        const { pending, files, attachment } = yield* uploadImage;
        const request = {
          ...launchInput,
          initialMessage: { ...launchInput.initialMessage, text: "", attachments: [attachment] },
        };
        yield* Ref.set(hold, closed);
        const error = yield* ThreadMessageIntake.launchThread(request).pipe(Effect.flip);
        expect(error).toMatchObject({
          cause: { _tag: "LaunchFenceHeldError", message: fenceMessage },
        });
        expect(yield* files).toEqual([pending]);
        const threads = yield* ThreadManagement.ThreadManagementService;
        expect(yield* threads.getThreadShell(threadId)).toBeNull();

        yield* Ref.set(hold, null);
        const accepted = yield* ThreadMessageIntake.launchThread(request);
        expect(accepted.projection.runs.map((run) => run.userMessageId)).toEqual([
          "message:launch",
        ]);
        expect(accepted.projection.messages[0]?.attachments.map(({ name }) => name)).toEqual([
          "image.png",
        ]);
      }),
    ),
);

it.effect("keeps the pending upload and releases the claimed copy of a refused send", () =>
  withFence(({ hold }) =>
    Effect.gen(function* () {
      yield* seedThread(targetId);
      const { pending, files, attachment } = yield* uploadImage;
      yield* Ref.set(hold, closed);
      const error = yield* ThreadMessageIntake.sendToThread({
        commandId: CommandId.make("send:attachment"),
        threadId: targetId,
        projectId,
        messageId: MessageId.make("message:attachment"),
        text: "Read this",
        attachments: [attachment],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "LaunchFenceHeldError", message: fenceMessage });
      expect(yield* files).toEqual([pending]);
    }),
  ),
);

const expectedMcpRefusal = { code: "invalid_request", message: fenceMessage };

it.effect("returns a retryable MCP refusal for delegation from an active parent", () =>
  withFence(({ hold }) =>
    Effect.gen(function* () {
      yield* seedThread(parentId, true);
      const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* Ref.set(hold, closed);
      const error = yield* mcp
        .delegateTask(threadScope, {
          task: "Check the build",
          clientRequestId: "delegate",
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject(expectedMcpRefusal);
      expect((yield* threads.getThreadRecords(parentId, ["subagents"])).subagents).toEqual([]);
    }),
  ),
);

it.effect("returns a retryable MCP refusal when creation includes a prompt", () =>
  withFence(({ hold }) =>
    Effect.gen(function* () {
      yield* seedThread(parentId, true);
      const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
      yield* Ref.set(hold, closed);
      const error = yield* mcp
        .createThreads(threadScope, {
          threads: [{ prompt: "Check the build" }],
          clientRequestId: "create",
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject(expectedMcpRefusal);
    }),
  ),
);

it.effect("allows MCP creation without a message and refuses the first prompt on a replay", () =>
  withFence(({ hold }) =>
    Effect.gen(function* () {
      yield* seedThread(parentId, true);
      const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* Ref.set(hold, closed);
      const created = yield* mcp.createThreads(threadScope, {
        threads: [{ title: "Draft" }],
        clientRequestId: "draft",
      });
      expect(created.threads).toMatchObject([{ status: "idle", runId: null, title: "Draft" }]);

      const error = yield* mcp
        .createThreads(threadScope, {
          threads: [{ title: "Draft", prompt: "Check the build" }],
          clientRequestId: "draft",
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject(expectedMcpRefusal);
      expect(
        (yield* threads.getThreadRecords(created.threads[0]!.threadId, ["runs"])).runs,
      ).toEqual([]);
    }),
  ),
);

it.effect.each([
  { caller: "local client", linked: false },
  { caller: "linked peer", linked: true },
])("returns a retryable MCP refusal for a send from a $caller", ({ linked }) =>
  withFence(({ hold }) =>
    Effect.gen(function* () {
      yield* seedThread(targetId);
      const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      yield* Ref.set(hold, closed);
      const error = yield* mcp
        .sendToThread(clientScope(linked), {
          threadId: targetId,
          message: "Check the build",
          clientRequestId: "send",
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject(expectedMcpRefusal);
      const { messages, runs } = yield* threads.getThreadRecords(targetId, ["messages", "runs"]);
      expect(messages).toEqual([]);
      expect(runs).toEqual([]);
    }),
  ),
);

it.effect.each([
  { caller: "local client", linked: false },
  { caller: "linked peer", linked: true },
])("returns a retryable MCP refusal for a launch from a $caller", ({ linked }) =>
  withFence(({ hold }) =>
    Effect.gen(function* () {
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer)),
      );
      const launch = toolkit
        .handle("t3_thread_launch", {
          title: "Check the build",
          message: "Check the build",
          clientRequestId: "tool-launch",
          projectId,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provideService(McpInvocationContext.McpInvocationContext, clientScope(linked)),
        );
      yield* Ref.set(hold, closed);
      const refused = (yield* launch).at(-1)?.result;

      yield* Ref.set(hold, null);
      expect((yield* launch).at(-1)?.result).toMatchObject({
        projectId,
        modelSelection,
        threadId: expect.stringMatching(/^mcp:launch:/),
        runId: expect.stringMatching(/^run:/),
      });
      expect(refused).toMatchObject(expectedMcpRefusal);
    }),
  ),
);

it.effect(
  "leaves a refused decision open, clears its posting progress, and accepts the same answer after release",
  () =>
    withFence(({ hold }) =>
      Effect.gen(function* () {
        yield* seedThread(targetId);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const transcriptPath = path.join(attachmentsDir, "claude-session.jsonl");
        yield* fs.writeFileString(transcriptPath, "");
        yield* fs.writeFileString(path.join(attachmentsDir, "dp"), "", { mode: 0o755 });

        const record = yield* Ref.make<DispatchDecisionRecord>({
          dir: attachmentsDir,
          schema: "decision/1",
          id: "build",
          kind: "guard-failure",
          part: "server",
          wave: 1,
          phase: "test",
          question: "What should happen next?",
          options: [{ key: "retry", label: "Retry the build", command: "dp retry" }],
          default: "",
          defaultReason: "",
          raisedAt: "2026-11-21T10:00:00Z",
          applyAfter: "0001-01-01T00:00:00Z",
          state: "open",
          choice: "",
          chosenBy: "",
          resolvedAt: "",
        });
        const progress = yield* Queue.unbounded<string | null>();
        const recordings = yield* Queue.unbounded<ProcessRunner.ProcessRunInput>();
        const source: DispatchDecisionSource = {
          id: "decision-test",
          recognize: () => [],
          resolve: () => Effect.succeed(null),
          changes: Stream.empty,
          live: Effect.succeed({
            decisions: [],
            waitingThreadIds: [],
            lastActivityByInitiative: new Map(),
          }),
          progressChanges: Stream.empty,
          findDecision: () =>
            Ref.get(record).pipe(Effect.map((record) => ({ record, threadId: targetId }))),
          setProgress: (_threadId, _cardId, next) =>
            Queue.offer(progress, next?.status ?? null).pipe(Effect.asVoid),
        };
        const flow = yield* DecisionAnswerFlow.make(source, () => Effect.succeed(true)).pipe(
          Effect.provideService(HostProcess.Environment, { PATH: attachmentsDir }),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provide(
            Layer.merge(
              Layer.mock(PluginThreadIndex)({
                claudeTranscript: () =>
                  Effect.succeed({ sessionId: "claude-session", transcriptPath }),
              }),
              Layer.mock(ProcessRunner.ProcessRunner)({
                run: (input) =>
                  Ref.update(record, (record) => ({
                    ...record,
                    state: "answered" as const,
                    choice: "retry",
                  })).pipe(
                    Effect.andThen(Queue.offer(recordings, input)),
                    Effect.as({
                      code: ChildProcessSpawner.ExitCode(0),
                      stdout: "",
                      stderr: "",
                      timedOut: false,
                      stdoutTruncated: false,
                      stderrTruncated: false,
                      stdoutInvalidUtf8: false,
                      stderrInvalidUtf8: false,
                    }),
                  ),
              }),
            ),
          ),
        );
        const answer = flow.answer({
          threadId: targetId,
          cardId: decisionCardId(attachmentsDir, "build"),
          optionKey: "retry",
        });
        for (const { held, message } of heldCases) {
          yield* Ref.set(hold, held);
          const error = yield* answer.pipe(Effect.flip);
          expect(error).toMatchObject({ reason: "unavailable", detail: message });
          expect((yield* Ref.get(record)).state).toBe("open");
          expect(yield* Queue.clear(progress)).toEqual(["posting", null]);
          expect(yield* Queue.size(recordings)).toBe(0);
        }
        expect((yield* threads.getThreadRecords(targetId, ["messages"])).messages).toEqual([]);

        yield* Ref.set(hold, null);
        expect(yield* answer).toEqual({ delivery: "started" });
        const messages = (yield* threads.getThreadRecords(targetId, ["messages"])).messages;
        expect(messages.map(({ text }) => text)).toEqual([
          "Decision build: Retry the build (retry)",
        ]);
        yield* fs.writeFileString(
          transcriptPath,
          `${JSON.stringify({
            type: "user",
            uuid: "u-retry",
            sessionId: "claude-session",
            timestamp: "2026-11-21T10:05:00Z",
            message: {
              role: "user",
              content: [{ type: "text", text: "Decision build: Retry the build (retry)" }],
            },
          })}\n`,
        );
        const recording = yield* Queue.take(recordings);
        expect(recording.args).toContain(`${transcriptPath}:u-retry`);
        expect((yield* Ref.get(record)).state).toBe("answered");
      }),
    ),
);
