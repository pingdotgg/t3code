import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ChatAttachmentId, type ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  TOOL_STOPPED_AWAITING_APPROVAL,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { PROMPT_SUGGESTION_INSTRUCTION } from "@t3tools/provider-core/server/promptSuggestion";
import { handoffBudget } from "@t3tools/provider-core/server/handoffBudget";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compactDynamicToolOutput, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { turnItemOutputText } from "../../../client-runtime/src/work-log/itemDetail.ts";
import { PI_PROVIDER } from "./adapter.ts";
import {
  FAKE_SESSION_FILE,
  type FakePi,
  PI_COMPACTING_PROMPT_ERROR,
  PI_INSTANCE_ID,
  at,
  makeFakeChildHandle,
  makeFakePi,
  makeFakePiAdapter,
  makeSessionTreeFake,
  pi,
  piRef,
  recordedIdleState,
  sessionMessage,
  textResult,
} from "./fakePi.testkit.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";
import {
  PI_T3_COMPACTION_POINT_COMMAND,
  PI_T3_COMPACTION_POINT_STATUS,
  PI_T3_INLINE_CONTEXT_COMMAND,
  PI_T3_PREPARED_COMPACTION_COMMAND,
  PI_T3_SERVICE_TIER_COMMAND,
} from "./mcpExtensionSource.ts";
import { makePiRpcConnection, PiRpcTimeoutError } from "./rpc.ts";

const layerTest = AdapterHarness.testLayer();
const decodeQuestions = Schema.decodeUnknownSync(Schema.Array(OrchestrationV2UserInputQuestion));
const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

const THREAD_ID = ThreadId.make("thread-pi-test");
const SESSION_ID = ProviderSessionId.make("provider-session-pi-test");
const BASE_POLICY = { runtimeMode: "full-access", interactionMode: "default", cwd: null } as const;
const CONTINUATION = { createdBy: "agent", creationSource: "provider" } as const;
const IDLE_STATE_PATCH = { isStreaming: false, isCompacting: false, pendingMessageCount: 0 };

const piTest = <A, E>(
  name: string,
  body: Effect.Effect<A, E, AdapterHarness.TestServices | Scope.Scope>,
) => it.effect(name, () => body.pipe(Effect.scoped, Effect.provide(layerTest)));

const piEach = <T, A, E>(
  cases: ReadonlyArray<T>,
  name: string,
  body: (row: T) => Effect.Effect<A, E, AdapterHarness.TestServices | Scope.Scope>,
) => it.effect.each(cases)(name, (row) => body(row).pipe(Effect.scoped, Effect.provide(layerTest)));

const sel = (model: string, options?: ModelSelection["options"]): ModelSelection => ({
  instanceId: PI_INSTANCE_ID,
  model,
  ...(options === undefined ? {} : { options }),
});
const TURN_ONE_ENTRIES = [
  sessionMessage("u1", null, "user", 10),
  sessionMessage("a1", "u1", "assistant", 20),
  sessionMessage("steer1", "a1", "user", 30),
  sessionMessage("a1b", "steer1", "assistant", 40),
];
const UNCAPTURED_TREE = {
  entries: [
    ...TURN_ONE_ENTRIES,
    sessionMessage("u2", "a1b", "user", 110),
    sessionMessage("a2", "u2", "assistant", 120),
    sessionMessage("steer2", "a2", "user", 130),
    sessionMessage("a2b", "steer2", "assistant", 140),
  ],
  leafId: "a2b",
};
const piTurn = (
  providerThreadId: ProviderThreadId,
  ordinal: number,
  nativeTurnRef: OrchestrationV2ProviderTurn["nativeTurnRef"],
  overrides: Partial<OrchestrationV2ProviderTurn> = {},
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(`turn-${ordinal}`),
  providerThreadId,
  nodeId: NodeId.make(`node-${ordinal}`),
  runAttemptId: null,
  nativeTurnRef,
  ordinal,
  status: "completed",
  startedAt: null,
  completedAt: null,
  ...overrides,
});
const turnCheckpoint = (
  providerTurn: OrchestrationV2ProviderTurn,
  checkpointId = `checkpoint-${providerTurn.ordinal}`,
): ProviderAdapter.ProviderAdapterRollbackTarget => ({
  type: "provider_turn",
  checkpointId: CheckpointId.make(checkpointId),
  appRunOrdinal: providerTurn.ordinal,
  providerTurn,
});
const uncapturedTurns = (
  id: ProviderThreadId,
  window = { startedAt: 150, completedAt: 200 },
): ReadonlyArray<OrchestrationV2ProviderTurn> => [
  piTurn(id, 1, piRef("u1"), { startedAt: at(0), completedAt: at(50) }),
  piTurn(id, 2, piRef("synthetic-2", "weak"), {
    status: "cancelled",
    startedAt: at(window.startedAt),
    completedAt: at(window.completedAt),
  }),
];

type EventPred = (event: ProviderAdapter.ProviderAdapterEvent) => boolean;
const afterEvents = (harness: AdapterHarness.AdapterHarness): EventPred => {
  const seen = new Set(harness.events());
  return (event) => !seen.has(event);
};

interface OpenPiOptions {
  readonly fake?: FakePi;
  readonly forkFake?: FakePi;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly model?: string;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy>;
  readonly withOffers?: boolean;
  readonly initialNativeThreadId?: string;
  readonly backgroundCompaction?: Effect.Effect<boolean>;
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly setup?: (fake: FakePi) => void;
}

const openPiSession = Effect.fn("PiTest.openSession")(function* (options: OpenPiOptions = {}) {
  const fake = options.fake ?? (yield* makeFakePi());
  const offers = options.withOffers
    ? yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>()
    : undefined;
  const adapter = yield* makeFakePiAdapter(fake, {
    ...(options.forkFake === undefined ? {} : { forkFake: options.forkFake }),
    ...(options.spawner === undefined ? {} : { spawner: options.spawner }),
    ...(offers === undefined
      ? {}
      : { continuationRequests: { offer: (req) => Queue.offer(offers, req).pipe(Effect.asVoid) } }),
  });
  const harness = yield* AdapterHarness.open(adapter, {
    threadId: THREAD_ID,
    providerSessionId: SESSION_ID,
    modelSelection: options.modelSelection ?? sel(options.model ?? "default"),
    runtimePolicy: { ...BASE_POLICY, ...options.runtimePolicy },
    backgroundCompaction: options.backgroundCompaction ?? Effect.succeed(false),
    ...(options.promptSuggestions === undefined
      ? {}
      : { promptSuggestions: options.promptSuggestions }),
    ...(options.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: options.initialNativeThreadId }),
  });
  options.setup?.(fake);
  return { fake, harness, offers: offers! };
});

const openPi = Effect.fn("PiTest.open")(function* (options: OpenPiOptions = {}) {
  const opened = yield* openPiSession(options);
  return { ...opened, thread: yield* opened.harness.ensureThread() };
});

const beginTurn = Effect.fn("PiTest.beginTurn")(function* (
  thread: AdapterHarness.ThreadHandle,
  fake: FakePi,
  text = "Hello pi",
  options?: AdapterHarness.StartTurnOptions,
) {
  const turn = yield* thread.startTurn(text, options);
  yield* fake.takeRequest("prompt");
  yield* fake.emit(pi.agentStart);
  return turn;
});

const finishTurn = Effect.fn("PiTest.finishTurn")(function* (
  thread: AdapterHarness.ThreadHandle,
  fake: FakePi,
  text = "Hello pi",
  options?: AdapterHarness.StartTurnOptions,
) {
  const turn = yield* thread.startTurn(text, options);
  yield* fake.takeRequest("prompt");
  yield* fake.emitTurnEnd();
  return yield* turn.awaitTerminal();
});

const awaitItem = Effect.fn("PiTest.awaitItem")(function* <
  T extends OrchestrationV2TurnItem["type"],
>(
  harness: AdapterHarness.AdapterHarness,
  type: T,
  pred?: (item: Extract<OrchestrationV2TurnItem, { readonly type: T }>) => boolean,
  fresh?: EventPred,
) {
  const event = yield* harness.awaitEventOf(
    "turn_item.updated",
    (e) =>
      (fresh === undefined || fresh(e)) &&
      e.turnItem.type === type &&
      (pred === undefined ||
        pred(e.turnItem as Extract<OrchestrationV2TurnItem, { readonly type: T }>)),
  );
  return event.turnItem as Extract<OrchestrationV2TurnItem, { readonly type: T }>;
});

const awaitSession = Effect.fn("PiTest.awaitSession")(function* (
  harness: AdapterHarness.AdapterHarness,
  status: string,
  fresh?: EventPred,
) {
  const event = yield* harness.awaitEventOf(
    "provider_session.updated",
    (e) => (fresh === undefined || fresh(e)) && e.providerSession.status === status,
  );
  return event.providerSession;
});

const awaitSubagent = Effect.fn("PiTest.awaitSubagent")(function* (
  harness: AdapterHarness.AdapterHarness,
  pred: (subagent: OrchestrationV2Subagent) => boolean,
) {
  return (yield* harness.awaitEventOf("subagent.updated", (e) => pred(e.subagent))).subagent;
});

const awaitToolEvents = Effect.fn("PiTest.awaitToolEvents")(function* (
  harness: AdapterHarness.AdapterHarness,
  toolCallId: string,
  fresh?: EventPred,
) {
  const { node } = yield* harness.awaitEventOf(
    "node.updated",
    (e) => (fresh === undefined || fresh(e)) && e.node.nativeItemRef?.nativeId === toolCallId,
  );
  const { turnItem: item } = yield* harness.awaitEventOf(
    "turn_item.updated",
    (e) => (fresh === undefined || fresh(e)) && e.turnItem.nativeItemRef?.nativeId === toolCallId,
  );
  return { node, item };
});

const wasDispatched = Effect.fn("PiTest.wasDispatched")(function* (
  offer: ProviderContinuationRequests.ProviderContinuationRequest,
) {
  let committed = false;
  yield* offer.dispatchIfCurrent!(Effect.sync(() => void (committed = true)));
  return committed;
});

