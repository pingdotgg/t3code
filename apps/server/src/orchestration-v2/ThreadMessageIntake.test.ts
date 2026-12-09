import * as DocumentText from "../provider/DocumentText.ts";
import { AccountFallback } from "./CommandPolicy.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  GuestMessageId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2ServerCommand,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  createAttachmentId,
  createPendingAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";

const dispatchCommand = (command: OrchestrationV2Command, sender = { managesProviders: true }) =>
  ThreadMessageIntake.dispatchCommand(command, sender);

const layerIntakeTest = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-question-intake-",
}).pipe(
  Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  ),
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

it.effect.each([false, true])(
  "routes an exhausted account while preserving manual resume: %s",
  (manual) =>
    Effect.gen(function* () {
      const claude = (id: string, usedPercent: number): ServerProvider => ({
        instanceId: ProviderInstanceId.make(id),
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-09-13T00:00:00.000Z",
        models: [
          { slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt: "2026-09-13T00:00:00.000Z",
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "Session",
              usedPercent,
              resetsAt: "2099-01-01T00:00:00.000Z",
            },
          ],
        },
      });
      const captured: OrchestrationV2ServerCommand[] = [];
      const selection = {
        instanceId: ProviderInstanceId.make("claude_work"),
        model: "claude-opus-5-5",
      };
      yield* dispatchCommand({
        type: "message.dispatch",
        commandId: CommandId.make("send-limited"),
        threadId: ThreadId.make("thread-limited"),
        messageId: MessageId.make("message-limited"),
        ...(manual ? { manualContinuationOfRunId: RunId.make("limited-run") } : {}),
        text: "go",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              dispatch: (command) =>
                AccountFallback.pipe(
                  Effect.flatMap((fallback) => {
                    expect(fallback).toEqual(
                      manual
                        ? undefined
                        : {
                            commandId: command.commandId,
                            threadSelection: selection,
                            requestedSelection: undefined,
                          },
                    );
                    return layerFailingDispatchHandler(captured)(command);
                  }),
                ),
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    projectId: ProjectId.make("project-limited"),
                    modelSelection: selection,
                  },
                } as never),
            }),
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Effect.succeed([
                claude("claude_work", 100),
                claude("claude_personal", 30),
              ]),
            }),
            ServerSettings.layerTest({
              fallbackToAvailableAccounts: true,
              providerInstances: Object.fromEntries(
                ["claude_work", "claude_personal"].map((id) => [
                  ProviderInstanceId.make(id),
                  { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
                ]),
              ),
            }),
          ),
        ),
        Effect.result,
      );
      if (manual) {
        expect(captured[0]).not.toHaveProperty("modelSelection");
        return;
      }
      expect(captured[0]).toMatchObject({
        modelSelection: {
          instanceId: "claude_personal",
          model: "claude-opus-5-5",
        },
      });
    }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect.each([
  {
    name: "its own account follows the thread",
    model: "claude-david/claude-opus-5-5",
    kept: false,
  },
  {
    name: "another account of the profile stays a pick",
    model: "claude-1/claude-opus-5-5",
    kept: true,
  },
])("a queued message in a profile thread on $name", ({ model, kept }) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-13T00:00:00.000Z",
      models: ["claude-david/claude-opus-5-5", "claude-1/claude-opus-5-5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [],
      skills: [],
    };
    const own = { instanceId, model: "claude-david/claude-opus-5-5" };
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-queued"),
      threadId: ThreadId.make("thread-profile"),
      messageId: MessageId.make("message-queued"),
      modelSelection: { instanceId, model },
      text: "next",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: layerFailingDispatchHandler(captured),
            // No shell: the thread counts as active, so it keeps its account.
            getThreadShell: () => Effect.succeed(null as never),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: ThreadId.make("thread-profile"),
                  projectId: ProjectId.make("project-profile"),
                  modelSelection: own,
                  tags: ["placement:coding"],
                },
              } as never),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider]),
          }),
          ServerSettings.layerTest({
            placementProfiles: {
              coding: {
                label: "Coding",
                entries: [
                  { selection: own, enabled: true },
                  { selection: { instanceId, model: "claude-1/claude-opus-5-5" }, enabled: true },
                ],
              },
            },
          }),
        ),
      ),
      Effect.result,
    );
    const sent = captured.find((command) => command.type === "message.dispatch");
    if (kept) {
      expect(sent).toMatchObject({ modelSelection: { instanceId, model } });
    } else {
      // Without a copy of the account it runs wherever placement has moved the thread.
      expect(sent).not.toHaveProperty("modelSelection");
    }
  }).pipe(Effect.provide(layerIntakeTest)),
);

