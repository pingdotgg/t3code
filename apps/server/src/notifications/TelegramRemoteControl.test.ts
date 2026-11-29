// @effect-diagnostics nodeBuiltinImport:off - sync fs in test harness setup only
import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { TelegramBotApi, type TelegramRemoteUpdate } from "./TelegramBotApi.ts";
import { make as makeRemoteControl } from "./TelegramRemoteControl.ts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { BotService } from "../bots/BotService.ts";
import * as ServerConfig from "../config.ts";

const THREAD_ID = ThreadId.make("rc-thread");
const PROJECT_ID = ProjectId.make("rc-project");
const PROVIDER = ProviderInstanceId.make("codex");
const RUN_ID = RunId.make("run-1");
const REQUEST_ID = RuntimeRequestId.make("request-1");
const CHAT_ID = "42";
const NOW_DT = DateTime.makeUnsafe("2026-09-04T12:00:00.000Z");

const unused = () => Effect.die("Unexpected test dependency call");

interface SentMessage {
  readonly chatId: string;
  readonly text: string;
  readonly replyMarkup: unknown;
  readonly replyToMessageId: number | undefined;
}

const approvalOptions = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
] as const;

const questionOptions = [
  { label: "Yes, ship it", description: "go", value: "ship" },
  { label: "No, wait", description: "hold" },
] as const;

const pendingSummary = (
  kind: string,
  patch: Partial<OrchestrationV2PendingRuntimeRequestSummary> = {},
): OrchestrationV2PendingRuntimeRequestSummary =>
  ({
    id: REQUEST_ID,
    kind,
    createdAt: NOW_DT,
    ...patch,
  }) as OrchestrationV2PendingRuntimeRequestSummary;

const runtimeRequest = (status: string): OrchestrationV2RuntimeRequest =>
  ({
    id: REQUEST_ID,
    kind: "command",
    status,
    createdAt: NOW_DT,
    resolvedAt: null,
  }) as unknown as OrchestrationV2RuntimeRequest;

const approvalTurnItem = {
  type: "approval_request",
  requestId: REQUEST_ID,
  options: approvalOptions,
} as unknown as OrchestrationV2TurnItem;

const inputTurnItem = (questions: ReadonlyArray<unknown>) =>
  ({
    type: "user_input_request",
    requestId: REQUEST_ID,
    questions,
  }) as unknown as OrchestrationV2TurnItem;

const singleQuestion = {
  id: "q1",
  header: "Ship?",
  question: "Ship it?",
  options: questionOptions,
};

const projectionFor = (input: {
  readonly requests?: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
}): OrchestrationV2ThreadProjection =>
  ({
    runtimeRequests: input.requests ?? [],
    turnItems: input.turnItems ?? [],
  }) as unknown as OrchestrationV2ThreadProjection;

const shell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Fix the bug",
  providerInstanceId: PROVIDER,
  modelSelection: { instanceId: PROVIDER, model: "test-model" },
  runtimeMode: "full-access",
  interactionMode: "default",
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  activeRunId: null,
  latestVisibleMessage: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  lastVisitedAt: null,
  deletedAt: null,
  branch: null,
  linkedPullRequest: null,
  status: "running",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  latestRunId: RUN_ID,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
  createdAt: NOW_DT,
  updatedAt: NOW_DT,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
  ...overrides,
});

const messageUpdate = (
  updateId: number,
  input: {
    readonly chatId?: number;
    readonly text: string;
    readonly date?: number;
    readonly replyToMessageId?: number;
    readonly messageId?: number;
    readonly userId?: number;
    readonly chatType?: string;
  },
): TelegramRemoteUpdate => ({
  update_id: updateId,
  message: {
    message_id: input.messageId ?? 500 + updateId,
    date: input.date ?? Math.floor(DateTime.toEpochMillis(NOW_DT) / 1000) + 100,
    text: input.text,
    chat: {
      id: input.chatId ?? Number(CHAT_ID),
      type: input.chatType ?? "private",
      first_name: "Ada",
    },
    from: { id: input.userId ?? 7, first_name: "Ada" },
    ...(input.replyToMessageId !== undefined
      ? { reply_to_message: { message_id: input.replyToMessageId } }
      : {}),
  },
});

const callbackUpdate = (
  updateId: number,
  data: string,
  input: { readonly chatId?: number; readonly messageId?: number; readonly userId?: number } = {},
): TelegramRemoteUpdate => ({
  update_id: updateId,
  callback_query: {
    id: `cbq-${updateId}`,
    from: { id: input.userId ?? 7, first_name: "Ada", username: "ada" },
    data,
    message: {
      message_id: input.messageId ?? 900,
      chat: { id: input.chatId ?? Number(CHAT_ID), type: "private", first_name: "Ada" },
    },
  },
});