describe("PiAdapter", () => {
  piTest(
    "rejects unsupported Plan mode before opening a session or starting a turn",
    Effect.gen(function* () {
      const fake = yield* makeFakePi();
      const adapter = yield* makeFakePiAdapter(fake);
      const openError = yield* AdapterHarness.open(adapter, {
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: sel("default"),
        runtimePolicy: { ...BASE_POLICY, interactionMode: "plan" },
      }).pipe(Effect.flip);
      assert.match(openError.message, /does not support dedicated Plan mode/);
      assert.isEmpty(fake.allRequests());

      const { thread } = yield* openPi({ fake });
      const turnError = yield* thread
        .startTurn("Plan request", { runtimePolicy: { interactionMode: "plan" } })
        .pipe(Effect.flip);
      assert.include(turnError.cause, { detail: "Pi does not support dedicated Plan mode" });
      assert.isEmpty(fake.requestsOf("prompt"));
    }),
  );

  piTest(
    "replaces keyed extension statuses while idle without producing conversation items",
    Effect.gen(function* () {
      const { fake, harness } = yield* openPiSession();
      const updates: ReadonlyArray<readonly [string, string | undefined]> = [
        ["watch", "\u001b[32mWatching 3 files\u001b[0m\u0007"],
        ["lint", "Lint clean"],
        ["watch", "Watching 4 files"],
        ["watch", "Watching 4 files"],
        ["watch", "\u001b[32mWatching 4 files\u001b[0m"],
        ["lint", ""],
        ["missing", undefined],
        ["watch", undefined],
        ["watch", "Watching 4 files"],
      ];
      for (const [key, text] of updates) yield* fake.emit(pi.status(key, text));
      yield* fake.emit(pi.input("status-barrier", "Continue?"));
      yield* harness.awaitRequest();

      assert.deepInclude(harness.session.providerSession, {
        extensionStatuses: [{ key: "watch", text: "Watching 4 files" }],
      });
      const snapshots = harness.eventsOf("provider_session.updated");
      assert.lengthOf(snapshots, 6);
      assert.deepInclude(snapshots[0]?.providerSession, {
        extensionStatuses: [{ key: "watch", text: "Watching 3 files" }],
      });
      assert.deepInclude(snapshots[2]?.providerSession, {
        extensionStatuses: [
          { key: "watch", text: "Watching 4 files" },
          { key: "lint", text: "Lint clean" },
        ],
      });
      assert.isEmpty(harness.eventsOf("message.updated"));
      assert.isEmpty(harness.turnItems().filter((item) => item.type !== "user_input_request"));
      assert.isEmpty(fake.requestsOf("extension_ui_response"));
    }),
  );

  piEach(
    ["model error", "rejected prompt", "failed compact"] as const,
    "keeps extension status through a reusable %s and the next turn",
    (failure) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi();
        yield* fake.emit(pi.status("watch", "Watching 3 files"));
        const command = failure === "failed compact" ? "compact" : "prompt";
        if (failure === "rejected prompt") fake.deferNextLifecycle("prompt");
        const first = yield* thread.startTurn(command === "compact" ? "/compact" : "Hello pi");
        yield* fake.takeRequest(command);
        yield* failure === "model error"
          ? fake.emitAll(pi.assistantError("Rate limited"), pi.settled())
          : fake.emit({ type: "response", command, success: false, error: "Request rejected" });
        assert.equal((yield* first.awaitTerminal()).status, "failed");
        assert.deepInclude(harness.session.providerSession, {
          status: "error",
          extensionStatuses: [{ key: "watch", text: "Watching 3 files" }],
        });

        yield* fake.emitAll(
          pi.status("watch", "Watching 4 files"),
          pi.input("failed-turn-status-barrier", "Continue?"),
        );
        yield* harness.awaitRequest();
        assert.deepInclude(harness.session.providerSession, {
          status: "error",
          extensionStatuses: [{ key: "watch", text: "Watching 4 files" }],
        });

        const second = yield* thread.startTurn("Hello again");
        yield* fake.takeRequest("prompt");
        yield* fake.emit(pi.settled());
        assert.equal((yield* second.awaitTerminal()).status, "completed");
        assert.deepInclude(harness.session.providerSession, {
          id: SESSION_ID,
          status: "ready",
          extensionStatuses: [{ key: "watch", text: "Watching 4 files" }],
        });
      }),
  );

  piTest(
    "sends native image bytes with saved paths and byte-sniffed media types",
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fs = yield* FileSystem.FileSystem;
      const writeAttachment = Effect.fn("PiTest.writeAttachment")(function* (
        id: string,
        type: "image" | "file",
        name: string,
        mimeType: string,
        bytes: Uint8Array,
      ) {
        const attachment: ChatAttachment = {
          id: ChatAttachmentId.make(id),
          type,
          name,
          mimeType,
          sizeBytes: bytes.byteLength,
        };
        const filePath = host.resolveAttachmentPath(attachment)!;
        yield* fs.writeFile(filePath, bytes);
        return { attachment, filePath };
      });
      const png = yield* writeAttachment(
        "image",
        "image",
        "image.png",
        "image/png",
        new Uint8Array([1, 2, 3]),
      );
      const mislabelled = yield* writeAttachment(
        "mislabelled",
        "image",
        "screenshot.jpg",
        "image/jpeg",
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      const fileImage = yield* writeAttachment(
        "large-png",
        "file",
        "large.png",
        "image/png",
        new Uint8Array([4, 5, 6]),
      );
      const { fake, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi", {
        attachments: [png.attachment, mislabelled.attachment, fileImage.attachment],
      });
      const prompt = yield* fake.takeRequest("prompt");
      assert.include(String(prompt["message"]), png.filePath);
      assert.include(String(prompt["message"]), mislabelled.filePath);
      assert.include(String(prompt["message"]), fileImage.filePath);
      assert.deepEqual(prompt["images"], [
        { type: "image", data: "AQID", mimeType: "image/png" },
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
      ]);
    }),
  );

  piEach(
    [false, true],
    "completes a resumed user turn before native wake events arrive, Pi streaming=%s",
    (streaming) =>
      Effect.gen(function* () {
        const { fake, thread } = yield* openPi();
        fake.setStreaming(streaming);
        yield* thread.resume();
        const turn = yield* beginTurn(thread, fake);
        fake.queueState({ isStreaming: false });
        yield* fake.emitAll(pi.assistantEnd("Resumed prompt completed"), pi.settled());
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
      }),
  );

  piTest(
    "serializes rollback fork hooks with native wake ownership",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi({ withOffers: true });
      const providerThread = thread.currentProviderThread();
      fake.deferNextLifecycle("fork");
      const rollingBack = yield* thread
        .rollback(undefined, [
          piTurn(providerThread.id, 1, piRef("user-before-wake"), {
            startedAt: providerThread.createdAt,
            completedAt: providerThread.createdAt,
          }),
        ])
        .pipe(Effect.result, Effect.forkScoped);
      const fork = yield* fake.takeRequest("fork");

      assert.equal((yield* thread.startTurn("Overlap").pipe(Effect.result))._tag, "Failure");
      assert.equal(
        (yield* harness.ensureThread({ threadId: THREAD_ID }).pipe(Effect.result))._tag,
        "Failure",
      );

      yield* fake.emit(pi.confirm("fork-hook-dialog", "Restore this branch?"));
      const forkDialog = yield* harness.awaitRequest();
      assert.isNull(forkDialog.providerTurnId);
      yield* harness.session.respondToRuntimeRequest({
        requestId: forkDialog.id,
        decision: "accept",
      });
      yield* fake.takeRequest("extension_ui_response");

      fake.queueState({ sessionFile: "/fake/rolled-back-session.jsonl" });
      yield* fake.emit({
        type: "response",
        id: fork["id"],
        command: "fork",
        success: true,
        data: { cancelled: false },
      });
      const result = yield* Fiber.join(rollingBack);
      assert.equal(result._tag, "Success");
      if (result._tag !== "Success") return;
      assert.equal(
        result.success.providerThread.nativeThreadRef?.nativeId,
        "/fake/rolled-back-session.jsonl",
      );

      const turn = yield* thread.startTurn("Hello pi");
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Hello pi");
      yield* fake.emitAll(pi.promptAck(), pi.agentStart, pi.settled());
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  piTest(
    "adopts a wake during same-file registration without a prompt",
    Effect.gen(function* () {
      const { fake, harness, thread, offers } = yield* openPi({ withOffers: true });
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* thread.resume().pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* fake.emit(pi.agentStart);

      const offer = yield* Queue.take(offers).pipe(
        Effect.raceFirst(
          awaitSession(harness, "error").pipe(
            Effect.andThen(Effect.sync(() => assert.fail("Pi killed a routable native wake"))),
          ),
        ),
      );
      assert.deepInclude(offer, {
        threadId: THREAD_ID,
        providerThreadId: thread.currentProviderThread().id,
        delivery: "adapter_buffered",
      });
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);

      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      yield* Fiber.join(registering);
      assert.isTrue(yield* wasDispatched(offer));
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);

      const fresh = afterEvents(harness);
      yield* fake.emitAll(
        pi.assistantStart,
        pi.textDelta("Background review finished"),
        pi.assistantEnd(),
        pi.settled(),
      );
      yield* awaitSession(harness, "ready", fresh);
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);

      const turn = yield* thread.startTurn("Synthetic wake", CONTINUATION);
      yield* turn.awaitTerminal();
      assert.equal(harness.assistantText(turn), "Background review finished");
      assert.isEmpty(fake.requestsOf("prompt"));
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
      assert.isFalse(yield* wasDispatched(offer));
    }),
  );

  piEach(
    [false, true],
    "a user prompt takes the wake without premature settlement, native wake settled=%s",
    (settled) =>
      Effect.gen(function* () {
        const { fake, harness, thread, offers } = yield* openPi({ withOffers: true });
        yield* fake.emit(pi.agentStart);
        const offer = yield* Queue.take(offers);
        if (settled) {
          const fresh = afterEvents(harness);
          yield* fake.emit(pi.settled());
          yield* awaitSession(harness, "ready", fresh);
        }

        fake.deferNextLifecycle("prompt");
        const turn = yield* thread.startTurn("Hello pi");
        const prompt = yield* fake.takeRequest("prompt");
        assert.deepEqual(
          { message: prompt["message"], streamingBehavior: prompt["streamingBehavior"] },
          { message: "Hello pi", streamingBehavior: "steer" },
        );

        yield* fake.emitAll(pi.promptAck(), pi.agentStart, pi.confirm("owned-dialog", "Continue?"));
        const dialog = yield* harness.awaitRequest();
        assert.isNotNull(dialog.providerTurnId);
        yield* offer.clearIfCurrent!();
        yield* turn.respond({ requestId: dialog.id, decision: "accept" });
        assert.isTrue((yield* fake.takeRequest("extension_ui_response"))["confirmed"]);

        yield* fake.emitAll(pi.assistantStart, pi.textEnd("User prompt completed"), pi.settled());
        yield* turn.awaitTerminal();
        assert.equal(harness.assistantText(turn), "User prompt completed");
        assert.equal(
          harness
            .eventsOf("message.updated")
            .find((e) => e.message.text === "User prompt completed")?.message.runId,
          turn.runId,
        );
        assert.isFalse(yield* wasDispatched(offer));
      }),
  );

  piTest(
    "settles a completed wake before a slash command turn",
    Effect.gen(function* () {
      const { fake, harness, thread, offers } = yield* openPi({ withOffers: true });
      yield* fake.emit(pi.agentStart);
      yield* Queue.take(offers);
      const fresh = afterEvents(harness);
      yield* fake.emit(pi.settled(false));
      yield* awaitSession(harness, "ready", fresh);

      fake.deferNextLifecycle("prompt");
      const slashTurn = yield* thread.startTurn("/hello");
      yield* fake.takeRequest("prompt");
      yield* fake.emit(pi.promptAck());
      assert.equal((yield* slashTurn.awaitTerminal()).status, "completed");

      const stale = yield* thread.startTurn("Stale continuation", CONTINUATION);
      yield* stale.awaitTerminal();
      assert.lengthOf(fake.requestsOf("prompt"), 1);
    }),
  );

  piEach(
    ["archive", "stop", "transport death"] as const,
    "retiring a wake by %s cancels visible dialogs and invalidates its offer",
    (retirement) =>
      Effect.gen(function* () {
        const { fake, harness, thread, offers } = yield* openPi({ withOffers: true });
        yield* fake.emit(pi.agentStart);
        const offer = yield* Queue.take(offers);
        yield* fake.emit(pi.confirm("wake-dialog", "Continue background work?"));
        const dialog = yield* harness.awaitRequest();
        assert.isNull(dialog.providerTurnId);

        const fresh = afterEvents(harness);
        if (retirement === "archive") yield* offer.clearIfCurrent!();
        else if (retirement === "stop") {
          yield* harness.session.interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: ProviderTurnId.make("settled-turn"),
            requestRuntimeRestart: true,
          });
        } else yield* fake.closeStdout;

        yield* awaitSession(harness, retirement === "transport death" ? "error" : "stopped", fresh);
        assert.equal(harness.requests().find((r) => r.id === dialog.id)?.status, "cancelled");
        assert.isTrue(
          harness
            .eventsOf("node.updated")
            .some((e) => e.node.id === dialog.nodeId && e.node.status === "cancelled"),
        );
        assert.isTrue(
          harness
            .turnItems()
            .some((item) => item.nodeId === dialog.nodeId && item.status === "cancelled"),
        );
        assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
        assert.isFalse(yield* wasDispatched(offer));
      }),
  );

  piTest(
    "stops provider-initiated work that has no T3 turn owner",
    Effect.gen(function* () {
      const { fake, harness } = yield* openPi();
      yield* fake.emit(pi.agentStart);
      assert.include(
        (yield* awaitSession(harness, "error")).lastError ?? "",
        "invisible tool execution",
      );
    }),
  );

  it.effect.each(["session", "process"] as const)("cleans up detached work on Pi %s exit", (exit) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const scopeStopped = yield* Deferred.make<void>();
      let processReleased = false;
      const stopped: Array<{ unit: string; processReleased: boolean }> = [];
      yield* Effect.gen(function* () {
        yield* openPiSession({
          fake,
          spawner: ChildProcessSpawner.make((command) =>
            Effect.acquireRelease(
              fake.spawner
                .spawn(command)
                .pipe(
                  Effect.map((c) =>
                    ChildProcessSpawner.makeHandle({ ...c, exitCode: Deferred.await(exited) }),
                  ),
                ),
              () => Effect.sync(() => void (processReleased = true)),
            ),
          ),
        });
        assert.deepStrictEqual(stopped, []);
        if (exit === "process") {
          // Stdout stays open as it would for a child holding the inherited pipe.
          yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(19));
          yield* Deferred.await(scopeStopped);
          assert.isFalse(processReleased);
        }
      }).pipe(
        Effect.scoped,
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "t3code-pi-test.scope" }),
          stop: (unit) =>
            Effect.sync(() => void stopped.push({ unit, processReleased })).pipe(
              Effect.andThen(Deferred.succeed(scopeStopped, undefined)),
              Effect.asVoid,
            ),
        }),
      );
      assert.deepStrictEqual(stopped, [
        { unit: "t3code-pi-test.scope", processReleased: exit === "session" },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  piTest(
    "ends the session as stopped when Pi exits while no turn is running",
    Effect.gen(function* () {
      const { fake, harness } = yield* openPi();
      yield* fake.closeStdout;
      assert.isTrue(Exit.isSuccess(yield* harness.awaitStreamExit()));
      const last = harness.eventsOf("provider_session.updated").at(-1)?.providerSession;
      assert.deepEqual(
        { status: last?.status, lastError: last?.lastError },
        { status: "stopped", lastError: null },
      );
    }),
  );

  piTest(
    "injects the T3 MCP extension and bearer when a session exists",
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-pi-mcp"),
        threadId: THREAD_ID,
        providerSessionId: "mcp-session-pi",
        providerInstanceId: PI_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-pi-token",
        browserToolsAvailable: true,
      });
      const { fake, harness } = yield* openPiSession();
      const { args, env } = fake.lastSpawn();
      const extensions = args.flatMap((arg, i) => (arg === "--extension" ? [args[i + 1]] : []));
      assert.isTrue(extensions.some((file) => file?.endsWith("pi-t3-mcp-extension.ts")));
      assert.notInclude(args, "--no-extensions");
      // A thread's long-lived process keeps Pi's startup model refresh unless the user opts out.
      assert.notInclude(args, "--offline");
      assert.isUndefined(env.PI_OFFLINE);
      assert.deepInclude(env, {
        T3_MCP_URL: "http://127.0.0.1:43123/mcp",
        T3_MCP_BEARER_TOKEN: "secret-pi-token",
        T3_PI_RUNTIME_MODE: "full-access",
        T3CODE_THREAD_ID: THREAD_ID,
        T3CODE_LISTENER_OWNER: encodeURIComponent(harness.session.providerSessionId),
      });
    }),
  );

  piTest(
    "resumes a persisted session at spawn without replacing it or clearing model selection",
    Effect.gen(function* () {
      const persisted = (yield* openPi()).thread.currentProviderThread();
      const { fake, harness } = yield* openPiSession({ initialNativeThreadId: FAKE_SESSION_FILE });
      const args = fake.lastSpawn().args;
      assert.equal(args[args.indexOf("--session") + 1], FAKE_SESSION_FILE);
      assert.notInclude(args, "--no-session");
      assert.notInclude(args, "--no-extensions");
      assert.include(args, "--extension");

      // Startup extensions can hold Pi's first reply past the ordinary request deadline.
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* harness
        .ensureThread({ existingProviderThread: persisted })
        .pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* TestClock.adjust(Duration.millis(16_820));
      yield* fake.resolveDeferredState(
        recordedIdleState(FAKE_SESSION_FILE.replace("/--workspace--/", "/--workspace--/./")),
      );
      const thread = yield* Fiber.join(registering);
      assert.equal(thread.currentProviderThread().id, persisted.id);
      assert.isEmpty(fake.requestsOf("switch_session"));

      yield* finishTurn(thread, fake, "Hello pi", {
        modelSelection: sel("anthropic/claude-sonnet"),
      });
      yield* thread.resume();
      yield* thread.startTurn("Continue", { modelSelection: sel("anthropic/claude-sonnet") });
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Continue");
      assert.isEmpty(fake.requestsOf("switch_session"));
      assert.lengthOf(fake.requestsOf("set_model"), 1);
    }),
  );

  piTest(
    "respawns without the session when Pi exits on an unusable spawn session",
    Effect.gen(function* () {
      const persisted = (yield* openPi()).thread.currentProviderThread();
      // A cleared ref takes the new_session path, which must also run the recovery.
      for (const providerThread of [persisted, { ...persisted, nativeThreadRef: null }]) {
        const failed = yield* makeFakePi();
        const replacement = yield* makeFakePi();
        const transportDown = yield* Deferred.make<void>();
        let spawnCount = 0;
        const spawner = ChildProcessSpawner.make((command) =>
          ++spawnCount > 1
            ? replacement.spawner.spawn(command)
            : failed.spawner.spawn(command).pipe(
                Effect.map((child) =>
                  ChildProcessSpawner.makeHandle({
                    ...child,
                    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                    exitStatus: Effect.succeed({
                      _tag: "Exited",
                      code: ChildProcessSpawner.ExitCode(1),
                    }),
                    stdin: child.stdin.pipe(
                      Sink.ensuring(Deferred.succeed(transportDown, undefined)),
                    ),
                  }),
                ),
              ),
        );
        yield* failed.closeStdout;
        const { harness } = yield* openPiSession({
          fake: replacement,
          spawner,
          initialNativeThreadId: FAKE_SESSION_FILE,
        });
        assert.include(failed.lastSpawn().args, "--session");
        yield* Deferred.await(transportDown);
        replacement.queueState({ sessionFile: "/fake/default-session.jsonl" });

        const resumed = yield* harness.session.resumeThread({ providerThread });
        assert.equal(spawnCount, 2);
        assert.notInclude(replacement.lastSpawn().args, "--session");
        assert.include(replacement.lastSpawn().args, "--extension");
        const switched = replacement.requestsOf("switch_session")[0];
        if (providerThread.nativeThreadRef === null) {
          assert.isUndefined(switched);
          assert.notEqual(resumed.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
        } else {
          assert.equal(switched?.sessionPath, FAKE_SESSION_FILE);
          assert.equal(resumed.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
        }
        const thread = yield* harness.ensureThread({ existingProviderThread: resumed });
        assert.equal((yield* finishTurn(thread, replacement)).status, "completed");
      }
    }),
  );

  piTest(
    "forks a resumed session recorded in another cwd into the runtime cwd",
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fs = yield* FileSystem.FileSystem;
      const forkFake = yield* makeFakePi();
      const forkFile = "/fake/forked-into-worktree.jsonl";
      const { fake, harness, thread } = yield* openPi({
        forkFake,
        // A relative --session-dir makes Pi report a cwd-relative file; another cwd must not reread it.
        setup: (f) => f.queueState({ sessionFile: ".pi-sessions/source.jsonl" }),
      });
      const providerThread = thread.currentProviderThread();
      assert.equal(
        providerThread.nativeThreadRef?.nativeId,
        (yield* Path.Path).resolve(host.paths.cwd, ".pi-sessions/source.jsonl"),
      );

      const dir = yield* fs.makeTempDirectoryScoped();
      const sessionAt = Effect.fn("PiTest.sessionAt")(function* (sessionCwd: string) {
        const file = `${dir}/${sessionCwd.length}.jsonl`;
        yield* fs.writeFileString(
          file,
          `${JSON.stringify({ type: "session", version: 3, id: "s", cwd: sessionCwd })}\n{}\n`,
        );
        return { ...providerThread, nativeThreadRef: piRef(file) };
      });
      const lastSwitch = () => fake.requestsOf("switch_session").at(-1)?.sessionPath;

      const sameCwd = yield* sessionAt(host.paths.cwd);
      yield* harness.session.resumeThread({ providerThread: sameCwd });
      assert.equal(lastSwitch(), sameCwd.nativeThreadRef?.nativeId);
      assert.isEmpty(forkFake.requestsOf("get_state"));

      const otherCwd = yield* sessionAt(`${host.paths.cwd}-original-checkout`);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: FAKE_SESSION_FILE });
      fake.queueState({ sessionFile: forkFile });
      const resumed = yield* harness.session.resumeThread({ providerThread: otherCwd });
      assert.equal(
        forkFake.lastSpawn().args[forkFake.lastSpawn().args.indexOf("--fork") + 1],
        otherCwd.nativeThreadRef?.nativeId,
      );
      assert.equal(lastSwitch(), forkFile);
      assert.equal(resumed.nativeThreadRef?.nativeId, forkFile);

      // A cold start may attach only a session recorded in this cwd; others take the fork above.
      for (const candidate of [sameCwd, otherCwd]) {
        const { fake: coldFake } = yield* openPiSession({
          initialNativeThreadId: candidate.nativeThreadRef?.nativeId,
        });
        const coldArgs = coldFake.lastSpawn().args;
        assert.equal(
          coldArgs.includes("--session") ? coldArgs[coldArgs.indexOf("--session") + 1] : undefined,
          candidate === sameCwd ? sameCwd.nativeThreadRef?.nativeId : undefined,
        );
      }
    }),
  );

  piTest(
    "fails a resume that finds an empty session for a thread with history",
    Effect.gen(function* () {
      const providerThread = (yield* openPi()).thread.currentProviderThread();
      const { fake, harness } = yield* openPiSession({ initialNativeThreadId: FAKE_SESSION_FILE });
      const lost = { providerThread, hasDeliveredHistory: true };
      assert.match(
        String((yield* harness.session.resumeThread(lost).pipe(Effect.flip)).cause),
        /no longer holds the conversation/,
      );

      fake.queueState({ messageCount: 1 });
      yield* harness.session.resumeThread(lost);
      yield* harness.session.resumeThread({ providerThread });
    }),
  );

  piTest(
    "creates a distinct native session after a failed resume",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const providerThread = thread.currentProviderThread();
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.vetoNextSwitch();
      assert.match(
        String((yield* thread.resume().pipe(Effect.flip)).cause),
        /cancelled the session switch/,
      );

      const replacement = yield* harness.ensureThread({
        threadId: THREAD_ID,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      assert.equal(replacement.currentProviderThread().id, providerThread.id);
      assert.notEqual(
        replacement.currentProviderThread().nativeThreadRef?.nativeId,
        providerThread.nativeThreadRef?.nativeId,
      );
      assert.lengthOf(fake.requestsOf("new_session"), 1);
      yield* replacement.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
    }),
  );

  piTest(
    "creates a fresh session on a new Pi after a rejected resume without holding prompts for old compaction",
    Effect.gen(function* () {
      const failing = yield* makeFakePi({
        override: (req, res) =>
          Effect.succeed(
            req.type === "switch_session"
              ? { ...res, success: false, error: "Session file is not a valid pi session" }
              : res,
          ),
      });
      const replacement = yield* makeFakePi();
      let spawns = 0;
      const spawner = ChildProcessSpawner.make((cmd) =>
        ++spawns === 1 ? failing.spawner.spawn(cmd) : replacement.spawner.spawn(cmd),
      );
      const { harness, thread } = yield* openPi({ fake: failing, spawner });
      const providerThread = thread.currentProviderThread();
      // The dialog proves the pump observed compaction_start before switch_session fails.
      yield* failing.emitAll(
        pi.compactStart(),
        pi.confirm("detached-compaction-dialog", "Continue?"),
      );
      yield* harness.awaitRequest();
      failing.queueState({ sessionFile: "/fake/other-session.jsonl" });
      yield* thread.resume().pipe(Effect.flip);

      const fresh = yield* harness.ensureThread({
        threadId: THREAD_ID,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      yield* fresh.startTurn("Hello pi");
      yield* replacement.takeRequest("prompt");
    }),
  );

  piTest(
    "budgets legacy native history with Pi's selected model capacity",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi({
        setup: (f) => {
          f.queueState({
            sessionFile: FAKE_SESSION_FILE,
            model: { provider: "anthropic", id: "large", contextWindow: 1_000_000 },
          });
          f.queueModels([{ provider: "anthropic", id: "small", contextWindow: 32_000 }]);
        },
      });
      const providerThread = thread.currentProviderThread();
      const getWindow = (selection: ModelSelection) =>
        harness.session.getModelContextWindow?.(selection);
      const budget = (model: string) =>
        handoffBudget({
          tokenCap: 16_000,
          userText: "$handoff",
          attachments: [],
          providerThread,
          nativeContextEstimate: 307_543,
          modelContextWindow: getWindow(sel(model)),
        });
      assert.equal(budget("default"), 64_000);
      assert.equal(budget("anthropic/large"), 64_000);
      assert.equal(getWindow(sel("anthropic/small")), 32_000);
      assert.equal(budget("anthropic/small"), 0);
      assert.isUndefined(getWindow(sel("anthropic/unknown")));
      assert.isUndefined(
        getWindow({ instanceId: ProviderInstanceId.make("other-pi"), model: "anthropic/large" }),
      );

      fake.queueState({
        sessionFile: "/fake/replacement.jsonl",
        model: { provider: "anthropic", id: "small", contextWindow: 32_000 },
      });
      yield* harness.ensureThread({
        threadId: THREAD_ID,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      assert.equal(getWindow(sel("default")), 32_000);
    }),
  );

  piTest(
    "adopts the run's provider thread identity even when Pi starts slowly",
    Effect.gen(function* () {
      const { fake, harness } = yield* openPiSession();
      const now = yield* DateTime.now;
      const placeholder: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("thread:provider:pi:native-thread:pending:run:thread-pi-test:1"),
        driver: PI_PROVIDER,
        providerInstanceId: PI_INSTANCE_ID,
        providerSessionId: SESSION_ID,
        appThreadId: THREAD_ID,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      fake.deferNextState();
      const registering = yield* harness
        .ensureThread({ existingProviderThread: placeholder })
        .pipe(Effect.forkChild);
      yield* fake.takeRequest("get_state");
      yield* TestClock.adjust(Duration.seconds(20));
      const sessionFile = (yield* Path.Path).resolve(FAKE_SESSION_FILE);
      yield* fake.resolveDeferredState(recordedIdleState(sessionFile));
      const thread = yield* Fiber.join(registering);
      assert.equal(thread.currentProviderThread().id, placeholder.id);
      assert.equal(thread.currentProviderThread().nativeThreadRef?.nativeId, sessionFile);
      assert.isEmpty(fake.requestsOf("new_session"));
      assert.equal(
        (yield* harness.awaitEventOf("provider_thread.updated")).providerThread.id,
        placeholder.id,
      );
    }),
  );

  piTest(
    "selects the provider and id Pi reported when either contains a slash",
    Effect.gen(function* () {
      const hub = "hub=https://hub.example:8318/v1";
      const { fake, thread } = yield* openPi({
        setup: (f) => f.queueModels([{ provider: "openrouter", id: "openrouter/auto" }]),
      });
      const first = yield* thread.startTurn("First", {
        modelSelection: sel("openrouter/openrouter/auto"),
      });
      const openRouterReq = yield* fake.takeRequest("set_model");
      assert.deepEqual(
        { provider: openRouterReq["provider"], modelId: openRouterReq["modelId"] },
        { provider: "openrouter", modelId: "openrouter/auto" },
      );
      yield* fake.takeRequest("prompt");
      yield* fake.emitTurnEnd();
      yield* first.awaitTerminal();

      // A provider registered after the session started, e.g. by an extension reload.
      fake.queueModels([
        { provider: "openrouter", id: "openrouter/auto" },
        { provider: hub, id: "claude-haiku-4-5" },
      ]);
      yield* thread.startTurn("Second", { modelSelection: sel(`${hub}/claude-haiku-4-5`) });
      const hubReq = yield* fake.takeRequest("set_model");
      assert.deepEqual(
        { provider: hubReq["provider"], modelId: hubReq["modelId"] },
        { provider: hub, modelId: "claude-haiku-4-5" },
      );
    }),
  );

  piTest(
    "preserves explicit thinking when switching models in the same runtime",
    Effect.gen(function* () {
      const { fake, thread } = yield* openPi({
        setup: (f) =>
          f.queueState({
            model: { provider: "anthropic", id: "model-b" },
            thinkingLevel: "high",
            sessionFile: FAKE_SESSION_FILE,
          }),
      });
      const withHigh = (model: string) => sel(model, [{ id: "thinking", value: "high" }]);
      yield* finishTurn(thread, fake, "First", { modelSelection: withHigh("anthropic/model-a") });
      yield* thread.startTurn("Second", { modelSelection: withHigh("anthropic/model-b") });
      yield* fake.takeRequest("prompt");
      assert.deepEqual(fake.promptThinkingLevels, ["high", "high"]);
    }),
  );

  piTest(
    "applies the selected service tier without changing thinking",
    Effect.gen(function* () {
      const { fake, thread } = yield* openPi();
      const runTurn = Effect.fn("PiTest.serviceTierTurn")(function* (
        text: string,
        tier: string | undefined,
      ) {
        const turn = yield* thread.startTurn(text, {
          modelSelection: sel("columbia-codex/gpt-6.1-sol", [
            { id: "thinking", value: "high" },
            ...(tier === undefined ? [] : [{ id: "serviceTier", value: tier }]),
          ]),
        });
        while (String((yield* fake.takeRequest("prompt"))["message"]).startsWith("/")) {}
        yield* fake.emitTurnEnd();
        yield* turn.awaitTerminal();
      });

      yield* runTurn("Fast", "priority");
      fake.reloadExtensions();
      yield* runTurn("Still fast", "priority");
      yield* runTurn("Ultrafast", "ultrafast");
      fake.omitPromptDisposition();
      yield* runTurn("Standard", "default");
      yield* runTurn("Unset", undefined);

      assert.deepEqual(fake.promptServiceTiers, ["priority", "priority", "ultrafast", null, null]);
      assert.deepEqual(fake.promptThinkingLevels, ["high", "high", "high", "high", "high"]);
      const tierCmd = `/${PI_T3_SERVICE_TIER_COMMAND}`;
      assert.deepEqual(
        fake
          .allRequests()
          .flatMap((r) => (String(r["message"]).startsWith(tierCmd) ? [r["message"]] : [])),
        [`${tierCmd} priority`, `${tierCmd} priority`, `${tierCmd} ultrafast`, tierCmd],
      );
    }),
  );

  piTest(
    "tells Pi where handed-off history ends and code is before the prompt",
    Effect.gen(function* () {
      const { fake, thread } = yield* openPi();
      const history = "Earlier conversation:\nUser: $deploy the release\n\nUser message:\n";
      const text = `${history}$review \`echo $deploy now\``;
      yield* thread.startTurn(text, { inlineContextLength: history.length });
      const command = yield* fake.takeRequest("prompt");
      const prompt = yield* fake.takeRequest("prompt");
      assert.equal(
        command["message"],
        `/${PI_T3_INLINE_CONTEXT_COMMAND} ${history.length} ${text.length} 8 26`,
      );
      assert.equal(prompt["message"], text);
    }),
  );

  piTest(
    "tracks the session file a user extension switches to during a turn",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      assert.equal(thread.currentProviderThread().nativeThreadRef?.nativeId, FAKE_SESSION_FILE);
      const childFile = "/fake/extension-child.jsonl";

      // An extension command such as /handoff calls ctx.newSession(); later prompts go to its file.
      const handoff = yield* thread.startTurn("/handoff");
      yield* fake.takeRequest("prompt");
      fake.reloadExtensions(childFile);
      yield* fake.emit(pi.promptAck());
      yield* handoff.awaitTerminal();

      const fresh = afterEvents(harness);
      yield* finishTurn(thread, fake, "prompt B");
      const completed = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => fresh(e) && e.providerTurn.status === "completed",
      );
      const idle = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => fresh(e) && e.providerThread.status === "idle",
      );
      assert.equal(completed.providerTurn.nativeThreadRef?.nativeId, childFile);
      assert.equal(idle.providerThread.nativeThreadRef?.nativeId, childFile);
    }),
  );

  // Extensions such as pi-claude-code run `claude auth status` (allowed 20 s) inside set_model.
  piTest(
    "starts the turn when Pi answers set_model after a slow extension hook",
    Effect.gen(function* () {
      const { fake, thread } = yield* openPi();
      fake.deferNextLifecycle("set_model");
      const starting = yield* thread
        .startTurn("Hello pi", { modelSelection: sel("anthropic/claude-sonnet") })
        .pipe(Effect.exit, Effect.forkChild);
      const modelReq = yield* fake.takeRequest("set_model");
      yield* TestClock.adjust(Duration.seconds(20));
      yield* fake.emit({
        type: "response",
        id: modelReq["id"],
        command: "set_model",
        success: true,
        data: { provider: "anthropic", id: "claude-sonnet" },
      });
      assert.equal((yield* Fiber.join(starting))._tag, "Success");
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Hello pi");
    }),
  );

  piEach(
    [false, true, "previous"] as const,
    "resets applied thinking when returning to Pi default (failed first restore: %s)",
    (failFirstRestore) =>
      Effect.gen(function* () {
        const { fake, thread } = yield* openPi({
          setup: (f) =>
            f.queueState({
              model: { provider: "xai", id: "grok-4.6" },
              thinkingLevel: "medium",
              sessionFile: FAKE_SESSION_FILE,
              sessionId: "abc",
            }),
        });
        const highA = sel("anthropic/model-a", [{ id: "thinking", value: "high" }]);
        const first = yield* thread.startTurn("Hello pi", { modelSelection: highA });
        const mReq = yield* fake.takeRequest("set_model");
        assert.deepEqual(
          { provider: mReq["provider"], modelId: mReq["modelId"] },
          { provider: "anthropic", modelId: "model-a" },
        );
        assert.equal((yield* fake.takeRequest("set_thinking_level"))["level"], "high");
        yield* fake.takeRequest("prompt");
        yield* fake.emitTurnEnd();
        yield* first.awaitTerminal();

        if (failFirstRestore) {
          fake.failNextThinking();
          const exit = yield* thread
            .startTurn("Hello pi", { modelSelection: sel("default"), runOrdinal: 2 })
            .pipe(Effect.exit);
          assert.equal(exit._tag, "Failure");
          yield* fake.takeRequest("set_model");
          yield* fake.takeRequest("set_thinking_level");
        }

        const expectPrev = failFirstRestore === "previous";
        yield* thread.startTurn("Hello pi", {
          modelSelection: expectPrev ? highA : sel("default"),
          runOrdinal: 2,
        });
        yield* fake.takeRequest("prompt");
        assert.deepEqual(fake.promptThinkingLevels, ["high", expectPrev ? "high" : "medium"]);
        assert.deepEqual(fake.promptModels, [
          "anthropic/model-a",
          expectPrev ? "anthropic/model-a" : "xai/grok-4.6",
        ]);
        const replay = fake.requestsOf("set_model").at(-1)!;
        assert.deepEqual(
          { provider: replay["provider"], modelId: replay["modelId"] },
          expectPrev
            ? { provider: "anthropic", modelId: "model-a" }
            : { provider: "xai", modelId: "grok-4.6" },
        );
        assert.equal(
          fake.requestsOf("set_thinking_level").at(-1)?.["level"],
          expectPrev ? "high" : "medium",
        );
      }),
  );

  piEach(
    [
      { historical: false, label: "the latest turn" },
      { historical: true, label: "a historical turn" },
    ],
    "natively forks $label into an independent session",
    ({ historical }) =>
      Effect.gen(function* () {
        const forkFake = yield* makeFakePi();
        const forkFile = "/fake/forked.jsonl";
        const { fake, harness, thread } = yield* openPi({ forkFake });
        const source = thread.currentProviderThread();
        const turns = historical
          ? [piTurn(source.id, 1, piRef("u1")), piTurn(source.id, 2, piRef("u2"))]
          : [piTurn(source.id, 1, piRef("u1"))];

        yield* finishTurn(thread, fake, "Hello pi", {
          modelSelection: sel("anthropic/claude-sonnet"),
        });
        forkFake.queueState({ sessionFile: forkFile });
        fake.queueState({ sessionFile: FAKE_SESSION_FILE });
        fake.queueState({ sessionFile: forkFile });

        const target = ThreadId.make("fork-target");
        const forked = yield* thread.fork({
          targetThreadId: target,
          providerTurnId: turns[0]!.id,
          sourceProviderTurns: turns,
        });
        assert.equal(forked.appThreadId, target);
        assert.equal(forked.nativeThreadRef?.nativeId, forkFile);
        assert.notEqual(forked.id, source.id);
        assert.equal(source.nativeThreadRef?.nativeId, FAKE_SESSION_FILE);

        const args = forkFake.lastSpawn().args;
        assert.equal(args[args.indexOf("--fork") + 1], FAKE_SESSION_FILE);
        for (const flag of ["--no-extensions", "--no-tools", "--offline"])
          assert.include(args, flag);
        assert.notInclude(args, "--no-session");
        assert.deepEqual(
          forkFake.requestsOf("fork").map((r) => r.entryId),
          historical ? ["u2"] : [],
        );
        assert.isFalse(fake.allRequests().some((r) => r.type === "fork" || r.type === "clone"));

        const adopted = { ...forked, id: ProviderThreadId.make("pending-fork-row") };
        const sonnet = sel("anthropic/claude-sonnet");
        yield* harness.session.startTurn({
          appThread: AdapterHarness.appThread({
            threadId: target,
            modelSelection: sonnet,
            now: yield* DateTime.now,
          }),
          threadId: target,
          runId: `run:${target}:1` as never,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: `attempt:${target}:1` as never,
          rootNodeId: NodeId.make(`node:${target}:1`),
          providerThread: adopted,
          message: AdapterHarness.turnMessage("Continue"),
          modelSelection: sonnet,
          runtimePolicy: harness.defaultRuntimePolicy,
        });
        yield* fake.takeRequest("prompt");
        assert.lengthOf(fake.requestsOf("set_model"), 2);
        yield* fake.emitAll(pi.agentStart, pi.settled());
        const updated = yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.appThreadId === target,
        );
        assert.equal(updated.providerThread.id, adopted.id);
        yield* harness.awaitEventOf("turn.terminal", (e) => e.providerThreadId === adopted.id);
        yield* harness.session.resumeThread({ providerThread: adopted });
        assert.equal(fake.requestsOf("switch_session").at(-1)?.sessionPath, forkFile);
      }),
  );

  piTest(
    "presents explicitly namespaced MCP extension tools",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* beginTurn(thread, fake);
      for (const type of ["tool_execution_start", "tool_execution_end"] as const) {
        const fresh = afterEvents(harness);
        yield* fake.emit({
          type,
          toolCallId: "weather-call",
          toolName: "mcp__weather__get_weather",
          args: { city: "Berlin" },
          result: textResult("Sunny"),
          isError: false,
        });
        const item = yield* awaitItem(harness, "dynamic_tool", undefined, fresh);
        assert.deepInclude(item, {
          title: "get weather",
          status: type === "tool_execution_start" ? "running" : "completed",
          toolSource: { key: "mcp:weather", name: "weather", kind: "integration" },
          input: { city: "Berlin" },
        });
      }
    }),
  );

  piTest(
    "nests tools called through another tool under their caller",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* beginTurn(thread, fake);
      yield* fake.emit(
        pi.toolStart("call_code", "codemode", { code: "await read({ path: 'a.ts' })" }),
      );
      const caller = yield* awaitToolEvents(harness, "call_code");
      assert.equal(caller.node.parentNodeId, caller.node.rootNodeId);
      assert.isNull(caller.item.parentItemId);

      // Pi tags every phase, so an update that arrives before its start still nests.
      const parent = { parentToolCallId: "call_code" };
      for (const [record, status] of [
        [pi.toolUpdate("call_code/1", "read", { content: [] }, parent), "running"],
        [pi.toolStart("call_code/1", "read", { path: "a.ts" }, parent), "running"],
        [
          pi.toolEnd("call_code/1", "read", textResult("ENOENT"), { isError: true, ...parent }),
          "failed",
        ],
      ] as const) {
        const fresh = afterEvents(harness);
        yield* fake.emit(record);
        const nested = yield* awaitToolEvents(harness, "call_code/1", fresh);
        assert.equal(nested.node.status, status);
        assert.equal(nested.node.parentNodeId, caller.node.id);
        assert.equal(nested.item.parentItemId, caller.item.id);
      }
    }),
  );

  piTest(
    "settles nested tool calls that finish after their turn settles",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const providerThread = thread.currentProviderThread();
      const turn = yield* beginTurn(thread, fake);
      const parent = { parentToolCallId: "call_code" };

      yield* fake.emitAll(
        pi.toolStart("call_code", "codemode", {
          code: 'background("audit", () => tools.subagent({ prompt: "check" }))',
        }),
        pi.toolStart("call_code/1", "subagent", { prompt: "check" }, parent),
      );
      const caller = yield* awaitToolEvents(harness, "call_code");
      const started = yield* awaitToolEvents(harness, "call_code/1");
      assert.equal(started.item.status, "running");
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);

      yield* fake.emitAll(
        pi.toolEnd("call_code", "codemode", textResult("Script completed")),
        pi.settled(),
      );
      assert.equal((yield* turn.awaitTerminal()).status, "completed");

      const otherThread = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);
      assert.isTrue(yield* harness.session.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isFalse(yield* harness.session.hasPendingBackgroundWorkForThread!(otherThread));

      const beforeUpdate = afterEvents(harness);
      yield* fake.emit(pi.toolUpdate("call_code/1", "subagent", textResult("halfway"), parent));
      const updated = yield* awaitToolEvents(harness, "call_code/1", beforeUpdate);
      assert.deepInclude(updated.item, {
        status: "running",
        runId: started.item.runId,
        providerTurnId: started.item.providerTurnId,
      });

      const beforeEnd = afterEvents(harness);
      yield* fake.emit(pi.toolEnd("call_code/1", "subagent", textResult("all good"), parent));
      const finished = yield* awaitToolEvents(harness, "call_code/1", beforeEnd);
      assert.equal(finished.node.status, "completed");
      assert.deepInclude(finished.item, {
        status: "completed",
        id: started.item.id,
        runId: started.item.runId,
        providerTurnId: started.item.providerTurnId,
        parentItemId: caller.item.id,
      });
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
      assert.isFalse(yield* harness.session.hasPendingBackgroundWorkForThread!(providerThread));
    }),
  );

  piTest(
    "routes late tool_execution_end to its originating turn during a buffered wake or newer turn",
    Effect.gen(function* () {
      const { fake, harness, thread, offers } = yield* openPi({ withOffers: true });
      const turn1 = yield* beginTurn(thread, fake, "first");
      const parent = { parentToolCallId: "call_code" };
      yield* fake.emitAll(
        pi.toolStart("call_code", "codemode", { code: "background()" }),
        pi.toolStart("call_code/1", "subagent", { prompt: "one" }, parent),
        pi.toolStart("call_code/2", "subagent", { prompt: "two" }, parent),
      );
      const firstStarted = (yield* awaitToolEvents(harness, "call_code/1")).item;
      const secondStarted = (yield* awaitToolEvents(harness, "call_code/2")).item;
      yield* fake.emitAll(pi.toolEnd("call_code", "codemode", textResult("ok")), pi.settled());
      yield* turn1.awaitTerminal();

      yield* fake.emit(pi.agentStart);
      const offer = yield* Queue.take(offers);
      assert.equal(offer.delivery, "adapter_buffered");

      // call_code/1 finishes while pendingWake is buffered: it must settle immediately on turn 1.
      const before1 = afterEvents(harness);
      yield* fake.emit(pi.toolEnd("call_code/1", "subagent", textResult("done 1"), parent));
      assert.deepInclude((yield* awaitToolEvents(harness, "call_code/1", before1)).item, {
        status: "completed",
        runId: firstStarted.runId,
        providerTurnId: firstStarted.providerTurnId,
      });

      // Turn 2 adopts the wake; call_code/2 finishing during turn 2 must still settle on turn 1.
      yield* offer.dispatchIfCurrent!(Effect.void);
      const turn2 = yield* thread.startTurn("wake", CONTINUATION);
      const before2 = afterEvents(harness);
      yield* fake.emit(pi.toolEnd("call_code/2", "subagent", textResult("done 2"), parent));
      assert.deepInclude((yield* awaitToolEvents(harness, "call_code/2", before2)).item, {
        status: "completed",
        runId: secondStarted.runId,
        providerTurnId: secondStarted.providerTurnId,
      });

      yield* fake.emit(pi.settled());
      yield* turn2.awaitTerminal();
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
    }),
  );

  piTest(
    "keeps native and MCP images available to the shared asset reader with typed results",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* beginTurn(thread, fake);
      const image = {
        type: "image",
        mimeType: "image/png",
        data: Buffer.alloc(64 * 1024, 0x61).toString("base64"),
      };
      const note = "Read image file [image/png]";
      const content = [{ type: "text", text: note }, image];
      const structured = { count: 2, ready: true, paths: ["one.png", "two.png"] };
      const twoText = [
        { type: "text", text: "first" },
        { type: "text", text: "second" },
      ];
      const preview = { server: "t3-code", tool: "preview_snapshot" };
      const cases = [
        [
          "read",
          { content, structuredContent: { ...image, note } },
          { content },
          { path: "@/workspace/screens/shot.png" },
        ],
        [
          "image_generate",
          { content, structuredContent: structured },
          { content, structuredContent: structured },
        ],
        [
          "mcp__t3-code__preview_snapshot",
          {
            content,
            structuredContent: { content, structuredContent: { threadId: "child-thread" } },
            details: preview,
          },
          { content, structuredContent: { threadId: "child-thread" } },
        ],
        [
          "structured_tool",
          { content: [], structuredContent: [false, 2, null, { ready: true }] },
          { content: [], structuredContent: [false, 2, null, { ready: true }] },
        ],
        [
          "mcp__custom__extension",
          { content, structuredContent: { content: ["domain content"], ready: true } },
          { content, structuredContent: { content: ["domain content"], ready: true } },
        ],
        [
          "mcp__t3-code__preview_snapshot",
          { content: twoText, structuredContent: { content: twoText }, details: preview },
          { content: twoText },
        ],
      ] as const;
      for (const [index, [toolName, result, expected, args]] of cases.entries()) {
        for (const phase of ["update", "end"] as const) {
          const fresh = afterEvents(harness);
          yield* fake.emit({
            type: `tool_execution_${phase}`,
            toolCallId: `image-${index}`,
            toolName,
            ...(args === undefined ? {} : { args }),
            ...(phase === "end" ? { result } : { partialResult: result }),
            isError: false,
          });
          const item = yield* awaitItem(harness, "dynamic_tool", undefined, fresh);
          assert.equal(item.status, phase === "end" ? "completed" : "running");
          assert.deepEqual(item.output, expected);
          assert.deepEqual(
            toolOutputImages(item.output),
            expected.content.some((b) => b.type === "image")
              ? [{ mimeType: "image/png", data: image.data }]
              : [],
          );
          if (index === 0) {
            assert.equal(turnItemOutputText(item), note);
            assert.equal(item.viewedImagePath, "/workspace/screens/shot.png");
          }
          if (index === 5) assert.equal(turnItemOutputText(item), "first\nsecond");
          if (index === 2) {
            assert.deepEqual(compactDynamicToolOutput(item.output), { threadId: "child-thread" });
            assert.equal(JSON.stringify(item.output).split(image.data).length - 1, 1);
          }
        }
      }
    }),
  );

  piTest(
    "keeps large tool text readable, drops identical read mirrors, and bounds structured values",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* beginTurn(thread, fake);
      const text = "hello\nworld\n" + "🙂".repeat(40_000);
      const content = [{ type: "text", text }];
      const awaitRead = Effect.fn("PiTest.awaitRead")(function* (
        id: string,
        result: unknown,
        isError = false,
      ) {
        const fresh = afterEvents(harness);
        yield* fake.emit(pi.toolEnd(id, "read", result, { isError }));
        return yield* awaitItem(harness, "dynamic_tool", undefined, fresh);
      });
      const bounded = [
        text,
        { oversized: "x".repeat(128 * 1024) },
        Array.from({ length: 10_000 }, () => 1),
        Array.from({ length: 40 }).reduce<unknown>((nested) => ({ nested }), null),
      ];
      for (const [index, structuredContent] of bounded.entries()) {
        const item = yield* awaitRead(`structured-${index}`, { content, structuredContent }, true);
        assert.equal(item.status, "failed");
        assert.notProperty(item.output, "structuredContent");
        if (index === 0) {
          assert.equal(item.output, text);
          assert.equal(turnItemOutputText(item), text);
        } else {
          assert.equal(
            turnItemOutputText(item),
            `${text}\nStructured output omitted because it exceeds the stored result limit.`,
          );
          assert.deepEqual(Object.keys(item.output as object), ["content"]);
        }
      }
      const distinct = yield* awaitRead("distinct-metadata", {
        content,
        structuredContent: { path: "read.ts", ready: true },
      });
      assert.deepEqual(distinct.output, {
        content,
        structuredContent: { path: "read.ts", ready: true },
      });
      assert.equal(turnItemOutputText(distinct), text);

      const note = "Read image file [image/png]";
      const image = { type: "image", data: "AAAA", mimeType: "image/png" };
      const imageContent = [{ type: "text", text: note }, image];
      for (const structuredContent of [
        { ...image, note, width: 1200 },
        { ...image, note: "A distinct note" },
        { ...image, note, data: "AQID" },
      ]) {
        const item = yield* awaitRead("distinct-image-metadata", {
          content: imageContent,
          structuredContent,
        });
        assert.deepEqual(item.output, { content: imageContent, structuredContent });
        assert.equal(turnItemOutputText(item), JSON.stringify(structuredContent, null, 2));
      }
    }),
  );

  piTest(
    "delivers realistic MCP screenshots through the bridge, JSONL transport, and adapter",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* beginTurn(thread, fake);
      for (const size of [3.25 * 1024 * 1024, 10 * 1024 * 1024]) {
        const pixels = Buffer.alloc(size, 0x61);
        const content = [
          { type: "text", text: "Screenshot captured" },
          { type: "image", data: pixels.toString("base64"), mimeType: "image/png" },
        ];
        const metadata = { screenshot: { width: 1200, height: 800 }, ready: true };
        const bridge = yield* Effect.promise(() =>
          loadMcpBridge({ modern: true, result: { content, structuredContent: metadata } }),
        );
        const tool = bridge.tools.find((entry) => entry.name === "mcp__t3-code__preview_snapshot")!;
        const result = yield* Effect.promise(() => tool.execute("screenshot", {}));
        assert.deepEqual(result.structuredContent, { content, structuredContent: metadata });

        const fresh = afterEvents(harness);
        yield* fake.emit(pi.toolEnd("screenshot", tool.name, result), 64 * 1024);
        yield* fake.emit(pi.toolEnd("after-screenshot", "marker", textResult("after")));
        const item = yield* awaitItem(
          harness,
          "dynamic_tool",
          (t) => t.toolName === tool.name,
          fresh,
        );
        assert.equal(item.status, "completed");
        assert.deepEqual(item.output, { content, structuredContent: metadata });
        assert.equal(turnItemOutputText(item), JSON.stringify(metadata, null, 2));
        const img = toolOutputImages(item.output)[0];
        assert.equal(img?.mimeType, "image/png");
        assert.deepEqual(Buffer.from(img!.data!, "base64"), pixels);
        yield* awaitItem(harness, "dynamic_tool", (t) => t.toolName === "marker", fresh);
      }
    }),
  );

  piTest(
    "observes official subagent results without inventing child threads",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* beginTurn(thread, fake);
      const scout = (text: string, extra?: Record<string, unknown>) => ({
        agent: "scout",
        task: "map the repo",
        exitCode: 0,
        stderr: "",
        messages: [{ role: "assistant", content: [{ type: "text", text }] }],
        ...extra,
      });
      const single = (results: ReadonlyArray<unknown>) => ({
        details: { mode: "single", results },
      });
      yield* fake.emit(
        pi.toolUpdate(
          "call_sub",
          "subagent",
          textResult(
            "(running...)",
            single([scout("scanning files", { sessionFile: "/ignored/ext.jsonl" })]),
          ),
        ),
      );
      const running = yield* awaitSubagent(harness, (s) => s.status === "running");
      assert.deepInclude(running, {
        title: "scout",
        prompt: "map the repo",
        progress: "scanning files",
        childThreadId: null,
      });

      yield* fake.emit(
        pi.toolEnd(
          "call_sub",
          "subagent",
          textResult("done", single([scout("repo has one file", { stopReason: "stop" })])),
        ),
      );
      const doneCard = yield* awaitSubagent(harness, (s) => s.status === "completed");
      assert.deepInclude(doneCard, { result: "repo has one file", childThreadId: null });
      assert.isNull(
        (yield* awaitItem(harness, "subagent", (i) => i.status === "completed")).childThreadId,
      );
    }),
  );

  piTest(
    "fails a subagent whose launch the provider refuses",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* beginTurn(thread, fake);
      const providerError =
        '403 {"type":"error","error":{"type":"permission_error","message":"Key limit exceeded (total limit)."}}';
      const args = { agent: "main-reviewer", async: false, task: "Reply with the word ready." };
      const member = {
        index: 0,
        agent: "main-reviewer",
        task: args.task,
        model: "openrouter/anthropic/claude-opus-5.5:high",
      };
      const update = (text: string, extra: Record<string, unknown>) =>
        pi.toolUpdate(
          "tool_subagent_refused",
          "subagent",
          textResult(text, {
            details: { mode: "single", context: "fresh", results: [{ ...member, ...extra }] },
          }),
          { args },
        );
      yield* fake.emit(update("(running...)", { exitCode: 0 }));
      const running = yield* awaitSubagent(harness, (s) => s.status === "running");

      // The member's last update carries the error without `finished`; the thrown end has empty details.
      const toolError = `Run fan-out: 1/64 used, 63 remaining\n${providerError}`;
      yield* fake.emitAll(
        update(providerError, { exitCode: 1, error: providerError }),
        pi.toolEnd("tool_subagent_refused", "subagent", textResult(toolError, { details: {} }), {
          isError: true,
          durationMs: 871,
        }),
      );
      const failed = yield* awaitSubagent(harness, (s) => s.status !== "running");
      assert.deepInclude(failed, {
        id: running.id,
        title: "main-reviewer",
        status: "failed",
        result: toolError,
      });
      assert.isNotNull(failed.completedAt);
      assert.deepInclude(yield* awaitItem(harness, "subagent", (i) => i.status !== "running"), {
        status: "failed",
        result: toolError,
      });
    }),
  );

  const emitAsyncWidget = (fake: FakePi, id: string, runs: ReadonlyArray<unknown>) =>
    fake.emit({
      type: "extension_ui_request",
      id,
      method: "setWidget",
      widgetKey: "subagent-async",
      widgetLines: [
        `PI_SUBAGENT_ASYNC_JSON:${JSON.stringify({ kind: "pi-subagents.async-status-snapshot", version: 1, generatedAt: 2_000, runs })}`,
      ],
    });

  piTest(
    "shows the members of an async pi-subagents workflow as running subagents",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const providerThread = thread.currentProviderThread();
      yield* beginTurn(thread, fake);
      const step = (id: string, state: string) => ({
        id,
        kind: "step",
        label: id,
        state,
        startedAt: 1_000,
        updatedAt: 2_000,
        activity: { currentTool: "bash", turnCount: 1, toolCount: 1 },
        agent: "scout",
        model: "anthropic/claude-haiku-5-5",
      });
      const emitWorkflow = (state: string, alpha: string, beta: string) =>
        emitAsyncWidget(fake, `widget-${state}`, [
          {
            id: "wf-1",
            kind: "workflow",
            label: "scout, scout",
            state,
            startedAt: 1_000,
            updatedAt: 2_000,
            children: [step("alpha", alpha), step("beta", beta)],
          },
        ]);
      const collectAfter = Effect.fn("PiTest.collectAsyncWorkflow")(function* (
        marker: string,
        from: number,
      ) {
        yield* fake.emit(pi.toolEnd(marker, marker, textResult("after")));
        yield* awaitItem(harness, "dynamic_tool", (t) => t.toolName === marker);
        const statuses = new Map<string, string>();
        const pending: Array<boolean> = [];
        for (const event of harness.events().slice(from)) {
          if (event.type === "background_work.updated") pending.push(event.pending);
          else if (event.type === "subagent.updated")
            statuses.set(event.subagent.id, event.subagent.status);
        }
        return { statuses: [...statuses.values()].toSorted(), pending };
      });
      const hasBg = (t = providerThread, includeSubagents = true) =>
        harness.session.hasPendingBackgroundWorkForThread!(
          t,
          includeSubagents ? { includeSubagents: true } : undefined,
        );

      const startIdx = harness.events().length;
      // The launch snapshot precedes the tool result that names the run.
      yield* emitWorkflow("running", "running", "running");
      const wfDetails = {
        mode: "workflow",
        runId: "wf-1",
        asyncId: "wf-1",
        results: [],
        workflowChildren: {
          version: 1,
          parentToolCallId: "call_wf",
          workflowRunId: "wf-1",
          inventoryComplete: false,
          workflowState: "running",
          children: [],
        },
      };
      yield* fake.emit(
        pi.toolEnd(
          "call_wf",
          "subagent",
          textResult("Async workflow started: wf-1", { details: wfDetails }),
        ),
      );
      assert.deepEqual(yield* collectAfter("marker-1", startIdx), {
        statuses: ["running", "running"],
        pending: [true],
      });

      const other = { ...providerThread, id: ProviderThreadId.make("other-provider-thread") };
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);
      assert.isTrue(yield* hasBg(providerThread, true));
      assert.isFalse(yield* hasBg(other, true));
      assert.isFalse(yield* hasBg(providerThread, false));

      const beforeSettle = harness.events().length;
      // pi-subagents can mark the run settled one snapshot before the member that ran last.
      yield* emitWorkflow("failed", "running", "failed");
      yield* fake.emit(pi.toolEnd("marker-mid", "marker-mid", textResult("after")));
      yield* awaitItem(harness, "dynamic_tool", (t) => t.toolName === "marker-mid");
      assert.isTrue(yield* hasBg(providerThread, true));
      yield* emitWorkflow("failed", "complete", "failed");
      assert.deepEqual(yield* collectAfter("marker-2", beforeSettle), {
        statuses: ["completed", "failed"],
        pending: [false],
      });
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
      assert.isFalse(yield* hasBg(providerThread, true));
    }),
  );

  const settleAsyncRunAfterTurn = Effect.fn("PiTest.settleAsyncRunAfterTurn")(function* (
    withOffers = false,
  ) {
    const opened = yield* openPi({ withOffers });
    const turn = yield* beginTurn(opened.thread, opened.fake);
    const emitRun = (state: string) =>
      emitAsyncWidget(opened.fake, `widget-${state}`, [
        {
          id: "run-1",
          kind: "single",
          state,
          children: [{ id: "step-1", kind: "step", state, agent: "delegate" }],
        },
      ]);
    yield* emitRun("running");
    yield* opened.fake.emit(
      pi.toolEnd(
        "call_async",
        "subagent",
        textResult("Async run started: run-1", { details: { asyncId: "run-1", results: [] } }),
      ),
    );
    assert.isTrue((yield* opened.harness.awaitEventOf("background_work.updated")).pending);
    yield* opened.fake.emitAll(pi.agentEnd(), pi.settled());
    yield* turn.awaitTerminal();
    yield* emitRun("complete");
    return opened;
  });

  piTest(
    "keeps an idle session's settled async run pending until Pi's completion wake",
    Effect.gen(function* () {
      const { fake, harness, offers } = yield* settleAsyncRunAfterTurn(true);
      const fresh = afterEvents(harness);
      yield* fake.emit(pi.agentStart);
      const offer = yield* Queue.take(offers);
      const next = yield* harness.awaitMatchingEvent(
        (e) =>
          fresh(e) &&
          (e.type === "background_work.updated" ||
            (e.type === "provider_session.updated" && e.providerSession.status === "running")),
      );
      assert.equal(next.type, "provider_session.updated", "released before the wake started");
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);
      const beforeDispatch = afterEvents(harness);
      yield* offer.dispatchIfCurrent!(Effect.void);
      assert.isFalse(
        (yield* harness.awaitEventOf("background_work.updated", beforeDispatch)).pending,
      );
    }),
  );

  piTest(
    "releases a settled async run when Pi never wakes the idle session",
    Effect.gen(function* () {
      const { fake, harness } = yield* settleAsyncRunAfterTurn(false);
      yield* fake.emit(pi.status("barrier", "done", "status-barrier"));
      yield* harness.awaitEventOf("provider_session.updated", (e) =>
        (e.providerSession.extensionStatuses ?? []).some((s) => s.key === "barrier"),
      );
      assert.isTrue(yield* harness.session.hasPendingBackgroundWork!);
      const beforeAdjust = afterEvents(harness);
      yield* TestClock.adjust(Duration.seconds(5));
      assert.isFalse(
        (yield* harness.awaitEventOf("background_work.updated", beforeAdjust)).pending,
      );
      assert.isFalse(yield* harness.session.hasPendingBackgroundWork!);
    }),
  );

  piTest(
    "persists edit patches and write content on file change items",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* beginTurn(thread, fake);
      const patch = "--- @a.ts\n+++ @a.ts\n@@ -1 +1 @@\n-old\n+new\n";
      const fc = (fileName: string, status: string) =>
        awaitItem(harness, "file_change", (i) => i.fileName === fileName && i.status === status);
      yield* fake.emitAll(
        pi.toolStart("call_edit", "edit", {
          path: "@a.ts",
          edits: [{ oldText: "old", newText: "new" }],
        }),
        pi.toolEnd(
          "call_edit",
          "edit",
          textResult("Successfully replaced 1 block(s) in @a.ts.", {
            details: { diff: "-1 old\n+1 new", patch, firstChangedLine: 1 },
          }),
        ),
        pi.toolStart("call_write", "write", { path: "@@b.ts", content: "export {};\n" }),
        pi.toolEnd("call_write", "write", textResult("Successfully wrote to @@b.ts")),
        pi.toolStart("call_edit_failed", "edit", {
          path: "c.ts",
          edits: [{ oldText: "missing", newText: "new" }],
        }),
        pi.toolEnd("call_edit_failed", "edit", textResult("Could not find the text in c.ts."), {
          isError: true,
        }),
      );
      assert.equal(
        (yield* fc("a.ts", "completed")).diffStr,
        "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n",
      );
      assert.equal((yield* fc("@b.ts", "completed")).newStr, "export {};\n");
      assert.equal((yield* fc("c.ts", "failed")).diffStr, "Could not find the text in c.ts.");
    }),
  );

  piTest(
    "follows an extension rewind",
    Effect.gen(function* () {
      const root = { type: "model_change", id: "root", parentId: null };
      const pair = (u: string, a: string, p: string) => [
        {
          type: "message",
          id: u,
          parentId: p,
          message: { role: "user", content: [{ type: "text", text: u }] },
        },
        { type: "message", id: a, parentId: u, message: { role: "assistant", content: [] } },
      ];
      const { fake, harness, thread } = yield* openPi({
        setup: (f) => f.queueEntries({ entries: [root], leafId: "root" }),
      });
      const settle = Effect.fn("PiTest.settleRewindTurn")(function* (
        text: string,
        ...listings: ReadonlyArray<unknown>
      ) {
        const fresh = afterEvents(harness);
        const turn = yield* thread.startTurn(text);
        yield* fake.takeRequest("prompt");
        for (const listing of listings) fake.queueEntries(listing);
        yield* fake.emit(pi.promptAck());
        if (!text.startsWith("/")) yield* fake.emitAll(pi.agentStart, pi.settled());
        const turnEv = yield* harness.awaitEventOf(
          "provider_turn.updated",
          (e) => fresh(e) && e.providerTurn.status === "completed",
        );
        const threadEv = yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => fresh(e) && e.providerThread.status === "idle",
        );
        yield* turn.awaitTerminal();
        return {
          turnRef: turnEv.providerTurn.nativeTurnRef,
          head: threadEv.providerThread.nativeConversationHeadRef?.nativeId,
          retained: threadEv.retainedNativeTurnIds,
        };
      });

      yield* settle("prompt A", { entries: pair("uA", "aA", "root"), leafId: "aA" });
      const promptB = yield* settle("prompt B", { entries: pair("uB", "aB", "aA"), leafId: "aB" });
      assert.equal(promptB.turnRef?.nativeId, "uB");
      assert.isUndefined(promptB.retained);

      const rewind = yield* settle(
        "/rewind",
        { entries: [], leafId: "aA" },
        { entries: [root, ...pair("uA", "aA", "root"), ...pair("uB", "aB", "aA")], leafId: "aA" },
      );
      assert.deepEqual(rewind, { turnRef: null, head: "aA", retained: ["uA"] });

      const promptC = yield* settle("prompt C", {
        entries: [...pair("uB", "aB", "aA"), ...pair("uC", "aC", "aA")],
        leafId: "aC",
      });
      assert.deepEqual(promptC.turnRef, piRef("uC"));
      assert.isUndefined(promptC.retained);
    }),
  );

  piEach(
    [{ listed: true }, { listed: false }],
    "[#65641] holds pending context back only from a grouped command Pi lists: $listed",
    ({ listed }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi({
          override: (request, response) =>
            Effect.succeed(
              request["type"] === "get_commands"
                ? {
                    ...response,
                    data: { commands: listed ? [{ name: "git/hello", source: "extension" }] : [] },
                  }
                : response,
            ),
        });
        const { thread, harness } = yield* openPi({ fake });
        const steps: Array<string> = [];
        const text = "Earlier history\n\nUser message:\n/git/hello WORLD";
        yield* thread.startTurn(text, {
          onPromptOffer: Effect.sync(() => void steps.push("context")),
          bareCommand: {
            text: "/git/hello WORLD",
            onSend: Effect.sync(() => void steps.push("bare")),
          },
        });
        const prompt = yield* fake.takeRequest("prompt");
        assert.equal(prompt["message"], listed ? "/git/hello WORLD" : text);
        assert.deepEqual(steps, [listed ? "bare" : "context"]);
        assert.equal(
          harness.eventsOf("provider_turn.updated").at(-1)?.providerTurn.contextDeferred,
          listed ? true : undefined,
        );
      }),
  );

  piTest(
    "reapplies the selection after an extension changes it natively",
    Effect.gen(function* () {
      const selection = sel("anthropic/model-a", [{ id: "thinking", value: "high" }]);
      const { fake, thread } = yield* openPi({ modelSelection: selection });
      const first = yield* beginTurn(thread, fake, "/preset fast", { modelSelection: selection });
      fake.changeNatively({ model: "openai/model-b", thinking: "minimal" });
      yield* fake.emit(pi.settled());
      yield* first.awaitTerminal();

      yield* thread.startTurn("Next", { modelSelection: selection });
      yield* fake.takeRequest("prompt");
      assert.deepEqual(fake.promptModels, ["anthropic/model-a", "anthropic/model-a"]);
      assert.deepEqual(fake.promptThinkingLevels, ["high", "high"]);
      assert.lengthOf(fake.requestsOf("set_model"), 2);
    }),
  );

  piTest(
    "reports cached input as a share of input in live and completed token usage",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi({
        setup: (f) =>
          f.queueState({
            sessionFile: FAKE_SESSION_FILE,
            model: { provider: "anthropic", id: "large", contextWindow: 1_000_000 },
          }),
      });
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      // Pi's message usage counts uncached input, cache reads and cache writes separately.
      fake.queueStats({
        tokens: {
          input: 1_206,
          cacheRead: 90_202,
          cacheWrite: 60_622,
          output: 250,
          total: 152_280,
        },
        contextUsage: { tokens: 50_791, contextWindow: 1_000_000 },
      });
      yield* fake.emitAll(pi.promptAck(), pi.agentStart, pi.assistantStart, {
        type: "message_update",
        usage: {
          input: 6,
          cacheRead: 40_101,
          cacheWrite: 10_561,
          output: 123,
          totalTokens: 50_791,
        },
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" },
      });
      const live = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.tokenUsage !== undefined,
      );
      assert.deepInclude(live.providerTurn.tokenUsage, {
        inputTokens: 50_668,
        cachedInputTokens: 40_101,
      });

      yield* fake.emit(pi.settled());
      const completed = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.status === "completed",
      );
      assert.deepInclude(completed.providerTurn.tokenUsage, {
        inputTokens: 50_668,
        cachedInputTokens: 40_101,
      });
    }),
  );

  piTest(
    "reports context usage after each finished message while the turn is still running",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi({
        setup: (f) =>
          f.queueState({
            sessionFile: FAKE_SESSION_FILE,
            model: { provider: "openai", id: "large", contextWindow: 400_000 },
          }),
      });
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emitAll(
        pi.promptAck(),
        pi.agentStart,
        pi.assistantStart,
        {
          type: "message_update",
          usage: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, totalTokens: 0 },
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "ok" },
        },
        {
          type: "message_end",
          message: {
            role: "assistant",
            content: [],
            stopReason: "toolUse",
            usage: { input: 1_800, cacheRead: 0, cacheWrite: 0, output: 8, totalTokens: 1_808 },
          },
        },
        pi.agentEnd(),
        pi.settled(),
      );
      const first = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.tokenUsage !== undefined || e.providerTurn.status === "completed",
      );
      assert.equal(first.providerTurn.status, "running");
      assert.deepInclude(first.providerTurn.tokenUsage, {
        usedTokens: 1_808,
        maxTokens: 400_000,
      });
    }),
  );

  piTest(
    "records turnTokenUsage summed over every assistant message of the turn",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const assistantEnd = (usage: Record<string, number>) => ({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          model: "claude-haiku-4-5",
          content: [],
          usage,
        },
      });
      // A tool call then the answer: two model requests in one turn.
      yield* fake.emitAll(
        pi.promptAck(),
        pi.agentStart,
        pi.assistantStart,
        assistantEnd({ input: 10, cacheRead: 0, cacheWrite: 41_825, output: 130 }),
        pi.assistantStart,
        assistantEnd({ input: 8, cacheRead: 41_825, cacheWrite: 173, output: 46 }),
        pi.agentEnd(),
        pi.settled(),
      );
      const completed = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.status === "completed",
      );
      assert.deepInclude(completed.providerTurn.turnTokenUsage, {
        usageScope: "main_agent",
        usageStatus: "complete",
        inputTokens: 83_841,
        cachedInputTokens: 41_825,
        cacheCreationTokens: 41_998,
        outputTokens: 176,
      });
    }),
  );

  piEach(
    [false, true],
    "does not publish a whitespace-only text block (completes after a stream flush: %s)",
    (outlivesFlush) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi();
        const turn = yield* thread.startTurn("Hello pi");
        yield* fake.takeRequest("prompt");
        yield* fake.emitAll(
          pi.promptAck(),
          pi.agentStart,
          pi.assistantStart,
          {
            type: "message_update",
            assistantMessageEvent: { type: "text_start", contentIndex: 0 },
          },
          pi.textDelta("\n\n"),
        );
        if (outlivesFlush) yield* TestClock.adjust(Duration.millis(120));
        yield* fake.emitAll(
          pi.textEnd("\n\n"),
          pi.assistantEnd(),
          pi.assistantStart,
          pi.textEnd("Answer"),
          pi.assistantEnd(),
          pi.settled(),
        );
        yield* turn.awaitTerminal();
        assert.equal(harness.eventsOf("message.updated")[0]?.message.text, "Answer");
      }),
  );

  piTest(
    "publishes a streamed block's running node once and each message before its turn item",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const update = (type: string, contentIndex: number, extra: Record<string, string>) => ({
        type: "message_update",
        assistantMessageEvent: { type, contentIndex, ...extra },
      });
      // The status shows that Pi's chunk was read before the clock passes the flush.
      const flushAfter = Effect.fn("PiTest.flushAfter")(function* (
        key: string,
        record: Record<string, unknown>,
      ) {
        yield* fake.emitAll(record, pi.status(key, "done", key));
        yield* harness.awaitEventOf("provider_session.updated", (e) =>
          (e.providerSession.extensionStatuses ?? []).some((s) => s.key === key),
        );
        yield* TestClock.adjust(Duration.millis(60));
      });
      yield* fake.emitAll(pi.promptAck(), pi.agentStart, pi.assistantStart);
      yield* flushAfter("a", update("thinking_delta", 0, { delta: "Let me " }));
      yield* flushAfter("b", update("thinking_delta", 0, { delta: "think" }));
      yield* fake.emit(update("thinking_end", 0, { thinking: "Let me think" }));
      yield* flushAfter("c", update("text_delta", 1, { delta: "Hel" }));
      yield* flushAfter("d", update("text_delta", 1, { delta: "lo" }));
      yield* fake.emitAll(
        update("text_end", 1, { content: "Hello" }),
        pi.assistantEnd(),
        pi.settled(),
      );
      yield* turn.awaitTerminal();

      assert.deepEqual(
        harness.events().flatMap((e) => {
          if (e.type === "message.updated") return [`message: ${e.message.text}`];
          if (e.type === "node.updated") {
            return e.node.kind === "reasoning" || e.node.kind === "assistant_message"
              ? [`${e.node.kind} node ${e.node.status}`]
              : [];
          }
          return e.type === "turn_item.updated" &&
            (e.turnItem.type === "reasoning" || e.turnItem.type === "assistant_message")
            ? [`${e.turnItem.type} item: ${e.turnItem.text}`]
            : [];
        }),
        [
          "reasoning node running",
          "reasoning item: Let me ",
          "reasoning item: Let me think",
          "reasoning node completed",
          "reasoning item: Let me think",
          "assistant_message node running",
          "message: Hel",
          "assistant_message item: Hel",
          "message: Hello",
          "assistant_message item: Hello",
          "assistant_message node completed",
          "message: Hello",
          "assistant_message item: Hello",
        ],
      );
    }),
  );

  piTest(
    "keeps a short sentence above the command it introduces",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emitAll(
        pi.promptAck(),
        pi.agentStart,
        pi.assistantStart,
        pi.textDelta("Let me check."),
        {
          type: "message_update",
          assistantMessageEvent: {
            type: "toolcall_start",
            contentIndex: 1,
            id: "call_1",
            toolName: "bash",
          },
        },
      );
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "command_execution",
      );
      assert.deepEqual(
        harness.eventsOf("turn_item.updated").map((e) => e.turnItem.type),
        ["assistant_message", "command_execution"],
      );
    }),
  );

  piTest(
    "hands over the rest of a partly shown sentence before the command it introduces",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emitAll(
        pi.promptAck(),
        pi.agentStart,
        pi.assistantStart,
        pi.textDelta("I'll run "),
        pi.status("read", "done", "read"),
      );
      // The status shows that Pi's chunk was read before the clock passes the flush.
      yield* harness.awaitEventOf("provider_session.updated", (e) =>
        (e.providerSession.extensionStatuses ?? []).some((s) => s.key === "read"),
      );
      yield* TestClock.adjust(Duration.millis(60));
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message",
      );
      yield* fake.emitAll(pi.textDelta("the tests."), {
        type: "message_update",
        assistantMessageEvent: {
          type: "toolcall_start",
          contentIndex: 1,
          id: "call_1",
          toolName: "bash",
        },
      });
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "command_execution",
      );
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .map((e) =>
            e.turnItem.type === "assistant_message" ? e.turnItem.text : e.turnItem.type,
          ),
        ["I'll run ", "I'll run the tests.", "command_execution"],
      );
    }),
  );

  piTest(
    "does not reconcile a replacement session tree as a native rewind",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi({
        setup: (f) =>
          f.queueEntries({
            entries: [{ type: "model_change", id: "old-leaf", parentId: null }],
            leafId: "old-leaf",
          }),
      });
      const finish = Effect.fn("PiTest.finishReplacementTurn")(function* (listing: unknown) {
        fake.queueEntries(listing);
        const fresh = afterEvents(harness);
        const turn = yield* thread.startTurn("Hello pi");
        yield* fake.takeRequest("prompt");
        yield* fake.emitAll(pi.promptAck(), pi.agentStart, pi.settled());
        const update = yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => fresh(e) && e.providerThread.status === "idle",
        );
        yield* turn.awaitTerminal();
        assert.isUndefined(update.retainedNativeTurnIds);
      });
      yield* finish({ entries: [] });
      yield* finish({
        entries: [
          {
            type: "message",
            id: "new-user",
            parentId: null,
            message: { role: "user", content: [] },
          },
        ],
        leafId: "new-user",
      });
    }),
  );

  piTest(
    "rolls back past empty turns and turns whose start entry was never captured",
    Effect.gen(function* () {
      const { fake, thread } = yield* openPi();
      const id = thread.currentProviderThread().id;
      const t = (ordinal: number, entryId: string | null) =>
        piTurn(id, ordinal, entryId === null ? null : piRef(entryId));
      const rollBackToFirst = (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) =>
        thread.rollback(turnCheckpoint(turns[0]!), turns);
      const forkedEntries = () => fake.requestsOf("fork").map((r) => r.entryId);

      yield* rollBackToFirst([t(1, "u1"), t(2, null)]);
      assert.deepEqual(forkedEntries(), []);
      yield* rollBackToFirst([t(1, "u1"), t(2, null), t(3, "u3")]);
      assert.deepEqual(forkedEntries(), ["u3"]);

      fake.queueEntries(UNCAPTURED_TREE);
      assert.equal(
        (yield* rollBackToFirst(uncapturedTurns(id, { startedAt: 60, completedAt: 100 })).pipe(
          Effect.result,
        ))._tag,
        "Failure",
      );
      fake.queueEntries({ entries: TURN_ONE_ENTRIES, leafId: "a1b" });
      assert.equal(
        (yield* rollBackToFirst(uncapturedTurns(id)).pipe(Effect.result))._tag,
        "Failure",
      );
      assert.deepEqual(forkedEntries(), ["u3"]);

      // An adopted wake precedes its T3 turn, but follows turn 1 and its steer.
      fake.queueEntries(UNCAPTURED_TREE);
      yield* rollBackToFirst(uncapturedTurns(id));
      assert.deepEqual(forkedEntries(), ["u3", "u2"]);
    }),
  );

  // Basic handoff/retry/inherited rollback scenarios live in rollback.test.ts; keep unique edge cases here.
  piEach(
    [
      "adopted prompt",
      "label before the discarded prompt",
      "conflicting prior fork",
      "dangling checkpoint parent",
      "different branch attached after recovery",
    ] as const,
    "restores a legacy checkpoint after a %s",
    (scenario) =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        const [original, switched, priorFork] = [
          `${dir}/z-original.jsonl`,
          `${dir}/current.jsonl`,
          `${dir}/fork.jsonl`,
        ];
        const retained = TURN_ONE_ENTRIES;
        const labelled = scenario === "label before the discarded prompt";
        const conflicting = scenario === "conflicting prior fork";
        const changedBranch = scenario === "different branch attached after recovery";
        const handoff = sessionMessage(
          "u3",
          scenario === "dangling checkpoint parent" ? "a1b" : null,
          "user",
          180,
        );
        const extra = sessionMessage("other", "a1b", "assistant", 45);
        const discarded = sessionMessage("discarded", labelled ? "label" : "a1b", "user", 160);
        const label = {
          type: "label",
          id: "label",
          parentId: "a1b",
          targetId: "a1",
          label: "keep",
        };
        const tree = yield* makeSessionTreeFake({
          initialFile: switched,
          forkFile: priorFork,
          persistFork: true,
          leafIdFor: (file, entries) =>
            changedBranch && file === original ? "other" : (entries.at(-1)?.id ?? null),
          initialSessions: [
            [
              original,
              changedBranch
                ? [...retained, extra, discarded]
                : labelled
                  ? [...retained, label, discarded]
                  : retained,
            ],
            [
              switched,
              scenario === "dangling checkpoint parent"
                ? [...retained.slice(1), handoff]
                : [handoff],
            ],
            ...(conflicting ? ([[priorFork, [...retained, extra]]] as const) : []),
          ],
        });
        const { harness, thread } = yield* openPi({ fake: tree.fake });
        const providerThread = thread.currentProviderThread();
        const [first, next] = uncapturedTurns(providerThread.id);
        const target = { ...first!, startedAt: at(scenario === "adopted prompt" ? 20 : 0) };
        const boundary: OrchestrationV2ProviderTurn = {
          ...next!,
          nativeTurnRef: piRef("u3"),
          nativeThreadRef: piRef(switched),
        };
        const rewind = harness.session.rollbackThread({
          providerThread: { ...providerThread, createdAt: at(0) },
          target: turnCheckpoint(target, "legacy-checkpoint"),
          providerThreadTurns: [target, boundary],
        });
        const reqs = () => tree.sessionRequests.map(({ type, value }) => ({ type, value }));
        if (conflicting || changedBranch) {
          assert.equal((yield* rewind.pipe(Effect.result))._tag, "Failure");
          assert.deepEqual(
            reqs(),
            changedBranch ? [{ type: "switch_session", value: original }] : [],
          );
          return;
        }
        const expected = labelled ? priorFork : original;
        const expectedReqs = [
          { type: "switch_session" as const, value: original },
          ...(labelled ? [{ type: "fork" as const, value: "discarded" }] : []),
        ];
        const assertRestored = ({ providerThread: r }: Effect.Success<typeof rewind>) => {
          assert.equal(r.nativeThreadRef?.nativeId, expected);
          assert.equal(r.nativeConversationHeadRef?.nativeId, labelled ? "label-copy" : "a1b");
          assert.equal(tree.liveFile(), expected);
          assert.deepEqual(
            tree.sessions.get(tree.liveFile())?.filter(({ type }) => type !== "label"),
            retained,
          );
        };
        assertRestored(yield* rewind);
        assert.deepEqual(reqs(), expectedReqs);
        if (labelled) {
          assertRestored(yield* rewind);
          assert.deepEqual(reqs(), expectedReqs);
        }
      }),
  );

  piEach(
    [
      ["strong", 2, "command", false, true],
      ["strong", 2, "prompt", true, true],
      ["command", 2, "prompt", false, false],
      ["weak", 2, "prompt", false, false],
      ["command", 1, "prompt", false, false],
      ["weak", 1, "prompt", true, true],
    ] as const,
    "restores the Pi checkpoint after a session round trip %j",
    ([checkpoint, ordinal, handoff, returnedPrompt, discarded]) =>
      Effect.gen(function* () {
        const { fake, thread } = yield* openPi();
        const providerThread = thread.currentProviderThread();
        const sessionFile = providerThread.nativeThreadRef!.nativeId!;
        const forkFile = "/fake/rewound.jsonl";
        const mk = (
          ord: number,
          ref: OrchestrationV2ProviderTurn["nativeTurnRef"],
          file = sessionFile,
        ) =>
          piTurn(providerThread.id, ord, ref, {
            nativeThreadRef: piRef(file),
            startedAt: at(ord * 50 - 50),
            completedAt: at(ord * 50),
          });
        const target = mk(
          ordinal,
          checkpoint === "strong"
            ? piRef("u2")
            : checkpoint === "weak"
              ? piRef("uncaptured", "weak")
              : null,
        );
        const retained =
          ordinal === 1 || checkpoint === "command"
            ? TURN_ONE_ENTRIES
            : [
                ...TURN_ONE_ENTRIES,
                sessionMessage("u2", "a1b", "user", 60),
                sessionMessage("a2", "u2", "assistant", 80),
              ];
        const head = retained.at(-1)!.id;
        const discardedEntries = discarded
          ? [
              sessionMessage("discarded", head, "user", 110),
              sessionMessage("discarded-answer", "discarded", "assistant", 120),
            ]
          : [];
        fake.setSessionEntries(
          [
            ...retained,
            ...discardedEntries,
            ...(returnedPrompt ? [sessionMessage("u5", "discarded-answer", "user", 210)] : []),
          ],
          forkFile,
        );
        const restored = yield* thread.rollback(turnCheckpoint(target), [
          ...(ordinal === 2 ? [mk(1, piRef("u1"))] : []),
          target,
          mk(ordinal + 1, handoff === "prompt" ? piRef("away") : null, "/fake/other.jsonl"),
          mk(ordinal + 2, null, "/fake/clone.jsonl"),
          mk(ordinal + 3, null),
          ...(returnedPrompt ? [mk(ordinal + 4, piRef("u5"))] : []),
        ]);
        assert.isEmpty(fake.requestsOf("switch_session"));
        assert.deepEqual(
          fake.requestsOf("fork").map((r) => r.entryId),
          discarded ? ["discarded"] : [],
        );
        assert.equal(
          restored.providerThread.nativeThreadRef?.nativeId,
          discarded ? forkFile : sessionFile,
        );
        assert.equal(restored.providerThread.nativeConversationHeadRef?.nativeId, head);
      }),
  );

  piTest(
    "rolls back a persisted thread on a fresh runtime after its session was released",
    Effect.gen(function* () {
      const providerThread = (yield* openPi()).thread.currentProviderThread();
      const sessionFile = providerThread.nativeThreadRef!.nativeId!;
      const turns = [
        piTurn(providerThread.id, 1, piRef("u1")),
        piTurn(providerThread.id, 2, piRef("u2")),
      ];

      // Rollback opens the session the way CheckpointRollbackService does, without resumeThread.
      const { fake, harness } = yield* openPiSession({
        initialNativeThreadId: sessionFile,
        setup: (f) => {
          f.queueState({ sessionFile });
          f.queueState({ sessionFile: "/fake/rolled-back-session.jsonl" });
        },
      });
      const restored = yield* harness.session.rollbackThread({
        providerThread,
        target: turnCheckpoint(turns[0]!),
        providerThreadTurns: turns,
      });
      const args = fake.lastSpawn().args;
      assert.equal(args[args.indexOf("--session") + 1], sessionFile);
      assert.isEmpty(fake.requestsOf("switch_session"));
      assert.equal(fake.requestsOf("fork")[0]?.entryId, "u2");
      assert.equal(
        restored.providerThread.nativeThreadRef?.nativeId,
        "/fake/rolled-back-session.jsonl",
      );
    }),
  );

  piEach(
    [
      { text: "/command-only", data: undefined },
      { text: "Plain handled input", data: { disposition: "handled" } },
    ],
    "settles consumed input after its ack: $text",
    ({ text, data }) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi();
        fake.deferNextLifecycle("prompt");
        const turn = yield* thread.startTurn(text);
        yield* fake.takeRequest("prompt");
        for (const notifyType of ["info", "warning", "error", undefined, "unknown"] as const) {
          const fresh = afterEvents(harness);
          yield* fake.emit(
            pi.notify("Command finished\nwith details", {
              id: "ui-cmd",
              ...(notifyType === undefined ? {} : { notifyType }),
            }),
          );
          const notice = yield* harness.awaitMatchingEvent(
            (e) =>
              fresh(e) &&
              ((e.type === "turn_item.updated" && e.turnItem.type === "system_notice") ||
                e.type === "turn.terminal"),
          );
          assert.isTrue(
            notice.type === "turn_item.updated" &&
              notice.turnItem.type === "system_notice" &&
              notice.turnItem.status === "completed" &&
              notice.turnItem.level ===
                (notifyType === "warning" || notifyType === "error" ? notifyType : "info") &&
              notice.turnItem.message === "Command finished\nwith details",
          );
        }
        assert.equal(harness.session.providerSession.status, "running");
        yield* fake.emit(pi.promptAck(data === undefined ? undefined : { data }));
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
      }),
  );

  piTest(
    "keeps the safe exit hint on a failed turn without exposing extension output",
    Effect.gen(function* () {
      const fake = yield* makeFakePi();
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const stderr = new TextEncoder().encode(
        "Error: This extension ctx is stale after session replacement.\nAPI_KEY=super-secret\n",
      );
      const spawner = ChildProcessSpawner.make((cmd) =>
        fake.spawner.spawn(cmd).pipe(
          Effect.map((child) =>
            ChildProcessSpawner.makeHandle({
              ...child,
              exitCode: Deferred.await(exited),
              stderr: Stream.fromEffect(Deferred.await(exited).pipe(Effect.as(stderr))),
            }),
          ),
        ),
      );
      const { thread } = yield* openPi({ fake, spawner });
      const turn = yield* beginTurn(thread, fake);
      yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1));
      yield* fake.closeStdout;
      const failed = yield* turn.awaitTerminal();
      assert.equal(failed.status, "failed");
      assert.include(failed.failure?.message ?? "", "Pi extension");
      assert.notInclude(failed.failure?.message ?? "", "super-secret");
    }),
  );

  piTest(
    "does not report an unread steer as delivered when Pi exits",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);
      fake.setStreaming(true);
      const messageId = yield* turn.steer("Queued behind a tool");
      yield* harness.awaitEventOf("steer.updated", (event) => event.status === "pending");
      yield* fake.closeStdout;
      assert.equal((yield* turn.awaitTerminal()).status, "failed");
      assert.deepInclude(
        yield* harness.awaitEventOf("steer.updated", (event) => event.status !== "pending"),
        { messageId, status: "cancelled" },
      );
    }),
  );

  piTest(
    "shows displayable extension custom messages in-turn and late notifications after settlement",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake, "Run");
      const firstTurnId = (yield* turn.awaitStarted()).id;
      // Pi's live record for pi.sendMessage({ display: true }) carries no id.
      yield* fake.emitAll(
        {
          type: "message_end",
          message: {
            role: "custom",
            customType: "probe-in-turn",
            content: "Turn summary",
            display: true,
            timestamp: 1796974417674,
          },
        },
        pi.agentEnd(),
        pi.settled(),
      );
      yield* turn.awaitTerminal();
      const custom = harness.turnItems(turn).find((item) => item.type === "system_notice");
      assert.isTrue(
        custom?.type === "system_notice" &&
          custom.message.includes("Turn summary") &&
          custom.level === "info",
      );

      // An agent_end handler that awaited IO before notifying; events are handled in order.
      const fresh = afterEvents(harness);
      yield* fake.emitAll(
        pi.notify("Late notice", { id: "ui-late", notifyType: "warning" }),
        pi.status("barrier", "done", "status-barrier"),
      );
      const next = yield* harness.awaitMatchingEvent(
        (e) =>
          fresh(e) &&
          ((e.type === "turn_item.updated" && e.turnItem.type === "system_notice") ||
            (e.type === "provider_session.updated" &&
              (e.providerSession.extensionStatuses ?? []).some((s) => s.key === "barrier"))),
      );
      assert.isTrue(
        next.type === "turn_item.updated" &&
          next.turnItem.type === "system_notice" &&
          next.turnItem.message === "Late notice" &&
          next.turnItem.providerTurnId === firstTurnId,
      );
    }),
  );

  piEach(
    [
      {
        name: "fails a compact Pi rejects before starting",
        compactionEnd: null,
        error: "Nothing to compact (session too small)",
      },
      {
        name: "fails a compact after compaction starts",
        compactionEnd: { aborted: false, errorMessage: "Compaction failed: model request failed" },
        error: "model request failed",
      },
    ],
    "$name",
    ({ compactionEnd, error }) =>
      Effect.gen(function* () {
        const { fake, thread } = yield* openPi();
        const turn = yield* thread.startTurn("/compact");
        yield* fake.takeRequest("compact");
        if (compactionEnd !== null)
          yield* fake.emitAll(pi.compactStart(), pi.compactEnd({ result: null, ...compactionEnd }));
        yield* fake.emit({ type: "response", command: "compact", success: false, error });
        const terminal = yield* turn.awaitTerminal();
        assert.deepEqual(
          { status: terminal.status, failure: terminal.failure?.message },
          { status: "failed", failure: error },
        );
      }),
  );

  piTest(
    "restarts Pi when Stop interrupts a user compact",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* thread.startTurn("/compact");
      yield* fake.takeRequest("compact");
      yield* fake.emit(pi.compactStart());
      yield* awaitItem(harness, "compaction");
      const fresh = afterEvents(harness);
      yield* turn.interrupt();
      assert.isEmpty(fake.requestsOf("abort"));
      yield* awaitSession(harness, "stopped", fresh);
      yield* fake.closeStdout;
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
    }),
  );

  piTest(
    "steers /compact as RPC compact instead of a prompt",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);
      yield* turn.steer("/compact keep the tests");
      const compact = yield* fake.takeRequest("compact");
      assert.equal(compact["customInstructions"], "keep the tests");
      assert.isUndefined(compact["streamingBehavior"]);

      yield* fake.emit(pi.compactStart());
      yield* awaitItem(harness, "compaction");
      fake.queueState(IDLE_STATE_PATCH);
      yield* fake.emit(pi.compactEnd());
      yield* awaitItem(harness, "compaction", (i) => i.status === "completed");
      yield* fake.emitAll({ type: "response", command: "compact", success: true }, pi.settled());
      yield* fake.takeRequest("get_state");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  piEach(
    [
      { toolName: "bash", exitCode: 0, legacy: false },
      { toolName: "powershell", exitCode: 2, legacy: false },
      { toolName: "bash", exitCode: 1, legacy: true },
    ],
    "normalizes $toolName command results, exit=$exitCode legacy=$legacy",
    ({ toolName, exitCode, legacy }) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi();
        yield* thread.startTurn("Hello pi");
        yield* fake.takeRequest("prompt");
        yield* fake.emit(pi.toolStart("shell-call", toolName, { command: "echo hello" }));
        assert.deepInclude(yield* awaitItem(harness, "command_execution"), {
          status: "running",
          input: "echo hello",
        });

        // Pi resends the whole output so far every 100 ms; past its limit it sends only the tail.
        for (const [text, totalBytes] of [
          ["hel", undefined],
          ["hello", undefined],
          ["lo\n\u00e9!", 9],
        ] as const) {
          yield* fake.emit(
            pi.toolUpdate(
              "shell-call",
              toolName,
              textResult(
                text,
                totalBytes === undefined ? undefined : { details: { truncation: { totalBytes } } },
              ),
            ),
          );
        }
        yield* fake.emit(
          pi.toolEnd(
            "shell-call",
            toolName,
            textResult("hello", {
              details: { exitCode: legacy ? exitCode : 99 },
              ...(legacy ? {} : { structuredContent: { exit_code: exitCode } }),
            }),
            { isError: exitCode !== 0 },
          ),
        );
        const completed = yield* awaitItem(
          harness,
          "command_execution",
          (i) => i.status !== "running",
        );
        assert.deepStrictEqual(
          harness.eventsOf("command_output.delta").map((e) => e.chunk),
          ["hel", "lo", "\n\u00e9!"],
        );
        assert.deepInclude(completed, {
          title: toolName,
          input: "echo hello",
          output: "hello",
          exitCode,
          status: exitCode === 0 ? "completed" : "failed",
        });
      }),
  );

  piTest(
    "handles session-start dialogs and remembers approvals only for identical confirmation content",
    Effect.gen(function* () {
      const { fake, harness } = yield* openPi();
      yield* fake.emit(pi.confirm("ui-once", "Trust workspace?", "Workspace .pi config."));
      const once = yield* harness.awaitRequest();
      yield* harness.session.respondToRuntimeRequest({ requestId: once.id, decision: "accept" });
      const onceRes = yield* fake.takeRequest("extension_ui_response");
      assert.deepEqual(
        { id: onceRes["id"], confirmed: onceRes["confirmed"] },
        { id: "ui-once", confirmed: true },
      );

      yield* fake.emit(
        pi.confirm("ui-trust", "Run project extensions?", "This project has .pi/extensions."),
      );
      const pending = yield* harness.awaitRequest(
        (r) => r.nativeRequestRef?.nativeId === "ui-trust",
      );
      yield* harness.session.respondToRuntimeRequest({
        requestId: pending.id,
        decision: "acceptForSession",
      });
      const trustRes = yield* fake.takeRequest("extension_ui_response");
      assert.deepEqual(
        { id: trustRes["id"], confirmed: trustRes["confirmed"] },
        { id: "ui-trust", confirmed: true },
      );

      yield* fake.emit(
        pi.confirm("ui-trust-again", "Run project extensions?", "This project has .pi/extensions."),
      );
      const repeatRes = yield* fake.takeRequest("extension_ui_response");
      assert.deepEqual(
        { id: repeatRes["id"], confirmed: repeatRes["confirmed"] },
        { id: "ui-trust-again", confirmed: true },
      );

      yield* fake.emit(pi.confirm("ui-other", "Run project extensions?", "A different project."));
      const other = yield* harness.awaitRequest((r) => r.nativeRequestRef?.nativeId === "ui-other");
      assert.equal(other.nativeRequestRef?.nativeId, "ui-other");
    }),
  );

  piTest(
    "renders an ask_user_question select from the tool call's structured question",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const dockerLine = "1. Docker/Compose — Review or edit Compose projects";
      yield* fake.emitAll(
        pi.toolStart("ask-call", "ask_user_question", {
          questions: [
            {
              header: "Area",
              question: "Which area should we work on?",
              options: [
                {
                  label: "Docker/Compose",
                  description: "Review or edit Compose projects",
                  preview: "services:\n  web: {}",
                },
                { label: "Home Assistant", description: "Automations, dashboards or YAML" },
              ],
            },
          ],
        }),
        pi.select(
          "ui-ask",
          "[Area] Which area should we work on?\n\n--- 1. Docker/Compose preview ---\nservices:\n  web: {}",
          [dockerLine, "2. Home Assistant — Automations, dashboards or YAML", "3. Type something."],
        ),
      );
      const item = yield* awaitItem(harness, "user_input_request");
      const question = decodeQuestions(item.questions)[0]!;
      assert.deepEqual(
        {
          header: question.header,
          question: question.question,
          options: question.options.map(({ label, description }) => ({ label, description })),
        },
        {
          header: "Area",
          question:
            "Which area should we work on?\n\n--- 1. Docker/Compose preview ---\nservices:\n  web: {}",
          options: [
            { label: "Docker/Compose", description: "Review or edit Compose projects" },
            { label: "Home Assistant", description: "Automations, dashboards or YAML" },
          ],
        },
      );
      yield* harness.session.respondToRuntimeRequest({
        requestId: item.requestId,
        answers: { [question.id]: question.options[0]!.value },
      });
      const res = yield* fake.takeRequest("extension_ui_response");
      assert.deepEqual({ id: res["id"], value: res["value"] }, { id: "ui-ask", value: dockerLine });
    }),
  );

  piTest(
    "shows an input dialog's title as the question without an empty-value option",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emit(
        pi.input(
          "ui-multi",
          "Which features should we build?\n\nOptions (select one or more):\n1. Billing\n2. Search",
          "Type your selection(s)...",
        ),
      );
      const item = yield* awaitItem(harness, "user_input_request");
      const question = decodeQuestions(item.questions)[0]!;
      assert.include(question.question, "Which features should we build?");
      assert.notInclude(
        question.options.map((option) => option.value),
        "",
      );
    }),
  );

  const askUserOptions = [
    { title: "Billing", description: "Invoices and receipts" },
    { title: "Search" },
    { title: "Export", description: "CSV files" },
  ];
  piEach(
    [
      {
        name: "pi-ask-user input",
        args: { question: "Which features?", allowMultiple: true, options: askUserOptions },
        dialog: pi.input(
          "ui-multi",
          "Which features?\n\nOptions (select one or more):\n1. Billing — Invoices and receipts\n2. Search\n3. Export — CSV files",
          "Type your selection(s)...",
        ),
        required: true,
        replies: { checked: "Billing, Export", custom: "Something else" },
      },
      {
        name: "pi-ask-user numbered select",
        args: { question: "Which features?", allowMultiple: true, options: askUserOptions },
        dialog: pi.select(
          "ui-multi",
          "Which features?\n\nPick one or type option numbers separated by commas (1, 2). Add custom text with + or type your own answer.",
          ["1. Billing — Invoices and receipts", "2. Search", "3. Export — CSV files"],
        ),
        required: true,
        replies: { checked: "1, 3", custom: "Something else" },
      },
      {
        name: "ask_user_question input",
        args: {
          questions: [
            {
              question: "Which features?",
              multiSelect: true,
              options: [
                { label: "Billing", description: "Invoices and receipts" },
                { label: "Search", description: "Search" },
                { label: "Export", description: "CSV files" },
              ],
            },
          ],
        },
        dialog: pi.input(
          "ui-multi",
          "Which features?\n\n1. Billing — Invoices and receipts\n2. Search — Search\n3. Export — CSV files\n\nEnter the numbers of all that apply.",
          "1,3; custom answer",
        ),
        required: undefined,
        replies: { checked: "1,3", custom: "Something else", typed: "1,3; mobile", none: "" },
      },
    ],
    "asks a multi-select as checkable options and answers in the extension's format: $name",
    ({ args, dialog, required, replies }) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi();
        yield* thread.startTurn("Hello pi");
        yield* fake.takeRequest("prompt");
        yield* fake.emit(pi.toolStart("ask-call", "ask_user", args));
        for (const [kind, reply] of Object.entries(replies)) {
          const fresh = afterEvents(harness);
          yield* fake.emit({ ...dialog, id: `ui-${kind}` });
          const item = yield* awaitItem(
            harness,
            "user_input_request",
            (i) => i.status === "waiting",
            fresh,
          );
          const question = decodeQuestions(item.questions)[0]!;
          assert.deepEqual(
            {
              question: question.question,
              multiSelect: question.multiSelect,
              required: question.required,
              options: question.options.map(({ label, description }) => [label, description]),
            },
            {
              question: "Which features?",
              multiSelect: true,
              required,
              options: [
                ["Billing", "Invoices and receipts"],
                ["Search", "Search"],
                ["Export", "CSV files"],
              ],
            },
          );
          const checked = [question.options[0]!.value, question.options[2]!.value];
          const answer = { checked, custom: "Something else", typed: "1,3; mobile", none: [] }[
            kind
          ];
          yield* harness.session.respondToRuntimeRequest({
            requestId: item.requestId,
            answers: { [question.id]: answer },
          });
          const response = yield* fake.takeRequest("extension_ui_response");
          assert.deepEqual(
            { value: response["value"], cancelled: response["cancelled"] },
            { value: reply, cancelled: undefined },
          );
        }
      }),
  );

  piTest(
    "requires text for a pi-ask-user question, whose blank answer cancels the whole batch",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      yield* fake.emitAll(
        pi.toolStart("ask-call", "ask_user", {
          questions: [{ question: "Which database?" }, { question: "Any notes?" }],
        }),
        pi.input("ui-notes", "(2/2) Any notes?", "Type your answer..."),
      );
      const item = yield* awaitItem(harness, "user_input_request");
      assert.deepInclude(decodeQuestions(item.questions)[0]!, {
        question: "(2/2) Any notes?",
        options: [],
        required: true,
      });
    }),
  );

  piTest(
    "keeps another tool's input optional when its text and placeholder match an ask_user call",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const args = { question: "Notes" };
      yield* fake.emitAll(
        pi.toolStart("ask-call", "ask_user", args),
        pi.toolEnd("ask-call", "ask_user", textResult("User answered: none")),
        pi.toolStart("notes-call", "collect_notes", args),
        pi.input("ui-notes", "Notes", "Type your answer..."),
      );
      const item = yield* awaitItem(harness, "user_input_request");
      assert.deepInclude(decodeQuestions(item.questions)[0]!, {
        question: "Notes",
        required: false,
      });
      yield* harness.session.respondToRuntimeRequest({
        requestId: item.requestId,
        answers: { "ui-notes": "" },
      });
      assert.equal((yield* fake.takeRequest("extension_ui_response"))["value"], "");
    }),
  );

  piTest(
    "answers each ask_user_question custom text through its follow-up input and keeps blank-placeholder titles",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      const args = {
        questions: [
          {
            question: "How many replicas?",
            options: [
              { label: "One", description: "Single instance" },
              { label: "Three", description: "High availability" },
            ],
          },
        ],
      };
      // Parallel questionnaires can ask the same question.
      yield* fake.emitAll(
        pi.toolStart("ask-call", "ask_user_question", args),
        pi.toolStart("ask-call-parallel", "ask_user_question", args),
      );
      const lines = ["1. One — Single instance", "2. Three — High availability"];
      const followUpTitle = `How many replicas?\n\n${lines.join("\n")}\n\nType your answer:`;
      const awaitWaiting = (fresh: EventPred, title?: string) =>
        awaitItem(
          harness,
          "user_input_request",
          (i) => i.status === "waiting" && (title === undefined || i.title === title),
          fresh,
        );
      const answerWithCustomText = Effect.fn("PiTest.answerWithCustomText")(function* (
        id: string,
        text: string,
      ) {
        const fresh = afterEvents(harness);
        yield* fake.emit(pi.select(id, "How many replicas?", [...lines, "3. Type something."]));
        const req = yield* awaitWaiting(fresh);
        yield* turn.respond({
          requestId: req.requestId,
          answers: { [req.questions[0]!.id]: text },
        });
        assert.equal(
          (yield* fake.takeRequest("extension_ui_response"))["value"],
          "3. Type something.",
        );
      });

      // The extension reads a bare number sent as the select's value as that option.
      yield* answerWithCustomText("ui-ask", "2");
      yield* answerWithCustomText("ui-ask-parallel", "3. Type something.");

      // Parallel dialogs can arrive before the follow-up input, including blank-placeholder inputs.
      const multiSelectTitle = `How many replicas?\n\n${lines.join("\n")}\n\nEnter the numbers of all that apply.`;
      const unrelatedTitle = "How many replicas?\n\nEnter the release note:";
      const beforeParallel = afterEvents(harness);
      yield* fake.emitAll(
        pi.input("ui-multi", multiSelectTitle, "1,3; custom answer"),
        pi.input("ui-unrelated", unrelatedTitle, ""),
        pi.input("ui-other", "Anything else?"),
      );
      yield* awaitWaiting(beforeParallel, "Anything else?");
      const parallelItems = harness
        .eventsOf("turn_item.updated")
        .flatMap((e) =>
          beforeParallel(e) && e.turnItem.type === "user_input_request" ? [e.turnItem] : [],
        );
      assert.deepEqual(
        parallelItems.map((i) => i.title),
        [multiSelectTitle, unrelatedTitle, "Anything else?"],
      );
      // Blank-placeholder input renders its title as the question under header "Question" and responds with value.
      const blankQ = decodeQuestions(parallelItems[1]!.questions)[0]!;
      assert.deepInclude(blankQ, { header: "Question", question: unrelatedTitle });
      yield* turn.respond({
        requestId: parallelItems[1]!.requestId,
        answers: { "ui-unrelated": "SQLite" },
      });
      const blankRes = yield* fake.takeRequest("extension_ui_response");
      assert.equal(blankRes["value"], "SQLite");
      assert.isUndefined(blankRes["cancelled"]);

      for (const [id, value] of [
        ["ui-custom", "2"],
        ["ui-custom-parallel", "3. Type something."],
      ] as const) {
        const fresh = afterEvents(harness);
        yield* fake.emitAll(
          pi.input(id, followUpTitle, ""),
          pi.input(`next-${id}`, `Next question after ${id}?`),
        );
        assert.equal((yield* awaitWaiting(fresh)).questions[0]?.id, `next-${id}`);
        const res = yield* fake.takeRequest("extension_ui_response");
        assert.deepEqual({ id: res["id"], value: res["value"] }, { id, value });
      }

      // An answer staged when the turn ends is dropped, so a later matching input is asked.
      yield* answerWithCustomText("ui-ask-late", "7");
      yield* fake.emitAll(pi.agentEnd(), pi.settled());
      yield* turn.awaitTerminal();
      const beforeLate = afterEvents(harness);
      yield* fake.emitAll(
        pi.input("ui-custom-late", followUpTitle, ""),
        pi.input("ui-after", "Anything else?"),
      );
      assert.equal((yield* awaitWaiting(beforeLate)).title, followUpTitle);
    }),
  );

  piTest(
    "raises bridge edit confirmations as file-change approvals",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      yield* thread.startTurn("Hello pi");
      yield* fake.takeRequest("prompt");
      for (const [id, title, requestKind] of [
        ["ui-edit", "Allow edit?", "file-change"],
        ["ui-bash", "Allow bash?", "command"],
        ["ui-ext", "Deploy to staging?", "command"],
      ] as const) {
        const fresh = afterEvents(harness);
        yield* fake.emit(pi.confirm(id, title));
        assert.equal(
          (yield* awaitItem(harness, "approval_request", undefined, fresh)).requestKind,
          requestKind,
        );
      }
    }),
  );

  piEach(
    ["second prompt", "after approval", "nested prompt"] as const,
    "marks edits stopped while their batch waits for approval as never run: %s",
    (stop) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi();
        const turn = yield* thread.startTurn("Edit both");
        yield* fake.takeRequest("prompt");
        // A nested call asks while the call that made it is already running.
        const parent = stop === "nested prompt" ? { parentToolCallId: "edit-1" } : undefined;
        // Pi asks about every call in a batch before it runs the first one.
        for (const id of ["edit-1", "edit-2"]) {
          const args = { path: `${id}.ts` };
          yield* fake.emitAll(
            pi.toolStart(id, "edit", args, id === "edit-2" ? parent : undefined),
            pi.confirm(`ui-${id}`, "Allow edit?", JSON.stringify(args, null, 2)),
          );
          const request = yield* harness.awaitRequest(
            (candidate) => candidate.nativeRequestRef?.nativeId === `ui-${id}`,
          );
          if (id === "edit-1" || stop === "after approval")
            yield* turn.respond({ requestId: request.id, decision: "accept" });
        }
        yield* turn.interrupt();
        const aborted = { content: [{ type: "text", text: "Operation aborted" }] };
        yield* fake.emitAll(
          pi.toolEnd("edit-2", "edit", aborted, { isError: true, ...parent }),
          pi.toolEnd("edit-1", "edit", aborted, { isError: true }),
          pi.agentEnd(),
          pi.settled(),
        );
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        const edits = harness.turnItems(turn).filter(({ type }) => type === "file_change");
        assert.deepEqual(
          edits.map(({ status, toolNonExecutionKind }) => [status, toolNonExecutionKind]),
          [
            // Only a nested prompt leaves the first call running.
            ["interrupted", stop === "second prompt" ? TOOL_STOPPED_AWAITING_APPROVAL : undefined],
            ["interrupted", stop === "after approval" ? undefined : TOOL_STOPPED_AWAITING_APPROVAL],
          ],
        );
      }),
  );

  piTest(
    "reads a thread snapshot from pi's active branch",
    Effect.gen(function* () {
      const { fake, thread } = yield* openPi();
      fake.queueMessages({
        messages: [
          { role: "user", content: "hello pi", timestamp: 1700000000000 },
          {
            role: "assistant",
            content: [{ type: "text", text: "hello back" }],
            timestamp: 1700000001000,
          },
          { role: "toolResult", content: [] },
        ],
      });
      const snapshot = yield* thread.readSnapshot();
      assert.deepEqual(
        snapshot.messages.map(({ role, text }) => ({ role, text })),
        [
          { role: "user", text: "hello pi" },
          { role: "assistant", text: "hello back" },
        ],
      );
    }),
  );

  piEach(
    ["settled", "outer-id"] as const,
    "waits for a settled turn's late prompt ACK before accepting the next turn: %s",
    (boundary) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi();
        const interrupted = boundary !== "settled";
        if (interrupted) fake.deferNextLifecycle("prompt");
        const firstTurn = yield* thread.startTurn("/my-command");
        const firstPrompt = yield* fake.takeRequest("prompt");
        yield* firstTurn.awaitStarted();

        if (interrupted) {
          const active = yield* thread.startTurn("Overlap").pipe(Effect.result);
          assert.isTrue(
            active._tag === "Failure" &&
              isProtocolError(active.failure.cause) &&
              active.failure.cause.reason === "previous_turn_active",
          );
          fake.deferNextLifecycle("prompt");
          yield* firstTurn.steer("Old steer", { messageId: MessageId.make("message:old-steer") });
          yield* fake.takeRequest("prompt");
          yield* fake.emit(pi.confirm("old-dialog", "Old dialog"));
          yield* harness.awaitRequest();
          yield* firstTurn.interrupt();
        } else yield* fake.emit(pi.agentStart);
        yield* fake.emit(pi.settled());
        assert.equal(
          (yield* firstTurn.awaitTerminal()).status,
          interrupted ? "interrupted" : "completed",
        );

        fake.deferNextLifecycle("prompt");
        const next = yield* thread
          .startTurn("Second turn")
          .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        if (interrupted) {
          yield* fake.emit(pi.confirm("old-ack-barrier", "Old input acknowledged"));
          const barrier = yield* harness.awaitRequest(
            (r) => r.nativeRequestRef?.nativeId === "old-ack-barrier",
          );
          yield* harness.session.respondToRuntimeRequest({
            requestId: barrier.id,
            decision: "decline",
          });
          yield* fake.takeRequest("extension_ui_response");
          assert.isUndefined(next.pollUnsafe());
          assert.lengthOf(fake.requestsOf("prompt"), 2);

          // Late failure + duplicate/unknown IDs cannot consume the remaining old steer.
          yield* fake.emitAll(
            {
              type: "response",
              command: "prompt",
              success: false,
              id: firstPrompt["id"],
              error: "late command rejection",
            },
            pi.promptAck({ id: firstPrompt["id"] }),
            pi.promptAck({ id: "unknown-prompt" }),
            pi.confirm("partial-ack-barrier", "Partial ACK"),
          );
          yield* harness.awaitRequest(
            (r) => r.nativeRequestRef?.nativeId === "partial-ack-barrier",
          );
          assert.isUndefined(next.pollUnsafe());
          assert.lengthOf(fake.requestsOf("prompt"), 2);
          yield* fake.emit(pi.promptAck());
        }

        const second = yield* Fiber.join(next);
        assert.equal(second._tag, "Success");
        if (second._tag !== "Success") return;
        yield* fake.takeRequest("prompt");
        yield* fake.emitAll(
          {
            type: "response",
            id: firstPrompt["id"],
            command: "prompt",
            success: false,
            error: "late command rejection",
          },
          pi.promptAck(),
          pi.agentStart,
          pi.settled(),
        );
        assert.equal((yield* second.success.awaitTerminal()).status, "completed");
      }),
  );

  piEach(
    ["transport", "caller"] as const,
    "settles an ACK-blocked start on %s cancellation",
    (end) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi();
        fake.deferNextLifecycle("prompt");
        const firstTurn = yield* thread.startTurn("Hello pi");
        const oldPrompt = yield* fake.takeRequest("prompt");
        yield* firstTurn.awaitStarted();
        yield* firstTurn.interrupt();
        yield* fake.emit(pi.settled());
        yield* firstTurn.awaitTerminal();

        const next = yield* thread
          .startTurn("Second turn")
          .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
        yield* fake.emit(pi.confirm("lifecycle-barrier", "Pending ACK"));
        yield* harness.awaitRequest();
        assert.isUndefined(next.pollUnsafe());
        assert.lengthOf(fake.requestsOf("prompt"), 1);

        if (end === "caller") {
          yield* Fiber.interrupt(next);
          assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(next)));
          const replacement = yield* thread
            .startTurn("Replacement")
            .pipe(Effect.result, Effect.forkScoped({ startImmediately: true }));
          assert.isUndefined(replacement.pollUnsafe());
          assert.lengthOf(fake.requestsOf("prompt"), 1);
          yield* fake.emit(pi.promptAck({ id: oldPrompt["id"] }));
          const started = yield* Fiber.join(replacement);
          assert.equal(started._tag, "Success");
          if (started._tag !== "Success") return;
          yield* fake.takeRequest("prompt");
          yield* fake.emitAll(pi.agentStart, pi.settled());
          assert.equal((yield* started.success.awaitTerminal()).status, "completed");
        } else {
          yield* fake.closeStdout;
          const failed = yield* Fiber.join(next);
          assert.isTrue(failed._tag === "Failure" && isProtocolError(failed.failure.cause));
          yield* fake.emit(pi.promptAck({ id: oldPrompt["id"] }));
          assert.equal(
            (yield* thread.startTurn("After close").pipe(Effect.result))._tag,
            "Failure",
          );
          assert.lengthOf(fake.requestsOf("prompt"), 1);
        }
      }),
  );

  piTest(
    "shows compaction progress and completes the same activity row",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);
      yield* fake.emit(pi.compactStart("threshold"));
      const { node: runningNode } = yield* harness.awaitEventOf(
        "node.updated",
        (e) => e.node.kind === "system",
      );
      const runningItem = yield* awaitItem(harness, "compaction");
      assert.equal(runningNode.status, "running");
      assert.deepInclude(runningItem, { status: "running", title: "Compacting context..." });

      const fresh = afterEvents(harness);
      yield* fake.emit(
        pi.compactEnd({
          reason: "threshold",
          result: { summary: "smaller", tokensBefore: 200_000, estimatedTokensAfter: 3_400 },
        }),
      );
      const { node: completedNode } = yield* harness.awaitEventOf(
        "node.updated",
        (e) => fresh(e) && e.node.kind === "system",
      );
      const completedItem = yield* awaitItem(harness, "compaction", undefined, fresh);
      assert.deepInclude(completedNode, { id: runningNode.id, status: "completed" });
      assert.deepInclude(completedItem, {
        id: runningItem.id,
        ordinal: runningItem.ordinal,
        startedAt: runningItem.startedAt,
        status: "completed",
        title: "Context compacted",
        beforeTokenCount: 200_000,
        afterTokenCount: 3_400,
      });

      yield* fake.emit(pi.settled());
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  piTest(
    "predicts the next prompt in a guarded copy of the session after a completed turn",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const sessionFile = `${dir}/live.jsonl`;
      const live = [
        JSON.stringify({ type: "session", version: 3, id: "s", cwd: dir }),
        JSON.stringify(sessionMessage("u1", null, "user", 1)),
        "",
      ].join("\n");
      yield* fs.writeFileString(sessionFile, live);
      const fake = yield* makeFakePi({ initialSessionFile: sessionFile });
      const footer =
        "\n\n\x1b[38;2;136;136;136m✻ Turn took 4s (Total time 141h 29m 39s · 147 turns)\x1b[0m";
      const forkFake = yield* makeFakePi({
        onPrompt: (_record, emit) =>
          Effect.forEach(
            [
              pi.assistantStart,
              pi.textDelta("  add tests "),
              pi.textDelta("for subtract"),
              pi.textEnd("  add tests for subtract"),
              pi.assistantEnd(`  add tests for subtract${footer}`),
              pi.settled(),
            ],
            (event) => emit(event),
            { discard: true },
          ),
      });
      const { harness, thread } = yield* openPi({
        fake,
        forkFake,
        model: "openai/model-a",
        promptSuggestions: Effect.succeed(true),
      });
      const turn = yield* beginTurn(thread, fake, "Review this change.", {
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* turn.steer("Add a subtract function.");
      yield* fake.takeRequest("prompt");
      yield* fake.emitTurnEnd();
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(yield* harness.awaitEventOf("prompt_suggestion.updated"), {
        type: "prompt_suggestion.updated",
        driver: PI_PROVIDER,
        threadId: THREAD_ID,
        runId: turn.runId,
        text: "add tests for subtract",
      });
      const copyArgs = forkFake.lastSpawn().args;
      // Launched like the live Pi so the request can hit its cache; the guard blocks every tool.
      assert.isFalse(copyArgs.includes("--no-tools") || copyArgs.includes("--no-extensions"));
      const extensions = copyArgs.flatMap((arg, i) =>
        copyArgs[i - 1] === "--extension" ? [arg] : [],
      );
      assert.lengthOf(extensions, 2);
      // OpenAI keys its cache on the session id, so the copy's requests carry the live one.
      assert.equal(
        forkFake.lastSpawn().env["T3_PI_CACHE_SESSION_ID"],
        "00000000-0000-4000-8000-000000000002",
      );
      assert.isTrue(extensions.some((arg) => arg.endsWith("suggestion-guard.ts")));
      assert.notEqual(copyArgs[copyArgs.indexOf("--fork") + 1], sessionFile);
      const copyRequests = forkFake.allRequests();
      assert.isTrue(
        copyRequests.some((r) => r["type"] === "set_model" && r["provider"] === "openai"),
      );
      assert.isTrue(
        copyRequests.some(
          (r) => r["type"] === "prompt" && r["message"] === PROMPT_SUGGESTION_INSTRUCTION,
        ),
      );
      assert.equal(yield* fs.readFileString(sessionFile), live);
    }),
  );

  piTest(
    "compacts a copy of the live session in another Pi and hands the result to the live one",
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const sessionFile = `${dir}/live.jsonl`;
      // Pi is mid-append: the torn last line must stay out of the copy and the live file.
      const live = [
        JSON.stringify({ type: "session", version: 3, id: "s", cwd: dir }),
        JSON.stringify(sessionMessage("u1", null, "user", 1)),
        JSON.stringify(sessionMessage("a1", "u1", "assistant", 2)),
        '{"type":"message","id":"a2","parentId":"a1","mess',
      ].join("\n");
      yield* fs.writeFileString(sessionFile, live);

      const prepCmd = `/${PI_T3_PREPARED_COMPACTION_COMMAND}`;
      let rejectHandOff = false;
      const fake = yield* makeFakePi({
        override: (req, res) =>
          Effect.succeed(
            rejectHandOff && String(req["message"]).startsWith(`${prepCmd} `)
              ? { ...res, data: { disposition: "ignored" } }
              : req["message"] === `/${PI_T3_COMPACTION_POINT_COMMAND}`
                ? { ...res, success: false, error: "busy" }
                : res,
          ),
      });
      const compactionUsage = { input: 90_000, output: 2_000, cost: { total: 0.4 } };
      const compactData = {
        summary: "Earlier work",
        firstKeptEntryId: "a1",
        tokensBefore: 120_000,
        estimatedTokensAfter: 30_000,
        usage: compactionUsage,
        details: { readFiles: ["a.ts"], modifiedFiles: [] },
      };
      let compactGate: Deferred.Deferred<void> | undefined;
      const forkFake = yield* makeFakePi({
        override: (req, res) =>
          (req["type"] === "compact" && compactGate !== undefined
            ? Deferred.await(compactGate)
            : Effect.void
          ).pipe(
            Effect.as(
              req["type"] === "compact"
                ? { ...res, data: compactData }
                : req["type"] === "set_model" && req["provider"] === "extension"
                  ? { ...res, success: false, error: "Model not found: extension/model-x" }
                  : res,
            ),
          ),
      });

      const plain = (yield* openPiSession()).harness.session;
      const enabled = yield* Ref.make(true);
      const model = { provider: "openai", id: "model-a", contextWindow: 200_000 };
      const { harness, thread } = yield* openPi({
        fake,
        forkFake,
        backgroundCompaction: Ref.get(enabled),
        setup: (f) => f.queueState({ sessionFile, model }),
      });
      const rt = harness.session;
      const prepareInput = {
        providerThread: thread.currentProviderThread(),
        modelSelection: sel("default"),
      };
      const prep = () => rt.prepareCompaction!(prepareInput);
      const prepFail = () => prep().pipe(Effect.flip);
      const thresh = (f = sessionFile) => rt.compactionThreshold!(f);
      const queuePair = (
        second: Record<string, unknown> = model,
        firstExtra?: Record<string, unknown>,
      ) => {
        fake.queueState({ sessionFile, model, ...firstExtra });
        fake.queueState({ sessionFile, model: second });
      };
      const handOffs = () =>
        fake.allRequests().filter((r) => String(r["message"]).startsWith(`${prepCmd} `)).length;

      queuePair(model, { thinkingLevel: "medium" });
      assert.deepInclude(yield* plain.prepareCompaction!(prepareInput).pipe(Effect.flip), {
        detail: "Background compaction is off",
      });

      const prepared = yield* prep();
      assert.isNotNull(prepared);
      assert.isTrue(prepared.isInstalled?.());
      assert.deepInclude(prepared, {
        nativeThreadId: sessionFile,
        sourceNativeThreadId: sessionFile,
        cutPoint: "a1",
        afterTokenCount: 30_000,
      });
      const copyArgs = forkFake.lastSpawn().args;
      assert.notEqual(copyArgs[copyArgs.indexOf("--fork") + 1], sessionFile);
      assert.isTrue(copyArgs.includes("--session-dir") && copyArgs.includes("--no-extensions"));
      assert.deepEqual(
        forkFake.allRequests().map((r) => r["type"]),
        ["set_model", "set_thinking_level", "compact"],
      );
      assert.equal(forkFake.allRequests()[1]?.["level"], "medium");
      assert.equal(yield* fs.readFileString(sessionFile), live);
      const handed = fake
        .allRequests()
        .map((r) => String(r["message"]))
        .find((m) => m.startsWith(`${prepCmd} `))!;
      assert.deepEqual(JSON.parse(Buffer.from(handed.split(" ")[1]!, "base64").toString("utf8")), {
        sessionFile,
        model: "openai/model-a",
        leafId: "a1",
        ...compactData,
      });

      yield* rt.discardPreparedCompaction!(prepared);
      assert.equal(fake.allRequests().at(-1)?.["message"], prepCmd);

      // Pi's compaction point reaches the scheduler only, never stored usage.
      assert.isUndefined(yield* thresh());
      yield* beginTurn(thread, fake);
      const reportPoint = (point: { model: string; tokens: number; cleared?: boolean }) =>
        fake.emit(pi.status(PI_T3_COMPACTION_POINT_STATUS, JSON.stringify(point)));
      const reportUsage = Effect.fn("PiTest.reportUsage")(function* (totalTokens: number) {
        const fresh = afterEvents(harness);
        yield* fake.emit({
          type: "message_end",
          message: { role: "assistant", content: [], usage: { input: 1, totalTokens } },
        });
        return yield* harness.awaitEventOf(
          "provider_turn.updated",
          (e) => fresh(e) && e.providerTurn.tokenUsage?.usedTokens === totalTokens,
        );
      });
      yield* reportPoint({ model: "openai/model-a", tokens: 200_000 - 16_384 });
      yield* fake.emit({ type: "message_update", usage: { totalTokens: 0 } });
      const usage = yield* reportUsage(150_000);
      assert.equal(usage.providerTurn.status, "running");
      assert.isUndefined(usage.providerTurn.tokenUsage?.autoCompactThreshold);
      assert.equal(yield* thresh(), 200_000 - 16_384);
      assert.isUndefined(yield* thresh(`${dir}/other.jsonl`));
      assert.isTrue(
        fake.allRequests().some((r) => r["message"] === `/${PI_T3_COMPACTION_POINT_COMMAND}`),
      );

      // Extension-registered model: copy runs without extensions, so it is tried once.
      queuePair();
      const installed = yield* prep();
      assert.isNotNull(installed);
      yield* reportPoint({ model: "extension/model-x", tokens: 32_000 - 16_384, cleared: true });
      yield* reportUsage(12_000);
      assert.isFalse(installed.isInstalled?.());
      assert.equal(yield* thresh(), 32_000 - 16_384);

      const extModel = { provider: "extension", id: "model-x", contextWindow: 32_000 };
      fake.queueState({ sessionFile, model: extModel });
      yield* prepFail();
      assert.isUndefined(yield* thresh());
      fake.queueState({ sessionFile, model: extModel });
      yield* prepFail();
      assert.lengthOf(
        forkFake.requestsOf("set_model").filter((r) => r["provider"] === "extension"),
        1,
      );
      yield* reportPoint({ model: "openai/model-a", tokens: 200_000 - 16_384 });
      yield* reportUsage(13_000);
      assert.equal(yield* thresh(), 200_000 - 16_384);

      // Native /model change while compacting: summary never reaches live Pi.
      const handedBefore = handOffs();
      queuePair({ ...model, id: "model-b" });
      assert.deepInclude(yield* prepFail(), {
        detail: "Pi changed session or model while the copy compacted",
      });
      assert.equal(handOffs(), handedBefore);

      // Failed hand-off clears whatever the live Pi may already hold.
      rejectHandOff = true;
      queuePair();
      yield* prepFail();
      assert.equal(fake.allRequests().at(-1)?.["message"], prepCmd);

      // Mid-compaction clear waits for compaction_end.
      rejectHandOff = false;
      queuePair();
      yield* prep();
      yield* fake.emit(pi.compactStart("threshold"));
      yield* awaitItem(harness, "compaction");
      const sentBefore = fake.allRequests().length;
      yield* rt.discardPreparedCompaction!(prepared);
      assert.equal(fake.allRequests().length, sentBefore);
      yield* fake.emit(pi.compactEnd({ reason: "threshold", result: undefined, aborted: true }));
      while (true) {
        const sent = yield* fake.takeRequest("prompt");
        if (sent["message"] === prepCmd && fake.allRequests().indexOf(sent) >= sentBefore) break;
      }

      // Pi compacting by itself while the copy compacts makes the copy stale.
      compactGate = yield* Deferred.make<void>();
      queuePair();
      const handedBeforeStale = handOffs();
      const compactsBefore = forkFake.allRequests().length;
      const stale = yield* prepFail().pipe(Effect.forkChild);
      while (
        forkFake.allRequests().indexOf(yield* forkFake.takeRequest("compact")) < compactsBefore
      ) {}
      const beforeStale = afterEvents(harness);
      yield* fake.emit(pi.compactStart("threshold"));
      yield* awaitItem(harness, "compaction", (i) => i.status === "running", beforeStale);
      yield* fake.emit(pi.compactEnd({ reason: "threshold", result: undefined, aborted: true }));
      yield* awaitItem(harness, "compaction", (i) => i.status === "cancelled", beforeStale);
      yield* Deferred.succeed(compactGate, undefined);
      assert.deepInclude(yield* Fiber.join(stale), {
        detail: "Pi compacted by itself since the copy was taken",
      });
      assert.equal(handOffs(), handedBeforeStale);

      yield* Ref.set(enabled, false);
      assert.isUndefined(yield* thresh());
    }),
  );

  piEach(
    [
      { error: "Model not found: extension/model-x", scope: "instance", attempts: 1 },
      { error: "Provider temporarily busy", scope: "session", attempts: 2 },
    ],
    "tries a model a copy cannot select once per $scope: $error",
    Effect.fnUntraced(function* ({ error, attempts }) {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const sessionFile = `${dir}/live.jsonl`;
      const entries = [
        { type: "session", version: 3, id: "s", cwd: dir },
        sessionMessage("u1", null, "user", 1),
      ];
      yield* fs.writeFileString(sessionFile, entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
      const fake = yield* makeFakePi();
      const forkFake = yield* makeFakePi({
        override: (req, res) =>
          Effect.succeed(req["type"] === "set_model" ? { ...res, success: false, error } : res),
      });
      const adapter = yield* makeFakePiAdapter(fake, { forkFake });
      const model = { provider: "extension", id: "model-x", contextWindow: 32_000 };
      const prepareInNewSession = Effect.fn("PiTest.prepareInNewSession")(function* (id: string) {
        const harness = yield* AdapterHarness.open(adapter, {
          threadId: THREAD_ID,
          providerSessionId: ProviderSessionId.make(id),
          modelSelection: sel("default"),
          runtimePolicy: BASE_POLICY,
          backgroundCompaction: Effect.succeed(true),
        });
        fake.queueState({ sessionFile, model });
        const thread = yield* harness.ensureThread();
        for (let run = 0; run < 2; run++) {
          fake.queueState({ sessionFile, model });
          yield* harness.session.prepareCompaction!({
            providerThread: thread.currentProviderThread(),
            modelSelection: sel("default"),
          }).pipe(Effect.flip);
        }
      }, Effect.scoped);

      yield* prepareInNewSession("provider-session-pi-first");
      yield* prepareInNewSession("provider-session-pi-respawned");
      assert.lengthOf(forkFake.requestsOf("set_model"), attempts);
    }),
  );

  piTest(
    "keeps the turn open and updates one retry row through final failure",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);
      yield* fake.emitAll(pi.agentEnd(true), pi.retryStart(1, 3, 3_000, "529 overloaded"));
      const firstRetry = yield* awaitItem(harness, "error");
      assert.deepInclude(firstRetry, { status: "running", title: "Provider retry" });
      assert.isTrue(firstRetry.failure.retryable);
      assert.deepInclude(firstRetry.retry, { attempt: 1, maxAttempts: 3, retryDelayMs: 3_000 });

      const beforeLast = afterEvents(harness);
      yield* fake.emit(pi.retryStart(3, 3, 12_000, "529 still overloaded"));
      const lastRetry = yield* awaitItem(harness, "error", undefined, beforeLast);
      assert.deepInclude(lastRetry, { id: firstRetry.id, startedAt: firstRetry.startedAt });
      assert.equal(lastRetry.retry?.attempt, 3);

      yield* fake.emitAll(
        pi.retryEnd(3, { success: false, finalError: "529 overloaded" }),
        pi.settled(),
      );
      const failedRetry = yield* awaitItem(harness, "error", (i) => i.status === "failed");
      assert.deepInclude(failedRetry, { id: firstRetry.id, title: "Provider error" });
      assert.isFalse(failedRetry.failure.retryable);
      assert.deepInclude(failedRetry.retry, { attempt: 3, maxAttempts: 3 });

      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "failed");
      if (terminal.status !== "failed") return;
      assert.include(terminal.failure.message, "overloaded");
      assert.deepInclude(terminal.retry, { attempt: 3, maxAttempts: 3 });
      assert.equal(terminal.retryStartedAt, firstRetry.startedAt);
    }),
  );

  piTest(
    "marks retry progress recovered when Pi succeeds",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);
      yield* fake.emitAll(
        pi.assistantError("temporary network failure"),
        pi.retryStart(1, 5, 3_000, "temporary network failure"),
      );
      const running = yield* awaitItem(harness, "error");
      // Streamed tool input settles the retry; Pi sends auto_retry_end only after the message ends.
      const beforeRecover = afterEvents(harness);
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "{" },
      });
      const recovered = yield* awaitItem(harness, "error", undefined, beforeRecover);
      assert.deepInclude(recovered, {
        id: running.id,
        status: "completed",
        title: "Provider recovered",
      });
      yield* fake.emitAll(pi.retryEnd(1), pi.settled());
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  piTest(
    "Stop aborts and retires Pi when it clears its native queue",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi({
        setup: (f) =>
          f.setClearQueue({ steering: ["Use the other file", ""], followUp: ["Then summarize"] }),
      });
      const turn = yield* beginTurn(thread, fake);
      yield* turn.interrupt({ requestRuntimeRestart: true });
      yield* fake.takeRequest("abort");
      assert.deepEqual(
        fake
          .allRequests()
          .map((r) => r["type"])
          .filter((t) => t === "clear_queue" || t === "abort"),
        ["clear_queue", "abort"],
      );
      yield* awaitSession(harness, "stopped");
      assert.deepEqual(
        harness.turnItems(turn).flatMap((i) => (i.type === "system_notice" ? [i.message] : [])),
        ["Stop cleared 3 queued messages Pi had not read:\n\nUse the other file\n\nThen summarize"],
      );
    }),
  );

  piTest(
    "stops active retry progress when the turn is interrupted",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);
      yield* fake.emit(pi.retryStart(2, 5, 6_000, "temporary network failure"));
      const retrying = yield* awaitItem(harness, "error");
      const beforeStop = afterEvents(harness);
      yield* turn.interrupt();
      yield* fake.takeRequest("abort");
      yield* fake.emit(pi.settled());
      assert.deepInclude(yield* awaitItem(harness, "error", undefined, beforeStop), {
        id: retrying.id,
        status: "interrupted",
        title: "Provider retry stopped",
      });
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
    }),
  );

  piTest(
    "keeps extension-started compaction and recovery in the settled turn",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);

      fake.queueState({ ...IDLE_STATE_PATCH, isCompacting: true });
      yield* fake.emit(pi.settled());
      yield* fake.takeRequest("get_state");
      yield* fake.emit(pi.compactStart());
      yield* awaitItem(harness, "compaction");

      fake.queueState({ ...IDLE_STATE_PATCH, isStreaming: true });
      yield* fake.emitAll(pi.compactEnd(), pi.agentStart);
      yield* awaitItem(harness, "compaction", (i) => i.status === "completed");
      yield* fake.takeRequest("get_state");

      fake.queueState(IDLE_STATE_PATCH);
      yield* fake.emit(pi.settled());
      yield* fake.takeRequest("get_state");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  piTest(
    "delivers a turn-start prompt sent during detached compaction once it ends",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const first = yield* beginTurn(thread, fake);
      yield* fake.emit(pi.settled());
      yield* fake.takeRequest("get_state");
      assert.equal((yield* first.awaitTerminal()).status, "completed");

      fake.setCompacting(true);
      yield* fake.emitAll(pi.compactStart(), pi.confirm("detached-compaction-dialog", "Continue?"));
      yield* harness.awaitRequest();

      const second = yield* thread.startTurn("Sent during compaction");
      yield* thread.readSnapshot();
      fake.setCompacting(false);
      const compactionEnded = fake.allRequests().length;
      assert.isFalse(
        fake.requestsOf("prompt").some((r) => r["message"] === "Sent during compaction"),
      );

      yield* fake.emit(pi.compactEnd());
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Sent during compaction");
      fake.queueState(IDLE_STATE_PATCH);
      yield* fake.emitAll(pi.agentStart, pi.settled());
      assert.equal((yield* second.awaitTerminal()).status, "completed");
      assert.lengthOf(
        fake
          .allRequests()
          .slice(compactionEnded)
          .filter((r) => r["type"] === "prompt" && r["message"] === "Sent during compaction"),
        1,
      );
    }),
  );

  piEach(
    [
      { error: PI_COMPACTING_PROMPT_ERROR, retried: true },
      { error: "Model unavailable", retried: false },
    ],
    "retries a prompt Pi rejected because compaction started first, retried=$retried",
    ({ error, retried }) =>
      Effect.gen(function* () {
        const { fake, thread } = yield* openPi();
        const first = yield* thread.startTurn("Hello pi");
        yield* fake.takeRequest("prompt");
        yield* fake.emitAll(pi.promptAck(), pi.agentStart, pi.settled());
        yield* fake.takeRequest("get_state");
        yield* first.awaitTerminal();

        fake.deferNextLifecycle("prompt");
        const second = yield* thread.startTurn("Raced compaction");
        yield* fake.takeRequest("prompt");
        yield* fake.emitAll(pi.compactStart(), {
          type: "response",
          command: "prompt",
          success: false,
          error,
        });
        if (!retried) {
          const failed = yield* second.awaitTerminal();
          assert.deepEqual(
            { status: failed.status, message: failed.failure?.message },
            { status: "failed", message: error },
          );
          return;
        }
        const compactionEnded = fake.allRequests().length;
        yield* fake.emit(pi.compactEnd({ result: null, aborted: true }));
        assert.equal((yield* fake.takeRequest("prompt"))["message"], "Raced compaction");
        yield* fake.emitAll(pi.agentStart, pi.settled());
        assert.equal((yield* second.awaitTerminal()).status, "completed");
        assert.lengthOf(
          fake
            .allRequests()
            .slice(compactionEnded)
            .filter((r) => r["type"] === "prompt"),
          1,
        );
      }),
  );

  piTest(
    "delivers a steer sent during in-turn compaction once it ends",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);
      fake.queueState({ ...IDLE_STATE_PATCH, isCompacting: true });
      yield* fake.emit(pi.settled());
      yield* fake.takeRequest("get_state");

      fake.setCompacting(true);
      yield* fake.emit(pi.compactStart());
      yield* awaitItem(harness, "compaction");
      const messageId = yield* turn.steer("Steer during compaction");
      assert.deepInclude(yield* harness.awaitEventOf("steer.updated"), {
        messageId,
        status: "pending",
      });
      fake.setCompacting(false);
      const compactionEnded = fake.allRequests().length;
      yield* fake.emit(pi.compactEnd());
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Steer during compaction");
      assert.deepInclude(
        yield* harness.awaitEventOf("steer.updated", (event) => event.status !== "pending"),
        { messageId, status: "completed" },
      );

      fake.queueState(IDLE_STATE_PATCH);
      yield* fake.emitAll(pi.agentStart, pi.settled());
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.lengthOf(
        fake
          .allRequests()
          .slice(compactionEnded)
          .filter((r) => r["type"] === "prompt" && r["message"] === "Steer during compaction"),
        1,
      );
    }),
  );

  piEach(
    [
      { outcome: "Pi reads it", status: "completed" },
      { outcome: "Stop clears it unread", status: "cancelled" },
    ] as const,
    "reports a queued steer unread until $outcome",
    ({ status }) =>
      Effect.gen(function* () {
        const { fake, harness, thread } = yield* openPi({
          setup: (f) => {
            f.setClearQueue({ steering: ["Steer behind a command"], followUp: [] });
            f.setStreaming(false);
          },
        });
        const turn = yield* thread.startTurn("Hello pi");
        yield* fake.takeRequest("prompt");
        yield* turn.awaitStarted();
        fake.setStreaming(true);
        yield* fake.emit(pi.agentStart);

        const messageId = yield* turn.steer("Steer behind a command");
        assert.deepInclude(
          yield* harness.awaitEventOf("steer.updated", (e) => e.status === "pending"),
          {
            messageId,
            status: "pending",
          },
        );

        if (status === "completed")
          yield* fake.emit({ type: "message_start", message: { role: "user" } });
        else {
          yield* turn.interrupt();
          yield* fake.takeRequest("abort");
          fake.setStreaming(false);
          yield* fake.emit(pi.settled(true));
        }
        assert.deepInclude(
          yield* harness.awaitEventOf("steer.updated", (e) => e.status === status),
          {
            messageId,
            status,
            ...(status === "completed" ? { atPromptStart: true } : {}),
          },
        );
      }),
  );

  piTest(
    "ignores stale idle probes when a late steer starts new work",
    Effect.gen(function* () {
      const { fake, harness, thread } = yield* openPi();
      const turn = yield* beginTurn(thread, fake);
      fake.deferNextState();
      yield* fake.emit(pi.settled());
      yield* fake.takeRequest("get_state");

      fake.deferNextLifecycle("prompt");
      yield* turn.steer("Continue after settlement");
      const steeredPrompt = yield* fake.takeRequest("prompt");
      yield* fake.resolveDeferredState(IDLE_STATE_PATCH);

      yield* fake.emitAll(
        pi.agentStart,
        pi.assistantStart,
        pi.textEnd("Recovered"),
        pi.assistantEnd("Recovered"),
      );
      assert.equal(
        (yield* awaitItem(harness, "assistant_message", (i) => i.streaming === false)).text,
        "Recovered",
      );

      fake.queueState(IDLE_STATE_PATCH);
      yield* fake.emitAll(
        pi.promptAck({ id: steeredPrompt["id"], data: { disposition: "started" } }),
        pi.settled(),
      );
      yield* fake.takeRequest("get_state");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );
});

