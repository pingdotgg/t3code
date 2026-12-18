// oxlint-disable effecttsgo/node-builtin-import -- seeds and reads attachment files synchronously to assert what intake stored
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EventId,
  GuestMessageId,
  GuestShareId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import { OrchestratorDispatchError, OrchestratorProjectionError } from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

function makeIntakeRuntime(captured: Array<OrchestrationV2ServerCommand>) {
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-message-intake" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of({
        ...threads,
        dispatch: (command) => {
          captured.push(command);
          return Effect.fail(
            new OrchestratorDispatchError({
              commandId: command.commandId,
              commandType: command.type,
              cause: "Stop after intake",
            }),
          );
        },
      });
    }),
  ).pipe(Layer.provide(baseRuntime));
  return Layer.merge(baseRuntime, decoratedThreads);
}

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-answer");
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:answer:thread", makeThread(threadId, now), now)],
      });
      yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-1"),
        threadId,
        requestId: RuntimeRequestId.make("request-1"),
        answers: { q: ["Selected option"] },
        attachmentsByQuestionId: {
          q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(captured).toHaveLength(1);
    const command = captured[0]!;
    expect(command.type).toBe("runtime-request.respond");
    if (command.type !== "runtime-request.respond") return;
    const attachment = command.attachmentsByQuestionId?.q?.[0];
    expect(attachment).toBeDefined();
    const path = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment: attachment!,
    });
    expect(path).not.toBeNull();
    expect(NodeFS.readFileSync(path!)).toEqual(Buffer.from([1, 2, 3]));
    expect(command.answers?.q).toEqual([
      "Selected option",
      `Attached image "screen.png": ${JSON.stringify(path)}`,
    ]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("retains claimed copies when dispatch failure may have been accepted", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-ambiguous");
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const result = yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:ambiguous:thread", makeThread(threadId, now), now)],
      });
      return yield* dispatchCommand({
        type: "runtime-request.respond",
        commandId: CommandId.make("answer-ambiguous"),
        threadId,
        requestId: RuntimeRequestId.make("request-ambiguous"),
        answers: { q: ["one"] },
        attachmentsByQuestionId: {
          q: [
            {
              type: "image",
              id: pendingId,
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
      }).pipe(Effect.result);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));

    expect(result._tag).toBe("Failure");
    expect(captured).toHaveLength(1);
    const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
      entry.startsWith("thread-ambiguous-"),
    );
    expect(threadFiles).toHaveLength(1);
    expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(true);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("sends a guest message with the guest's files, never ones the client names", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const threadId = ThreadId.make("thread-guest");
    const guestFile = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId("thread-guest")!),
      name: "screen.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${guestFile.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const guestMessageId = GuestMessageId.make("guest-message:files");
    const captured: Array<OrchestrationV2ServerCommand> = [];
    const guestThread = makeThread(threadId, now, {
      guestShare: {
        id: GuestShareId.make("share:guest-files"),
        host: "guest.example.test",
        createdAt: nowIso,
        expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 24 })),
        guestName: "Guest",
        messages: [
          {
            id: guestMessageId,
            text: "",
            status: "pending",
            submittedAt: nowIso,
            attachments: [guestFile],
          },
        ],
      },
    });

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({
        events: [threadCreatedEvent("intake:guest:thread", guestThread, now)],
      });
      const send = dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("send-guest-message"),
        threadId,
        messageId: MessageId.make("message-guest"),
        guestMessageId,
        text: "",
        attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(Effect.flip);

      yield* send;
      expect(captured).toMatchObject([{ type: "message.dispatch", attachments: [guestFile] }]);

      yield* sink.write({
        events: [
          {
            id: EventId.make("intake:guest:deleted"),
            type: "thread.deleted",
            threadId,
            occurredAt: now,
            payload: { ...guestThread, deletedAt: now },
          },
        ],
      });
      expect((yield* send)._tag).toBe("AttachmentClaimError");
      expect(captured).toHaveLength(1);
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread-sign-out-edit");
    const image = {
      type: "image" as const,
      id: ChatAttachmentId.make(createAttachmentId(threadId)!),
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const config = yield* ServerConfig.ServerConfig;
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${image.id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: Array<OrchestrationV2ServerCommand> = [];

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const attachedRunId = RunId.make("attached");
      const bareRunId = RunId.make("bare");
      const attachedMessageId = MessageId.make("attached");
      const bareMessageId = MessageId.make("bare");
      const thread = makeThread(threadId, now);
      yield* sink.write({
        events: [
          threadCreatedEvent("intake:logout:thread", thread, now),
          messageUpdatedEvent(
            "intake:logout:msg:attached",
            makeMessage(threadId, attachedMessageId, now, {
              runId: attachedRunId,
              role: "user",
              text: "first",
              attachments: [image],
            }),
            now,
          ),
          messageUpdatedEvent(
            "intake:logout:msg:bare",
            makeMessage(threadId, bareMessageId, now, {
              runId: bareRunId,
              role: "user",
              text: "second",
              attachments: [],
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:attached",
            "run.created",
            makeRun(threadId, attachedRunId, now, {
              ordinal: 1,
              userMessageId: attachedMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
          runEvent(
            "intake:logout:run:bare",
            "run.created",
            makeRun(threadId, bareRunId, now, {
              ordinal: 2,
              userMessageId: bareMessageId,
              status: "queued",
              startedAt: null,
              completedAt: null,
            }),
            now,
          ),
        ],
      });
      // Record an accepted command receipt for a run that already left the queue.
      yield* sink.commitCommand({
        commandId: CommandId.make("edit-replayed-false"),
        commandType: "queued-run.edit",
        threadId,
        acceptedAt: now,
        effects: [],
        events: [
          {
            id: EventId.make("intake:logout:replayed-receipt"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: thread,
          },
        ],
      });

      // The edit omits `attachments`, as an older client's does, so the queued ones stay.
      const edit = (run: string, managesProviders: boolean) =>
        dispatchCommand(
          {
            type: "queued-run.edit",
            commandId: CommandId.make(`edit-${run}-${managesProviders}`),
            threadId,
            runId: RunId.make(run),
            text: " /LOGOUT ",
          },
          { managesProviders },
        ).pipe(Effect.flip);

      expect((yield* edit("bare", false))._tag).toBe("EnvironmentAuthorizationError");
      expect((yield* edit("started", false))._tag).toBe("EnvironmentAuthorizationError");
      expect(captured).toEqual([]);
      yield* edit("attached", false);
      yield* edit("bare", true);
      // A retry of an accepted edit reaches its receipt after its run left the queue.
      yield* edit("replayed", false);
      // The kept files are pinned, so an edit racing this one cannot strip them afterwards.
      expect(captured).toMatchObject([
        { runId: "attached", attachments: [image] },
        { runId: "bare" },
        { runId: "replayed" },
      ]);
      expect(captured[1]).not.toHaveProperty("attachments");
      expect(captured[2]).not.toHaveProperty("attachments");
    }).pipe(Effect.provide(makeIntakeRuntime(captured)));
  }).pipe(Effect.provide(layerIntakeTest)),
);

const makePostCommitLaunchLayer = (
  mode: "projection-error" | "project-mismatch",
  onDispatched: { committed: boolean },
) => {
  const projectId = ProjectId.make("project:intake-post-commit");
  const movedProjectId = ProjectId.make("project:intake-post-commit-moved");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.1-codex",
  } as const;
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: process.cwd(),
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-intake-post-commit-",
    name: "thread-intake-post-commit",
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId: modelSelection.instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
        openSession: () => Effect.die("provider execution is disabled in intake tests"),
      },
    ]),
  });
  const overrides = Layer.mergeAll(
    DocumentText.layer.pipe(Layer.provide(base)),
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
    Layer.effect(
      ThreadManagementService.ThreadManagementService,
      Effect.map(ThreadManagementService.ThreadManagementService, (threads) =>
        ThreadManagementService.ThreadManagementService.of({
          ...threads,
          dispatch: (command) =>
            threads.dispatch(command).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (command.type === "thread.create") onDispatched.committed = true;
                }),
              ),
            ),
          getThreadShell: (threadId) =>
            threads.getThreadShell(threadId).pipe(
              Effect.flatMap((shell) => {
                if (!onDispatched.committed) return Effect.succeed(shell);
                if (mode === "projection-error") {
                  return Effect.fail(
                    new OrchestratorProjectionError({
                      threadId,
                      cause: new Error("simulated post-commit shell read failure"),
                    }),
                  );
                }
                return Effect.succeed(
                  shell === null ? null : { ...shell, projectId: movedProjectId },
                );
              }),
            ),
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  return {
    projectId,
    modelSelection,
    layer: Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides)),
  };
};