it.effect.each([
  { name: "compacts on the account it leaves", usedTokens: 150_000, compacts: true },
  { name: "sends as is with a small context", usedTokens: 20_000, compacts: false },
])("a send placement moves off an idle thread's account $name", ({ usedTokens, compacts }) =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-09-13T00:00:00.000Z",
      models: ["claude-alex/claude-opus-5-5", "claude-david/claude-opus-5-5"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      })),
      slashCommands: [{ name: "compact" }],
      skills: [],
    };
    const alex = { instanceId, model: "claude-alex/claude-opus-5-5" };
    const david = { instanceId, model: "claude-david/claude-opus-5-5" };
    const threadId = ThreadId.make("thread-switch");
    const providerThreadId = "provider-thread-switch";
    const latestRun = {
      id: RunId.make("run-latest"),
      ordinal: 2,
      status: "completed",
      providerThreadId,
      userMessageId: MessageId.make("message-latest"),
      startedAt: "2026-09-13T00:00:00.000Z",
      completedAt: "2026-09-13T00:05:00.000Z",
    };
    const captured: OrchestrationV2ServerCommand[] = [];
    yield* dispatchCommand({
      type: "message.dispatch",
      commandId: CommandId.make("send-after-idle"),
      threadId,
      messageId: MessageId.make("message-after-idle"),
      modelSelection: alex,
      text: "next",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            dispatch: (command) =>
              command.commandId.endsWith(":placement-switch-compact")
                ? Effect.sync(() => {
                    captured.push(command);
                    return {} as never;
                  })
                : layerFailingDispatchHandler(captured)(command),
            hasReceipt: () => Effect.succeed(false),
            getThreadShell: () =>
              Effect.succeed({ latestRunCompletedAt: latestRun.completedAt } as never),
            getThreadRecords: () =>
              Effect.succeed({
                thread: {
                  id: threadId,
                  projectId: ProjectId.make("project-switch"),
                  modelSelection: alex,
                  activeProviderThreadId: providerThreadId,
                  tags: ["placement:coding"],
                },
                runs: [latestRun],
                providerTurns: [{ providerThreadId, tokenUsage: { usedTokens } }],
              } as never),
            getMessagesById: () =>
              Effect.succeed(
                new Map([
                  [
                    latestRun.userMessageId,
                    { id: latestRun.userMessageId, role: "user", text: "work", attachments: [] },
                  ],
                ]) as never,
              ),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([provider]),
          }),
          ServerSettings.layerTest({
            placementProfiles: {
              coding: {
                label: "Coding",
                entries: [
                  // Alex takes no new work, so the send moves to David.
                  { selection: alex, enabled: false },
                  { selection: david, enabled: true },
                ],
              },
            },
          }),
        ),
      ),
      Effect.result,
    );
    const sends = captured.filter((command) => command.type === "message.dispatch");
    const message = sends.find((command) => command.messageId === "message-after-idle");
    expect(message).toMatchObject({ modelSelection: david });
    if (compacts) {
      expect(sends[0]).toMatchObject({
        text: "/compact",
        modelSelection: alex,
        dispatchMode: { type: "start_immediately" },
      });
      expect(message).toMatchObject({ dispatchMode: { type: "queue_after_active" } });
    } else {
      expect(sends).toHaveLength(1);
      expect(message).toMatchObject({ dispatchMode: { type: "start_immediately" } });
    }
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