describe("PiRpc framing", () => {
  it.effect("reassembles records and warns when dropping oversized records", () => {
    const warnings: Array<ReadonlyArray<unknown>> = [];
    const warned = Deferred.makeUnsafe<void>();
    const logCapture = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn" && Array.isArray(message)) {
        warnings.push(message);
        Deferred.doneUnsafe(warned, Effect.void);
      }
    });
    return Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(makeFakeChildHandle({ stdout: Stream.fromQueue(stdout) })),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const push = (text: string) =>
        Queue.offer(stdout, new TextEncoder().encode(text)).pipe(Effect.asVoid);
      yield* push('{"type":"agent_');
      yield* push('start"}\r\n{"type":"agent_settled"}\nnot json\n{"type":"queue_update"}\n');

      const head = '{"type":"must_not_emit","text":"';
      yield* push(head);
      const chunk = new TextEncoder().encode("x".repeat(8 * 1024 * 1024));
      for (let i = 0; i < 32; i++) yield* Queue.offer(stdout, chunk);
      yield* Deferred.await(warned);
      yield* push('"}\n{"type":"after_oversized"}\n');

      for (const expected of ["agent_start", "agent_settled", "queue_update", "after_oversized"]) {
        assert.equal((yield* Queue.take(connection.events))["type"], expected);
      }
      assert.lengthOf(warnings, 1);
      const [text, annotations] = warnings[0] ?? [];
      assert.equal(text, "Dropping oversized pi stdout record.");
      assert.deepEqual(annotations, {
        recordLength: head.length + 28 * chunk.length,
        maxRecordLength: 232084864,
      });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(NodeServices.layer, Logger.layer([logCapture], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("fails the pending request when its response is oversized instead of timing out", () =>
    Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const requested = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeFakeChildHandle({
            stdin: Sink.forEach(() => Deferred.succeed(requested, undefined)),
            stdout: Stream.fromQueue(stdout),
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const listing = yield* connection
        .request({ type: "get_entries" }, 15_000)
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(requested);
      const push = (text: string) =>
        Queue.offer(stdout, new TextEncoder().encode(text)).pipe(Effect.asVoid);
      yield* push(
        '{"id":"t3-0","type":"response","command":"get_entries","success":true,"data":{"entries":[{"text":"',
      );
      const chunk = new TextEncoder().encode("x".repeat(8 * 1024 * 1024));
      for (let i = 0; i < 32; i++) yield* Queue.offer(stdout, chunk);
      yield* push('"}]}}\n{"type":"after_oversized"}\n');
      assert.equal((yield* Queue.take(connection.events))["type"], "after_oversized");

      yield* TestClock.adjust(Duration.millis(15_000));
      const exit = yield* Fiber.join(listing);
      assert.isTrue(Exit.isFailure(exit));
      const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      assert.notInstanceOf(error, PiRpcTimeoutError);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("PiRpc early process exit", () => {
  it.effect.each([
    {
      name: "a silent exit",
      chunks: [],
      closes: true,
      expected: undefined,
    },
    {
      name: "a later unrelated error",
      chunks: [
        "Error: This extension ctx is stale after session replacement.\nTypeError: super-secret\n",
      ],
      closes: true,
      expected: undefined,
    },
    {
      name: "stale extension while another process holds stderr open",
      chunks: [
        "Error: This extension ctx is ",
        "stale after session replacement or reload.\r\n    at /private/extension.js\nAPI_KEY=super-secret\n",
      ],
      closes: false,
      expected: /extension used an outdated session/,
    },
    {
      name: "a file blocking directory creation",
      chunks: ["Error: ENOTDIR: ", "not a directory, mkdir '/private/super-secret'"],
      closes: true,
      expected: /could not create a directory/,
    },
  ])("reports the exit code for $name without copying stderr", ({ chunks, closes, expected }) =>
    Effect.gen(function* () {
      const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(1));
      const stdoutClosed = yield* Deferred.make<void>();
      const stderr = yield* Queue.unbounded<Uint8Array, Cause.Done>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeFakeChildHandle({
            exitCode,
            exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
            stdout: Stream.fromEffectDrain(Deferred.succeed(stdoutClosed, undefined)),
            stderr: Stream.fromQueue(stderr),
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      yield* connection.exited;
      yield* Deferred.await(stdoutClosed);
      for (const chunk of chunks) yield* Queue.offer(stderr, new TextEncoder().encode(chunk));
      if (closes) yield* Queue.end(stderr);
      const error = yield* Queue.take(connection.events).pipe(Effect.flip);
      assert.deepInclude(error, {
        _tag: "PiRpcError",
        operation: "read",
        detail: "pi process exited with code 1",
      });
      if (expected) assert.match(error.message, expected);
      else assert.equal(error.message, "Pi RPC read failed: pi process exited with code 1.");
      for (const secret of ["API_KEY", "super-secret", "/private", "extension ctx"]) {
        assert.notInclude(error.detail ?? "", secret);
        assert.notInclude(error.message, secret);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("PiRpc teardown", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "returns once the pi process group exits instead of waiting out the grace",
    () =>
      Effect.gen(function* () {
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const childExit = yield* Deferred.make<
          ChildProcessSpawner.ExitCode,
          PlatformError.PlatformError
        >();
        const spawner = ChildProcessSpawner.make((command) =>
          realSpawner
            .spawn(command)
            .pipe(
              Effect.tap((handle) =>
                handle.exitCode.pipe(Deferred.into(childExit), Effect.forkDetach),
              ),
            ),
        );
        const scope = yield* Scope.make();
        const connection = yield* makePiRpcConnection({
          command: process.execPath,
          args: [
            "-e",
            'process.on("SIGTERM",()=>process.exit(0));process.stdin.resume();' +
              'process.stdout.write(\'{"type":"ready"}\\n\');',
          ],
          cwd: undefined,
          env: {},
        }).pipe(
          Scope.provide(scope),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        assert.equal((yield* Queue.take(connection.events))["type"], "ready");

        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(childExit);
        yield* TestClock.adjust(Duration.millis(999));
        const closedBeforeGrace = closing.pollUnsafe() !== undefined;
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Fiber.join(closing);
        assert.isTrue(closedBeforeGrace);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