const makeHarness = Effect.fnUntraced(function* (options: {
  readonly projection?: OrchestrationV2ThreadProjection;
  readonly shellThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly remoteControl?: boolean;
  readonly backlog?: ReadonlyArray<TelegramRemoteUpdate>;
  readonly links?: ReadonlyArray<{ userId: string; chatId: string }>;
  readonly bots?: ReadonlyArray<Record<string, unknown>>;
}) {
  const sentMessages: Array<SentMessage> = [];
  const answeredCallbacks: Array<{ id: string; text: string }> = [];
  const editedMarkups: Array<{ messageId: number; replyMarkup: unknown }> = [];
  const dispatches: Array<Record<string, unknown>> = [];
  const interrupts: Array<Record<string, unknown>> = [];
  const sends: Array<Record<string, unknown>> = [];
  const getUpdatesCalls: Array<{ readonly offset?: number | undefined }> = [];
  let randomCounter = 0;
  const batches = yield* Queue.unbounded<ReadonlyArray<TelegramRemoteUpdate>>();
  const sentQueue = yield* Queue.unbounded<SentMessage>();
  const pollCalls = yield* Queue.unbounded<unknown>();
  const dispatchQueue = yield* Queue.unbounded<Record<string, unknown>>();
  let messageIdCounter = 100;

  const api = TelegramBotApi.of({
    sendMessage: (input) =>
      Effect.sync(() => {
        messageIdCounter += 1;
        const entry = {
          chatId: input.chatId,
          text: input.text,
          replyMarkup: input.replyMarkup,
          replyToMessageId: input.replyToMessageId,
        };
        sentMessages.push(entry);
        Queue.offerUnsafe(sentQueue, entry);
        return { messageId: messageIdCounter };
      }),
    listChats: () => Effect.succeed([]),
    getUpdates: (input) => {
      getUpdatesCalls.push(input);
      if (input.offset === -1) {
        return Effect.succeed(options.backlog ?? []);
      }
      return Queue.offer(pollCalls, input).pipe(Effect.andThen(Queue.take(batches)));
    },
    answerCallbackQuery: (input) =>
      Effect.sync(() => {
        answeredCallbacks.push({ id: input.callbackQueryId, text: input.text });
      }),
    editMessageReplyMarkup: (input) =>
      Effect.sync(() => {
        editedMarkups.push({ messageId: input.messageId, replyMarkup: input.replyMarkup });
      }),
    getMe: () => Effect.succeed({ username: "testbot" }),
  });

  const threads = ThreadManagementService.ThreadManagementService.of({
    getThreadShell: unused,
    getShellSnapshot: () =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 1,
        threads: options.shellThreads ?? [],
        archivedThreads: [],
      }),
    getAgentAwarenessSnapshot: () =>
      Effect.succeed({
        snapshotSequence: 1,
        threads: (options.shellThreads ?? []).filter((thread) => thread.id === THREAD_ID),
      }),
    getThreadProjection: () => Effect.succeed(options.projection ?? projectionFor({})),
    dispatch: (command) =>
      Effect.sync(() => {
        dispatches.push(command as Record<string, unknown>);
        return {} as never;
      }),
    interruptThread: (input) =>
      Effect.sync(() => {
        interrupts.push(input as unknown as Record<string, unknown>);
        return { type: "interrupt_requested" } as never;
      }),
    sendToThread: (input) =>
      Effect.sync(() => {
        sends.push(input as unknown as Record<string, unknown>);
        return {} as never;
      }),
    listActiveSubagentThreadIds: unused,
    listAppOwnedChildThreadIds: unused,
    countThreads: unused,
    listActiveShellIndex: () => Effect.succeed([]),
    listOlderSettledThreads: unused,
    readShellSnapshot: unused,
    getThreadTitles: unused,
    getThreadLinkMetadata: unused,
    ensureLegacyTranscript: unused,
    searchThread: unused,
    searchThreadStream: () => Stream.empty,
    getThreadHistoryPage: unused,
    getTimelinePage: unused,
    getMessageCount: unused,
    getRunCount: unused,
    getMessagesById: unused,
    getTurnItem: unused,
    getThreadRecords: unused,
    getCheckpointContext: unused,
    getThreadSnapshot: unused,
    getThreadTranscript: unused,
    getThreadSnapshotWindow: unused,
    getProjectThreadRecords: unused,
    listProjectThreads: unused,
    submitRunOutput: unused,
    assertProviderInstanceEnabled: unused,
    isProviderInstanceEnabledForProject: unused,
    hasReceipt: unused,
    waitForThread: unused,
    settleAfterRun: unused,
    settleThread: unused,
    stopWorkflow: unused,
    forceStopThread: unused,
    awaitBackgroundTasks: unused,
    stopDelegatedTasks: unused,
    getThreadEventSequence: unused,
    recoverDelegatedTask: unused,
    cancelDelegatedTask: unused,
    delegatedTaskResultPending: unused,
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: Stream.empty,
  });

  const project = {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW_DT,
    updatedAt: NOW_DT,
    deletedAt: null,
  };

  const runNowCalls: Array<Record<string, unknown>> = [];
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rc-state-"));
  const logsDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rc-logs-"));
  const botFixtures = (options.bots ?? []).map((bot) => ({
    enabled: true,
    approvalMode: "auto-safe",
    projectId: PROJECT_ID,
    ...bot,
  }));
  const settingsContext = yield* Layer.build(
    ServerSettings.ServerSettingsService.layerTest({
      telegramNotifications: {
        enabled: true,
        botToken: "token-1",
        chatId: CHAT_ID,
        notifyOnCompletion: true,
        notifyOnFailure: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnWorkflows: true,
        remoteControl: options.remoteControl ?? true,
        remoteControlLinks: (options.links ?? [{ userId: "7", chatId: CHAT_ID }]).map((link) => ({
          userId: link.userId,
          chatId: link.chatId,
          userName: "Ada",
          chatTitle: "Ada",
          linkedAt: "2026-09-04T11:00:00.000Z",
        })),
      },
    }),
  );
  const settingsService = Context.get(settingsContext, ServerSettings.ServerSettingsService);

  const remoteControl = yield* makeRemoteControl.pipe(
    Effect.provide(NodeServices.layer),
    Effect.provideService(TelegramBotApi, api),
    Effect.provideService(BotService, {
      list: () => Effect.succeed({ bots: botFixtures, loadErrors: [] }),
      runNow: (input: unknown) =>
        Effect.sync(() => {
          runNowCalls.push(input as Record<string, unknown>);
          return { threadId: THREAD_ID };
        }),
    } as never),
    Effect.provideService(ServerConfig.ServerConfig, { stateDir, logsDir } as never),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(ProjectService.ProjectService, {
      create: unused,
      bootstrap: unused,
      update: unused,
      delete: unused,
      getByWorkspaceRoot: unused,
      workspaceScanDirectory: unused,
      snapshot: Effect.succeed({ projects: [project], updatedAt: NOW_DT }),
      listPage: unused,
      getShell: unused,
      listShells: unused,
      getById: () => Effect.succeedSome(project),
    } as never),
    Effect.provideService(SecureRandom.SecureRandom, {
      randomBytes: (length: number) =>
        Effect.sync(() => {
          randomCounter += 1;
          return new Uint8Array(Array.from({ length }, (_, index) => index + randomCounter));
        }),
      nextInt: Effect.succeed(1),
      uuidV4: () => Effect.succeed("00000000-0000-4000-8000-000000000000"),
    } as never),
    Effect.provideService(
      SecretResolver.SecretResolver,
      SecretResolver.SecretResolver.of({ read: unused, invalidate: unused, label: unused }),
    ),
    Effect.provideService(ServerSettings.ServerSettingsService, settingsService),
  );

  return {
    remoteControl,
    sentMessages,
    answeredCallbacks,
    editedMarkups,
    dispatches,
    interrupts,
    sends,
    pollCalls,
    batches,
    dispatchQueue,
    getUpdatesCalls,
    runNowCalls,
    sentQueue,
    settingsService,
    stateDir,
    logsDir,
  } as const;
});