it.effect.each(["projection-error", "project-mismatch"] as const)(
  "keeps committed launch attachments after post-commit %s in getThreadShell",
  (mode) => {
    const onDispatched = { committed: false };
    const fixture = makePostCommitLaunchLayer(mode, onDispatched);
    return Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const threadId = ThreadId.make(`thread-post-commit-${mode}`);
      const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
      NodeFS.writeFileSync(
        NodePath.join(config.attachmentsDir, `${pendingId}.png`),
        new Uint8Array([1, 2, 3]),
      );
      const error = yield* ThreadMessageIntake.launchThread({
        commandId: CommandId.make(`launch-post-commit-${mode}`),
        threadId,
        projectId: fixture.projectId,
        title: "Launch with upload",
        modelSelection: fixture.modelSelection,
        runtimeMode: "approval-required",
        interactionMode: "default",
        workspaceStrategy: { type: "root", branch: "main" },
        createdBy: "user",
        creationSource: "web",
        initialMessage: {
          messageId: MessageId.make(`msg-post-commit-${mode}`),
          text: "Hello",
          attachments: [
            {
              type: "image",
              id: pendingId,
              name: "screen.png",
              mimeType: "image/png",
              sizeBytes: 3,
            },
          ],
        },
      }).pipe(Effect.flip);

      expect(onDispatched.committed).toBe(true);
      const threadFiles = NodeFS.readdirSync(config.attachmentsDir).filter((entry) =>
        entry.startsWith(`${threadId}-`),
      );
      expect(threadFiles).toHaveLength(1);
      expect(NodeFS.readFileSync(NodePath.join(config.attachmentsDir, threadFiles[0]!))).toEqual(
        Buffer.from([1, 2, 3]),
      );
      expect(NodeFS.existsSync(NodePath.join(config.attachmentsDir, `${pendingId}.png`))).toBe(
        true,
      );
      expect(error._tag).toBe("ThreadLaunchError");
      if (error._tag === "ThreadLaunchError") {
        expect(error.operation).toBe("verify-thread");
      }
    }).pipe(Effect.provide(fixture.layer));
  },
);
