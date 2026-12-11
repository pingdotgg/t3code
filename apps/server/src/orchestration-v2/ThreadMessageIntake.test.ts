import * as DocumentText from "../provider/DocumentText.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type ChatAttachment,
  ChatAttachmentId,
  CommandId,
  ComposerContextId,
  GuestMessageId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import { Provider, Story, Thread } from "./story/Story.ts";
import * as ThreadEntry from "./story/ThreadEntryFixture.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const layerFailingDispatchHandler =
  (captured: OrchestrationV2ServerCommand[]) => (command: OrchestrationV2ServerCommand) => {
    captured.push(command);
    return Effect.fail(
      new OrchestratorDispatchError({
        commandId: command.commandId,
        commandType: command.type,
        cause: "Stop after intake",
      }),
    );
  };

const noPendingRuntimeRequests: ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"] =
  () =>
    Effect.succeed({ runtimeRequests: [] } as unknown as Effect.Success<
      ReturnType<ThreadManagementService.ThreadManagementServiceShape["getThreadRecords"]>
    >);

const layerFailingDispatch = (captured: OrchestrationV2ServerCommand[]) =>
  Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: layerFailingDispatchHandler(captured),
    getThreadRecords: noPendingRuntimeRequests,
  });

it.effect("claims question uploads and passes readable paths through the V2 request command", () =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const id = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${id}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-1"),
      threadId: ThreadId.make("thread-answer"),
      requestId: RuntimeRequestId.make("request-1"),
      answers: { q: ["Selected option"] },
      attachmentsByQuestionId: {
        q: [{ type: "image", id, name: "screen.png", mimeType: "image/png", sizeBytes: 3 }],
      },
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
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
    const pendingId = ChatAttachmentId.make(createPendingAttachmentId()!);
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${pendingId}.png`),
      new Uint8Array([1, 2, 3]),
    );
    const captured: OrchestrationV2ServerCommand[] = [];
    const result = yield* dispatchCommand({
      type: "runtime-request.respond",
      commandId: CommandId.make("answer-ambiguous"),
      threadId: ThreadId.make("thread-ambiguous"),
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
    }).pipe(Effect.provide(layerFailingDispatch(captured)), Effect.result);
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
    const captured: OrchestrationV2ServerCommand[] = [];
    const layerGuestShare = Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: layerFailingDispatchHandler(captured),
      // Only the share is read.
      getThreadSnapshotWindow: () =>
        Effect.succeed({
          projection: {
            thread: {
              guestShare: {
                messages: [{ id: guestMessageId, status: "pending", attachments: [guestFile] }],
              },
            },
          },
        } as unknown as Effect.Success<
          ReturnType<
            ThreadManagementService.ThreadManagementServiceShape["getThreadSnapshotWindow"]
          >
        >),
    });
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-guest-message"),
      threadId: ThreadId.make("thread-guest"),
      messageId: MessageId.make("message-guest"),
      guestMessageId,
      text: "",
      attachments: [{ ...guestFile, id: ChatAttachmentId.make("thread-guest-owner-file") }],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(Effect.provide(layerGuestShare), Effect.result);
    const command = captured[0];
    if (command?.type !== "message.dispatch") throw new Error("Expected a message dispatch.");
    expect(command.attachments).toHaveLength(1);
    // The guest's file, which is already the thread's.
    expect(command.attachments).toEqual([guestFile]);
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a queued /logout edit without provider management must keep an attachment", () =>
  Effect.gen(function* () {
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
    const captured: OrchestrationV2ServerCommand[] = [];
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
      ).pipe(
        Effect.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            hasReceipt: (commandId) => Effect.succeed(commandId === "edit-replayed-false"),
            getThreadRecords: () =>
              Effect.succeed({
                runs: ["attached", "bare"].map((id) => ({
                  id: RunId.make(id),
                  status: "queued",
                  userMessageId: MessageId.make(id),
                })),
              } as never),
            getMessagesById: (_threadId, [id]) =>
              Effect.succeed(
                new Map([[id, { attachments: id === "attached" ? [image] : [] }]]) as never,
              ),
          }),
        ),
        Effect.flip,
      );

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
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect("a launch whose result was lost keeps its durable attachment and replays it", () => {
  const projectId = ProjectId.make("project:intake-launch");
  const entry = ThreadEntry.make({ projects: [{ id: projectId, workspaceRoot: "/repo" }] });
  const thread = Thread.ref("intake-launch");
  return Story.make({ name: "intake-launch" })(
    entry.step("launch with an upload, then send and queue it again", (world) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const attachment: ChatAttachment = {
          type: "image",
          id: ChatAttachmentId.make(createPendingAttachmentId()!),
          name: "image.png",
          mimeType: "image/png",
          sizeBytes: 4,
        };
        const pendingPath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        })!;
        NodeFS.writeFileSync(pendingPath, new Uint8Array([1, 2, 3, 4]));
        const bytes = (attachments: ReadonlyArray<ChatAttachment>) =>
          attachments.map((stored) =>
            NodeFS.readFileSync(
              resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment: stored })!,
            ),
          );
        const claimedFiles = () =>
          NodeFS.readdirSync(config.attachmentsDir).filter((name) =>
            name.startsWith(`${thread.replaceAll(":", "-")}`),
          ).length;
        const input = {
          ...ThreadEntry.launchInput({ command: "intake-launch", thread, projectId }),
          initialMessage: {
            messageId: MessageId.make("intake-first"),
            text: "First [file](t3-context://v1/file/intake-file)",
            context: {
              version: 1 as const,
              records: [
                {
                  version: 1 as const,
                  contextId: ComposerContextId.make("intake-file"),
                  kind: "file" as const,
                  label: attachment.name,
                  attachmentId: attachment.id,
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                  sizeBytes: attachment.sizeBytes,
                },
              ],
            },
            attachments: [attachment],
          },
        };
        const lost = yield* ThreadMessageIntake.launchThread(input).pipe(
          Effect.provideService(ThreadLaunch.ThreadLaunchService, {
            ...world.launches,
            launch: (request) =>
              world.launches.launch(request).pipe(
                Effect.andThen(
                  new ThreadLaunch.ThreadLaunchError({
                    operation: "create-thread",
                    commandId: request.commandId,
                    projectId,
                    cause: "lost result after acceptance",
                  }),
                ),
              ),
          }),
          Effect.flip,
        );
        expect(lost._tag).toBe("ThreadLaunchError");

        // The accepted message holds its own durable copy, and its context points at it.
        const accepted = yield* world.threads.getThreadProjection(thread);
        const stored = accepted.messages.find((message) => message.id === "intake-first");
        expect(stored?.attachments[0]?.id).not.toBe(attachment.id);
        const record = stored?.context?.records[0];
        expect(record !== undefined && "attachmentId" in record ? record.attachmentId : null).toBe(
          stored?.attachments[0]?.id,
        );
        expect(bytes(stored?.attachments ?? [])).toEqual([Buffer.from([1, 2, 3, 4])]);
        expect(NodeFS.readFileSync(pendingPath)).toEqual(Buffer.from([1, 2, 3, 4]));
        expect(claimedFiles()).toBe(1);

        // A retry replays the accepted message without claiming another copy.
        const replayed = yield* ThreadMessageIntake.launchThread(input);
        expect(replayed.projection.messages[0]?.attachments).toEqual(stored?.attachments);
        expect(claimedFiles()).toBe(1);

        // Refused launches claim nothing.
        const duplicate = yield* ThreadMessageIntake.launchThread({
          ...input,
          commandId: CommandId.make("intake-duplicate"),
          initialMessage: { ...input.initialMessage, messageId: MessageId.make("intake-dup") },
        }).pipe(Effect.flip);
        expect(duplicate).toMatchObject({
          _tag: "ThreadLaunchError",
          operation: "create-thread",
          cause: { _tag: "OrchestratorThreadAlreadyExistsError" },
        });
        const missingProject = yield* ThreadMessageIntake.launchThread({
          ...input,
          commandId: CommandId.make("intake-no-project"),
          projectId: ProjectId.make("missing-project"),
        }).pipe(Effect.flip);
        expect(missingProject._tag).toBe("ThreadLaunchError");
        expect(claimedFiles()).toBe(1);

        // A replayed dispatch and a replayed send each keep one copy.
        const queued = dispatchCommand({
          type: "message.dispatch",
          commandId: CommandId.make("intake-dispatch"),
          threadId: thread,
          messageId: MessageId.make("intake-second"),
          text: "Second",
          attachments: [attachment],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* queued;
        yield* queued;
        const send = ThreadMessageIntake.sendToThread({
          commandId: CommandId.make("intake-send"),
          projectId,
          threadId: thread,
          messageId: MessageId.make("intake-third"),
          text: "Third",
          attachments: [attachment],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* send;
        yield* send;
        expect(claimedFiles()).toBe(3);
        const final = yield* world.threads.getThreadProjection(thread);
        expect(final.messages.map((message) => bytes(message.attachments))).toEqual([
          [Buffer.from([1, 2, 3, 4])],
          [Buffer.from([1, 2, 3, 4])],
          [Buffer.from([1, 2, 3, 4])],
        ]);
      }).pipe(
        Effect.provideService(ThreadManagementService.ThreadManagementService, world.threads),
        Effect.provideService(ThreadLaunch.ThreadLaunchService, world.launches),
        Effect.provide(layerIntakeTest),
        // An unexpected outcome fails the story as a defect, with the value in its report.
        Effect.orDie,
      ),
    ),
    Story.turnStarts(thread, /First/),
    Story.emit(Provider.turnCompleted(thread)),
    Story.turnStarts(thread, /Second/),
    Story.emit(Provider.turnCompleted(thread)),
    Story.turnStarts(thread, /Third/),
    Story.emit(Provider.turnCompleted(thread)),
  );
});