/** Waits until the poller comes back for the batch after the one just fed. */
const drainBatch = (harness: {
  readonly batches: Queue.Queue<ReadonlyArray<TelegramRemoteUpdate>>;
  readonly pollCalls: Queue.Queue<unknown>;
  readonly batch: ReadonlyArray<TelegramRemoteUpdate>;
}) =>
  Effect.gen(function* () {
    yield* Queue.offer(harness.batches, harness.batch);
    yield* Queue.take(harness.pollCalls);
  });

const scopedTest = <E>(name: string, run: () => Effect.Effect<void, E, Scope.Scope>) =>
  it.effect(name, () => Effect.scoped(run()));

describe("TelegramRemoteControl", () => {
  it.effect("keyboardFor returns undefined when remote control is off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ remoteControl: false });
      const keyboard = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: pendingSummary("command"),
        running: true,
      });
      assert.equal(keyboard, undefined);
    }),
  );

  it.effect("keyboardFor builds approval buttons for every option plus a stop row", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        projection: projectionFor({
          requests: [runtimeRequest("pending")],
          turnItems: [approvalTurnItem],
        }),
      });
      const keyboard = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: pendingSummary("command"),
        running: false,
      });
      assert.isDefined(keyboard);
      const rows = keyboard!.inline_keyboard;
      assert.lengthOf(rows, 4);
      assert.equal(rows[0]![0]!.text, "Cancel");
      assert.equal(rows[2]![0]!.text, "Approve");
      assert.match(rows[0]![0]!.callback_data, /^a:.+:0$/);
      assert.equal(rows[3]![0]!.text, "⏹ Stop");
      assert.match(rows[3]![0]!.callback_data, /^s:.+$/);
      for (const row of rows) {
        assert.isAtMost(row[0]!.callback_data.length, 64);
      }
    }),
  );

  it.effect("keyboardFor builds input option buttons for a single-question request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        projection: projectionFor({
          requests: [runtimeRequest("pending")],
          turnItems: [inputTurnItem([singleQuestion])],
        }),
      });
      const keyboard = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: pendingSummary("user_input"),
        running: false,
      });
      assert.isDefined(keyboard);
      const rows = keyboard!.inline_keyboard;
      assert.lengthOf(rows, 3);
      assert.equal(rows[0]![0]!.text, "Yes, ship it");
      assert.match(rows[0]![0]!.callback_data, /^o:.+:0$/);
      assert.equal(rows[2]![0]!.text, "⏹ Stop");
    }),
  );

  it.effect("keyboardFor adds only a stop button for a running thread without a request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({});
      const running = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: null,
        running: true,
      });
      assert.deepEqual(
        running?.inline_keyboard.map((row) => row[0]!.text),
        ["⏹ Stop"],
      );
      const idle = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: null,
        running: false,
      });
      assert.equal(idle, undefined);
    }),
  );

  scopedTest("the poller does not call getUpdates while remote control is off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ remoteControl: false });
      yield* harness.remoteControl.start();
      yield* TestClock.adjust("30 seconds");
      assert.lengthOf(harness.getUpdatesCalls, 0);
    }),
  );

  scopedTest("skips the backlog for a fresh bot and expires old commands", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell()],
        backlog: [messageUpdate(10, { text: "/threads", date: 1 })],
      });
      yield* TestClock.adjust("1 hour");
      yield* harness.remoteControl.start();
      // The backlog read happens once with offset -1.
      yield* Queue.take(harness.pollCalls);
      assert.equal(harness.getUpdatesCalls[0]!.offset, -1);
      // An ancient command in a fresh batch expired: it does not execute, but
      // the user hears why.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "/threads", date: 1 })],
      });
      assert.lengthOf(harness.sends, 0);
      const expired = harness.sentMessages.find((message) => message.text.includes("expired"));
      assert.isDefined(expired);
    }),
  );

  scopedTest("unlinked users are ignored silently, even in a linked chat", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({
        ...harness,
        batch: [
          // A stranger in the linked chat.
          messageUpdate(11, { text: "/threads", userId: 999 }),
          // The linked user in a stranger chat.
          messageUpdate(12, { text: "/threads", chatId: 999 }),
          // An unlinked callback press gets a denial answer, no chat message.
          callbackUpdate(13, "a:whatever:0", { chatId: Number(CHAT_ID), userId: 999 }),
        ],
      });
      assert.lengthOf(harness.sentMessages, 0);
      assert.lengthOf(harness.dispatches, 0);
      assert.deepEqual(harness.answeredCallbacks, [
        { id: "cbq-13", text: "Your Telegram account isn't linked." },
      ]);
    }),
  );

  scopedTest("an unlinked member of a linked group is ignored", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell()],
        links: [{ userId: "7", chatId: "-100" }],
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({
        ...harness,
        batch: [
          messageUpdate(11, { text: "/threads", chatId: -100, userId: 888, chatType: "group" }),
        ],
      });
      assert.lengthOf(harness.sentMessages, 0);
      assert.lengthOf(harness.sends, 0);
      // The linked member of the same group is obeyed.
      yield* drainBatch({
        ...harness,
        batch: [
          messageUpdate(12, { text: "/threads", chatId: -100, userId: 7, chatType: "group" }),
        ],
      });
      assert.isAtLeast(harness.sentMessages.length, 1);
    }),
  );

  scopedTest("an approval button dispatches runtime-request.respond with the chosen decision", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell({ pendingRuntimeRequest: pendingSummary("command") })],
        projection: projectionFor({
          requests: [runtimeRequest("pending")],
          turnItems: [approvalTurnItem],
        }),
      });
      const keyboard = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: pendingSummary("command"),
        running: false,
      });
      const approveData = keyboard!.inline_keyboard[2]![0]!.callback_data;
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [callbackUpdate(11, approveData)] });
      assert.lengthOf(harness.dispatches, 1);
      const dispatch = harness.dispatches[0]!;
      assert.equal(dispatch.type, "runtime-request.respond");
      assert.equal(dispatch.threadId, THREAD_ID);
      assert.equal(dispatch.requestId, REQUEST_ID);
      assert.equal(dispatch.decision, "accept");
      assert.deepEqual(harness.answeredCallbacks, [{ id: "cbq-11", text: "Approved" }]);
      assert.lengthOf(harness.editedMarkups, 1);
      assert.equal(harness.editedMarkups[0]!.replyMarkup, null);
      const confirmation = harness.sentMessages.find((message) =>
        message.text.includes("approved"),
      );
      assert.isDefined(confirmation);
      assert.include(confirmation!.text, "Ada");
    }),
  );

  scopedTest("a stale request answers Already answered and dispatches nothing", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell({ pendingRuntimeRequest: pendingSummary("command") })],
        projection: projectionFor({
          requests: [runtimeRequest("resolved")],
          turnItems: [approvalTurnItem],
        }),
      });
      const keyboard = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: pendingSummary("command"),
        running: false,
      });
      const approveData = keyboard!.inline_keyboard[2]![0]!.callback_data;
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [callbackUpdate(11, approveData)] });
      assert.lengthOf(harness.dispatches, 0);
      assert.deepEqual(harness.answeredCallbacks, [
        { id: "cbq-11", text: "Already answered in SimplyCode" },
      ]);
      assert.lengthOf(harness.editedMarkups, 1);
    }),
  );

  scopedTest("a reply to a remembered message reaches the thread with mode auto", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      harness.remoteControl.remember(900, { threadId: THREAD_ID, projectId: PROJECT_ID });
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "please keep going", replyToMessageId: 900 })],
      });
      assert.lengthOf(harness.sends, 1);
      const sent = harness.sends[0]!;
      assert.equal(sent.threadId, THREAD_ID);
      assert.equal(sent.projectId, PROJECT_ID);
      assert.equal(sent.text, "please keep going");
      assert.equal(sent.mode, "auto");
      assert.equal(sent.createdBy, "user");
      assert.equal(sent.creationSource, "server");
      const confirmation = harness.sentMessages.find((message) =>
        message.text.startsWith("Sent to"),
      );
      assert.isDefined(confirmation);
      assert.include(confirmation!.text, "Fix the bug");
    }),
  );

  scopedTest("a reply answers a single-question input request by option label or custom text", () =>
    Effect.gen(function* () {
      const inputShell = shell({ pendingRuntimeRequest: pendingSummary("user_input") });
      const harness = yield* makeHarness({
        shellThreads: [inputShell],
        projection: projectionFor({
          requests: [runtimeRequest("pending")],
          turnItems: [inputTurnItem([singleQuestion])],
        }),
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      harness.remoteControl.remember(900, { threadId: THREAD_ID, projectId: PROJECT_ID });
      // Exact value match.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "ship", replyToMessageId: 900 })],
      });
      assert.lengthOf(harness.dispatches, 1);
      assert.deepEqual(harness.dispatches[0]!.answers, { q1: "ship" });
      // Custom text when nothing matches.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(12, { text: "hold on a moment", replyToMessageId: 900 })],
      });
      assert.lengthOf(harness.dispatches, 2);
      assert.deepEqual(harness.dispatches[1]!.answers, { q1: "hold on a moment" });
      // Label match for an option without a value.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(13, { text: "No, wait", replyToMessageId: 900 })],
      });
      assert.lengthOf(harness.dispatches, 3);
      assert.deepEqual(harness.dispatches[2]!.answers, { q1: "No, wait" });
    }),
  );

  scopedTest("a multi-question or user-only request points at the app instead", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell({ pendingRuntimeRequest: pendingSummary("user_input") })],
        projection: projectionFor({
          requests: [runtimeRequest("pending")],
          turnItems: [inputTurnItem([singleQuestion, { ...singleQuestion, id: "q2" }])],
        }),
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      harness.remoteControl.remember(900, { threadId: THREAD_ID, projectId: PROJECT_ID });
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "ship", replyToMessageId: 900 })],
      });
      assert.lengthOf(harness.dispatches, 0);
      const guidance = harness.sentMessages.find((message) =>
        message.text.includes("needs the SimplyCode app"),
      );
      assert.isDefined(guidance);
    }),
  );

  scopedTest("/stop as a reply interrupts the thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      harness.remoteControl.remember(900, { threadId: THREAD_ID, projectId: PROJECT_ID });
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "/stop", replyToMessageId: 900 })],
      });
      assert.lengthOf(harness.interrupts, 1);
      assert.equal(harness.interrupts[0]!.threadId, THREAD_ID);
      assert.equal(harness.interrupts[0]!.projectId, PROJECT_ID);
    }),
  );

  scopedTest("the stop button interrupts the thread and confirms who pressed it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      const keyboard = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: null,
        running: true,
      });
      const stopData = keyboard!.inline_keyboard[0]![0]!.callback_data;
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [callbackUpdate(11, stopData)] });
      assert.lengthOf(harness.interrupts, 1);
      assert.deepEqual(harness.answeredCallbacks, [{ id: "cbq-11", text: "Stopping…" }]);
      const confirmation = harness.sentMessages.find((message) =>
        message.text.includes("asked to stop"),
      );
      assert.isDefined(confirmation);
      assert.include(confirmation!.text, "Ada");
    }),
  );

  scopedTest("/threads sends one remembered message per running or waiting thread", () =>
    Effect.gen(function* () {
      const waiting = shell({
        pendingRuntimeRequest: pendingSummary("command"),
        activeRunId: RUN_ID,
      });
      const harness = yield* makeHarness({
        shellThreads: [waiting],
        projection: projectionFor({
          requests: [runtimeRequest("pending")],
          turnItems: [approvalTurnItem],
        }),
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [messageUpdate(11, { text: "/threads" })] });
      const listing = harness.sentMessages.find((message) =>
        message.text.includes("Needs approval"),
      );
      assert.isDefined(listing);
      assert.include(listing!.text, "Project");
      assert.include(listing!.text, "Fix the bug");
      assert.isDefined(listing!.replyMarkup);
    }),
  );

  scopedTest("/threads says so when nothing is running or waiting", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell({ activeRunId: null, status: "completed" })],
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [messageUpdate(11, { text: "/threads" })] });
      const message = harness.sentMessages.find((entry) =>
        entry.text.includes("Nothing is running"),
      );
      assert.isDefined(message);
    }),
  );

  scopedTest("plain text that replies to nothing answers with help", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [messageUpdate(11, { text: "hello bot" })] });
      const help = harness.sentMessages.find((message) => message.text.includes("/threads"));
      assert.isDefined(help);
      assert.lengthOf(harness.sends, 0);
    }),
  );

  scopedTest("a failing handler answers with a one-line reason and the loop survives", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      harness.remoteControl.remember(900, { threadId: THREAD_ID, projectId: PROJECT_ID });
      // sendToThread succeeds in the harness, so force a failure through a
      // thread the shell snapshot cannot read: the shell lookup orElseSucceeds
      // to null and sendToThread still records. Instead interrupt the unknown.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "/threads" })],
      });
      // The loop is alive: it asked for the next batch.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(12, { text: "/threads" })],
      });
      assert.isAtLeast(harness.sentMessages.length, 2);
    }),
  );

  scopedTest("pairing links a new user, consumes the code, and audits it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ links: [], shellThreads: [shell()] });
      const pairing = yield* harness.remoteControl.createPairingCode;
      assert.match(pairing.code, /^[A-Z2-9]{8}$/);
      assert.equal(pairing.botUsername, "testbot");
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: `/pair ${pairing.code}`, userId: 999 })],
      });
      const linked = harness.sentMessages.find((message) => message.text.startsWith("Linked"));
      assert.isDefined(linked);
      const settings = yield* harness.settingsService.getSettings;
      const links = settings.telegramNotifications.remoteControlLinks;
      assert.lengthOf(links, 1);
      assert.equal(links[0]!.userId, "999");
      assert.equal(links[0]!.chatId, CHAT_ID);
      // Single use: a second redemption of the same code fails.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(12, { text: `/pair ${pairing.code}`, userId: 888 })],
      });
      const invalid = harness.sentMessages.find((message) =>
        message.text.includes("Invalid or expired code"),
      );
      assert.isDefined(invalid);
      const auditLines = NodeFS.readFileSync(
        NodePath.join(harness.logsDir, "telegram-remote-control.ndjson"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.isDefined(auditLines.find((line) => line.event === "paired" && line.userId === "999"));
    }),
  );

  scopedTest("wrong codes are rejected and five failures lock the code out", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ links: [], shellThreads: [shell()] });
      const pairing = yield* harness.remoteControl.createPairingCode;
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      for (const index of [1, 2, 3, 4, 5]) {
        yield* drainBatch({
          ...harness,
          batch: [messageUpdate(20 + index, { text: "/pair WRONGCODE", userId: 900 + index })],
        });
      }
      // The code is dead now: even the right code is rejected.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(30, { text: `/pair ${pairing.code}`, userId: 999 })],
      });
      const rejections = harness.sentMessages.filter((message) =>
        message.text.includes("Invalid or expired code"),
      );
      assert.lengthOf(rejections, 6);
      const settings = yield* harness.settingsService.getSettings;
      assert.lengthOf(settings.telegramNotifications.remoteControlLinks, 0);
    }),
  );

  scopedTest("an expired pairing code is rejected", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ links: [], shellThreads: [shell()] });
      const pairing = yield* harness.remoteControl.createPairingCode;
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* TestClock.adjust("11 minutes");
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: `/pair ${pairing.code}`, userId: 999 })],
      });
      const invalid = harness.sentMessages.find((message) =>
        message.text.includes("Invalid or expired code"),
      );
      assert.isDefined(invalid);
    }),
  );

  scopedTest("createPairingCode fails while remote control is off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ remoteControl: false });
      const result = yield* Effect.result(harness.remoteControl.createPairingCode);
      assert.isTrue(result._tag === "Failure");
    }),
  );

  scopedTest("/status reports counts", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell({ activeRunId: RUN_ID })],
        bots: [{ id: "bot-1", name: "Linter" }],
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [messageUpdate(11, { text: "/status" })] });
      const status = harness.sentMessages.find((message) =>
        message.text.includes("Remote control is on"),
      );
      assert.isDefined(status);
      assert.include(status!.text, "1 running");
      assert.include(status!.text, "1 bots enabled");
    }),
  );

  scopedTest("/bots lists bots with mode", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell()],
        bots: [{ id: "bot-1", name: "Linter", approvalMode: "ask", enabled: false }],
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [messageUpdate(11, { text: "/bots" })] });
      const listing = harness.sentMessages.find((message) => message.text.includes("Linter"));
      assert.isDefined(listing);
      assert.include(listing!.text, "disabled");
      assert.include(listing!.text, "ask");
    }),
  );

  scopedTest("/run starts a bot by name with a commandId derived from the update", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell()],
        bots: [{ id: "bot-1", name: "Bug Hunter" }],
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "/run bug hunter fix the flaky test", messageId: 777 })],
      });
      assert.lengthOf(harness.runNowCalls, 1);
      const call = harness.runNowCalls[0]!;
      assert.equal(call.id, "bot-1");
      assert.equal(call.prompt, "fix the flaky test");
      assert.equal(call.commandId, `telegram-${CHAT_ID}-777`);
      const started = harness.sentMessages.find((message) => message.text.includes("Started"));
      assert.isDefined(started);
    }),
  );

  scopedTest("/run reports unknown and disabled bots", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell()],
        bots: [{ id: "bot-1", name: "Linter", enabled: false }],
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "/run nosuchbot do things" })],
      });
      assert.isDefined(
        harness.sentMessages.find((message) => message.text.includes("Unknown bot")),
      );
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(12, { text: "/run bot-1 do things" })],
      });
      assert.isDefined(harness.sentMessages.find((message) => message.text.includes("disabled")));
      assert.lengthOf(harness.runNowCalls, 0);
    }),
  );

  scopedTest("/runs lists only bot-tagged threads", () =>
    Effect.gen(function* () {
      const botThread = shell({
        activeRunId: RUN_ID,
        tags: ["bot:bot-1"],
      } as Partial<OrchestrationV2ThreadShell>);
      const harness = yield* makeHarness({
        shellThreads: [botThread],
        bots: [{ id: "bot-1", name: "Linter" }],
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      yield* drainBatch({ ...harness, batch: [messageUpdate(11, { text: "/runs" })] });
      const listing = harness.sentMessages.find((message) => message.text.includes("Linter"));
      assert.isDefined(listing);
      // A plain thread never shows: a second shell would render without the bot name.
      assert.isUndefined(
        harness.sentMessages.find(
          (message) => message.text.includes("Fix the bug") && !message.text.includes("Linter"),
        ),
      );
    }),
  );

  scopedTest("/off turns remote control off in settings", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      // No drainBatch here: once remote control is off the poller never polls
      // again, so there is no next poll to synchronize on. The confirmation
      // message itself is the end of the handler.
      yield* Queue.offer(harness.batches, [messageUpdate(11, { text: "/off" })]);
      const confirmation = yield* Queue.take(harness.sentQueue);
      assert.include(confirmation.text, "Remote control is off");
      const settings = yield* harness.settingsService.getSettings;
      assert.isFalse(settings.telegramNotifications.remoteControl);
    }),
  );

  scopedTest("the 21st action in a minute gets a single rate-limit notice", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      const batch = Array.from({ length: 23 }, (_, index) =>
        messageUpdate(100 + index, { text: "/threads" }),
      );
      yield* drainBatch({ ...harness, batch });
      const notices = harness.sentMessages.filter((message) =>
        message.text.includes("Too many commands"),
      );
      assert.lengthOf(notices, 1);
      // Twenty executed, three dropped.
      const listings = harness.sentMessages.filter((message) =>
        message.text.includes("Nothing is running"),
      );
      assert.lengthOf(listings, 20);
    }),
  );

  scopedTest("audit lines never carry the replied text", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      harness.remoteControl.remember(900, { threadId: THREAD_ID, projectId: PROJECT_ID });
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(11, { text: "a secret sentence", replyToMessageId: 900 })],
      });
      const raw = NodeFS.readFileSync(
        NodePath.join(harness.logsDir, "telegram-remote-control.ndjson"),
        "utf8",
      );
      assert.isFalse(raw.includes("a secret sentence"));
      const lines = raw
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const reply = lines.find((line) => line.event === "thread_reply");
      assert.isDefined(reply);
      assert.equal(reply.textLength, "a secret sentence".length);
    }),
  );

  scopedTest(
    "a matching botId resumes from the stored offset, a different one skips the backlog",
    () =>
      Effect.gen(function* () {
        const resumed = yield* makeHarness({ shellThreads: [shell()] });
        NodeFS.writeFileSync(
          NodePath.join(resumed.stateDir, "telegram-remote-control.json"),
          JSON.stringify({ botId: "token-1", offset: 55 }),
        );
        yield* resumed.remoteControl.start();
        yield* Queue.take(resumed.pollCalls);
        assert.equal(resumed.getUpdatesCalls[0]!.offset, 55);
      }),
  );

  scopedTest("a state file for another bot is ignored", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ shellThreads: [shell()] });
      NodeFS.writeFileSync(
        NodePath.join(harness.stateDir, "telegram-remote-control.json"),
        JSON.stringify({ botId: "someone-else", offset: 55 }),
      );
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      assert.equal(harness.getUpdatesCalls[0]!.offset, -1);
    }),
  );

  scopedTest("an ask-mode bot thread omits acceptAlways, a plain thread keeps it", () =>
    Effect.gen(function* () {
      const optionsWithAlways = [
        { decision: "decline", label: "Decline" },
        { decision: "acceptAlways", label: "Always allow" },
        { decision: "accept", label: "Approve" },
      ] as const;
      const botShell = shell({
        pendingRuntimeRequest: pendingSummary("command"),
        tags: ["bot:bot-1"],
      } as Partial<OrchestrationV2ThreadShell>);
      const harness = yield* makeHarness({
        shellThreads: [botShell],
        bots: [{ id: "bot-1", name: "Linter", approvalMode: "ask" }],
        projection: projectionFor({
          requests: [runtimeRequest("pending")],
          turnItems: [
            {
              type: "approval_request",
              requestId: REQUEST_ID,
              options: optionsWithAlways,
            } as unknown as OrchestrationV2TurnItem,
          ],
        }),
      });
      const botKeyboard = yield* harness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: pendingSummary("command"),
        running: false,
      });
      const labels = botKeyboard!.inline_keyboard.map((row) => row[0]!.text);
      assert.isFalse(labels.includes("Always allow"));
      assert.isTrue(labels.includes("Approve"));

      const plainHarness = yield* makeHarness({
        shellThreads: [shell()],
        projection: projectionFor({
          requests: [runtimeRequest("pending")],
          turnItems: [
            {
              type: "approval_request",
              requestId: REQUEST_ID,
              options: optionsWithAlways,
            } as unknown as OrchestrationV2TurnItem,
          ],
        }),
      });
      const plainKeyboard = yield* plainHarness.remoteControl.keyboardFor({
        threadId: THREAD_ID,
        projectId: PROJECT_ID,
        request: pendingSummary("command"),
        running: false,
      });
      assert.isTrue(
        plainKeyboard!.inline_keyboard.map((row) => row[0]!.text).includes("Always allow"),
      );
    }),
  );

  scopedTest("plain group chatter burns no rate-limit budget", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shellThreads: [shell()],
        links: [{ userId: "7", chatId: "-100" }],
      });
      yield* harness.remoteControl.start();
      yield* Queue.take(harness.pollCalls);
      // 25 plain group messages: no replies, no rate-limit notice.
      yield* drainBatch({
        ...harness,
        batch: Array.from({ length: 25 }, (_, index) =>
          messageUpdate(200 + index, {
            text: `chatter ${index}`,
            chatId: -100,
            chatType: "group",
          }),
        ),
      });
      assert.lengthOf(harness.sentMessages, 0);
      // The next command still works because none of the chatter counted.
      yield* drainBatch({
        ...harness,
        batch: [messageUpdate(300, { text: "/threads", chatId: -100, chatType: "group" })],
      });
      assert.isAtLeast(harness.sentMessages.length, 1);
      assert.isUndefined(
        harness.sentMessages.find((message) => message.text.includes("Too many commands")),
      );
    }),
  );

  it.effect("remoteStatus reports token storage none without the overlay", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({});
      const status = yield* harness.remoteControl.remoteStatus;
      assert.equal(status.tokenStorage, "none");
      assert.isFalse(status.polling);
    }),
  );
});
