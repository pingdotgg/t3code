import { assert, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2CommandProgressFrame,
  type OrchestrationV2TurnItem,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  normalizeTerminalOutput,
  TERMINAL_OUTPUT_TAIL_CHARS,
  type TerminalOutputState,
} from "@t3tools/shared/terminalOutput";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provide(layerTestDatabase));
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);
const layerTest = Layer.mergeAll(
  layerTestStores,
  layerTestEventSink,
  IdAllocator.layer,
  CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerTestEventSink, layerTestStores))),
).pipe(Layer.provide(NodeCrypto.layerSecureRandom));

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ITEM_ID = TurnItemId.make("turn-item:command");

function applyFrame(
  state: TerminalOutputState,
  frame: OrchestrationV2CommandOutputFrame,
): TerminalOutputState {
  return frame.kind === "replace"
    ? appendTerminalOutput({ ...EMPTY_TERMINAL_OUTPUT, truncated: frame.truncated }, frame.text)
    : appendTerminalOutput(state, frame.text);
}

const seedThread = Effect.gen(function* () {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const projectId = yield* idAllocator.allocate.project({ fixtureName: "command-output" });
  const threadId = yield* idAllocator.allocate.thread({ fixtureName: "command-output", projectId });
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Command output",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    branchPullRequest: null,
    activeOrderKey: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  return threadId;
});

const writeCommandItem = (
  threadId: ThreadId,
  fields: Pick<
    Extract<OrchestrationV2TurnItem, { type: "command_execution" }>,
    "status" | "output" | "exitCode"
  > & {
    readonly driver?: ProviderDriverKind;
    readonly startedAt?: DateTime.Utc;
    readonly runId?: RunId;
  },
) =>
  Effect.gen(function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const { driver = CODEX_DRIVER, startedAt = yield* DateTime.now, ...itemFields } = fields;
    const settled = fields.status !== "running";
    const item: OrchestrationV2TurnItem = {
      id: ITEM_ID,
      threadId,
      runId: fields.runId ?? null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: { driver, nativeId: "tool-1", strength: "strong" },
      parentItemId: null,
      ordinal: 1,
      title: null,
      startedAt,
      completedAt: settled ? startedAt : null,
      updatedAt: startedAt,
      type: "command_execution",
      input: "yes | head -n 1000000",
      ...itemFields,
    };
    yield* eventSink.write({
      events: [
        {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "turn-item.updated",
          threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: startedAt,
          payload: item,
        },
      ],
    });
    return item;
  });

const subscribeFrames = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const frames = yield* Queue.unbounded<OrchestrationV2CommandOutputFrame | "ended">();
    yield* hub.subscribe({ threadId, itemId: ITEM_ID }).pipe(
      Stream.runForEach((frame) => Queue.offer(frames, frame)),
      Effect.andThen(Queue.offer(frames, "ended")),
      Effect.forkScoped,
    );
    return frames;
  });

const takeFrame = (frames: Queue.Queue<OrchestrationV2CommandOutputFrame | "ended">) =>
  Queue.take(frames).pipe(
    Effect.filterOrElse(
      (frame) => !(frame === "ended"),
      (_frame) => Effect.die("command output stream ended early"),
    ),
  );

const layer = it.layer(layerTest);

layer("CommandOutputHub", (it) => {
  it.effect(
    "a late subscriber gets the running tail, then live appends, then the final output",
    () =>
      Effect.gen(function* () {
        const hub = yield* CommandOutputHub.CommandOutputHub;
        const threadId = yield* seedThread;
        yield* writeCommandItem(threadId, { status: "running" });
        yield* hub.append({
          threadId,
          itemId: ITEM_ID,
          chunk: "\u001b[32mbuilding\u001b[0m\n10%",
        });
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\r55%\u001b[3" });

        const frames = yield* subscribeFrames(threadId);
        const first = yield* takeFrame(frames);
        assert.equal(first.kind, "replace");
        assert.isTrue(first.running);
        let client = applyFrame(EMPTY_TERMINAL_OUTPUT, first);
        assert.equal(client.text, "\u001b[0;32mbuilding\u001b[0m\n55%");

        yield* TestClock.adjust("1 second");
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "1m" });
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\r100%\u001b[0m\ndone\n" });
        const append = yield* takeFrame(frames);
        assert.equal(append.kind, "append");
        client = applyFrame(client, append);
        assert.equal(
          client.text,
          normalizeTerminalOutput(
            "\u001b[32mbuilding\u001b[0m\n10%\r55%\u001b[31m\r100%\u001b[0m\ndone\n",
          ).text,
        );

        yield* TestClock.adjust("1 second");
        yield* writeCommandItem(threadId, {
          status: "completed",
          exitCode: 0,
          output: "building\n100%\ndone\n",
        });
        const final = yield* takeFrame(frames);
        assert.deepEqual(final, {
          kind: "replace",
          text: "building\n100%\ndone\n",
          truncated: false,
          running: false,
        });
        assert.equal(yield* Queue.take(frames), "ended");
      }),
  );

  it.effect("a row that is not a known command fails instead of waiting forever", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      const error = yield* hub
        .subscribe({ threadId, itemId: ITEM_ID })
        .pipe(Stream.runDrain, Effect.flip);
      assert.equal(error._tag, "OrchestrationV2CommandOutputError");
      assert.equal(error.message, "No such command.");
    }),
  );

  it.effect("a viewer whose command was evicted for newer ones is resynced, not appended to", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "abc" });
      const frames = yield* subscribeFrames(threadId);
      let client = applyFrame(EMPTY_TERMINAL_OUTPUT, yield* takeFrame(frames));
      assert.equal(client.text, "abc");
      for (let index = 0; index < 64; index += 1) {
        yield* hub.append({
          threadId,
          itemId: TurnItemId.make(`turn-item:other-${index}`),
          chunk: "x",
        });
      }
      yield* TestClock.adjust("1 second");
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "\rX" });
      const next = yield* takeFrame(frames);
      assert.equal(next.kind, "replace");
      client = applyFrame(client, next);
      assert.equal(client.text, "X");
    }),
  );

  it.effect("a thread's progress follows the counts its running commands print", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      const frames = yield* Queue.unbounded<OrchestrationV2CommandProgressFrame>();
      yield* hub.subscribeProgress(threadId).pipe(
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.forkScoped,
      );
      assert.deepStrictEqual(yield* Queue.take(frames), { items: [] });

      yield* TestClock.adjust("1 second");
      yield* hub.append({
        threadId,
        itemId: ITEM_ID,
        chunk: " ✓ guard.spec.ts (4)\n❯ refresh.spec.ts 24/31",
      });
      assert.deepStrictEqual(yield* Queue.take(frames), {
        items: [{ itemId: ITEM_ID, completed: 24, total: 31 }],
      });

      yield* TestClock.adjust("1 second");
      yield* hub.finish({ threadId, itemId: ITEM_ID });
      assert.deepStrictEqual(yield* Queue.take(frames), { items: [] });

      yield* TestClock.adjust("1 second");
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "❯ refresh.spec.ts 25/31" });
      assert.deepStrictEqual(yield* Queue.take(frames), {
        items: [{ itemId: ITEM_ID, completed: 25, total: 31 }],
      });

      // Newer commands in another thread evict this one's tail, and its count with it.
      yield* TestClock.adjust("1 second");
      const otherThreadId = ThreadId.make("thread-other");
      for (let index = 0; index < 64; index += 1) {
        yield* hub.append({
          threadId: otherThreadId,
          itemId: TurnItemId.make(`turn-item:other-${index}`),
          chunk: "x",
        });
      }
      assert.deepStrictEqual(yield* Queue.take(frames), { items: [] });
    }),
  );

  it.effect("command progress follows persisted snapshots through settlement", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running", output: "snapshot 12/20" });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      assert.equal((yield* store.getThreadShell(threadId))?.hasRunningCommand, true);
      const frames = yield* Queue.unbounded<OrchestrationV2CommandProgressFrame>();
      yield* hub.subscribeProgress(threadId).pipe(
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.forkScoped,
      );
      assert.deepStrictEqual(yield* Queue.take(frames), {
        items: [
          { itemId: ITEM_ID, commandLabel: "yes | head -n 1000000", completed: 12, total: 20 },
        ],
      });
      yield* TestClock.adjust("1 second");
      yield* writeCommandItem(threadId, { status: "running", output: "snapshot 15/20" });
      assert.deepStrictEqual(yield* Queue.take(frames), {
        items: [
          { itemId: ITEM_ID, commandLabel: "yes | head -n 1000000", completed: 15, total: 20 },
        ],
      });
      yield* TestClock.adjust("1 second");
      yield* writeCommandItem(threadId, {
        status: "completed",
        output: "snapshot 20/20",
        exitCode: 0,
      });
      assert.equal((yield* store.getThreadShell(threadId))?.hasRunningCommand, undefined);
      assert.deepStrictEqual(yield* Queue.take(frames), { items: [] });
    }),
  );

  it.effect("hides the command progress of rolled-back runs for live and new subscribers", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      const sink = yield* EventSink.EventSinkV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const now = yield* DateTime.now;
      const run = {
        id: RunId.make("run:command"),
        threadId,
        ordinal: 1,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        providerThreadId: ProviderThreadId.make("provider-thread:command"),
        userMessageId: MessageId.make("message:command"),
        rootNodeId: NodeId.make("node:command"),
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      } satisfies OrchestrationV2Run;
      const writeRun = (status: OrchestrationV2Run["status"]) =>
        ids.allocate.event({ threadId }).pipe(
          Effect.flatMap((id) =>
            sink.write({
              events: [
                {
                  id,
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  nodeId: run.rootNodeId,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...run, status },
                },
              ],
            }),
          ),
        );
      yield* writeRun("completed");
      yield* writeCommandItem(threadId, {
        runId: run.id,
        status: "running",
        output: "snapshot 12/20",
      });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "snapshot 13/20" });
      const frames = yield* Queue.unbounded<OrchestrationV2CommandProgressFrame>();
      yield* hub.subscribeProgress(threadId).pipe(
        Stream.runForEach((frame) => Queue.offer(frames, frame)),
        Effect.forkScoped,
      );
      assert.deepEqual(yield* Queue.take(frames), {
        items: [
          { itemId: ITEM_ID, commandLabel: "yes | head -n 1000000", completed: 13, total: 20 },
        ],
      });
      yield* writeRun("rolled_back");
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* Queue.take(frames), { items: [] });
      const initial = yield* hub.subscribeProgress(threadId).pipe(Stream.runHead);
      assert.deepEqual(Option.getOrUndefined(initial), { items: [] });
    }),
  );

  it.effect("a finished command sends only its bounded final output", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread;
      const huge = Array.from({ length: 400_000 }, (_, index) => `line ${index}`).join("\n");
      yield* writeCommandItem(threadId, { status: "failed", exitCode: 1, output: huge });
      const frames = yield* subscribeFrames(threadId);
      const final = yield* takeFrame(frames);
      assert.equal(final.kind, "replace");
      assert.isFalse(final.running);
      assert.isTrue(final.truncated);
      assert.isAtMost(final.text.length, TERMINAL_OUTPUT_TAIL_CHARS);
      assert.isTrue(final.text.endsWith("line 399999"));
      assert.equal(yield* Queue.take(frames), "ended");
    }),
  );

  it.effect("providers that only report output in item snapshots still stream", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running", output: "step 1\n" });
      const frames = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(frames)).text, "step 1\n");
      yield* TestClock.adjust("1 second");
      yield* writeCommandItem(threadId, { status: "running", output: "step 1\nstep 2\n" });
      const update = yield* takeFrame(frames);
      assert.deepEqual(update, {
        kind: "replace",
        text: "step 1\nstep 2\n",
        truncated: false,
        running: true,
      });
    }),
  );

  it.effect("an interrupted command ends the stream with the output it printed", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "waiting for server\n" });
      const frames = yield* subscribeFrames(threadId);
      yield* takeFrame(frames);
      yield* TestClock.adjust("1 second");
      // Some providers omit stopped-command output; the live tail is released before the settled item persists.
      yield* hub.finish({ threadId, itemId: ITEM_ID });
      yield* writeCommandItem(threadId, { status: "interrupted" });
      const final = yield* takeFrame(frames);
      assert.deepEqual(final, {
        kind: "replace",
        text: "waiting for server\n",
        truncated: false,
        running: false,
      });
      assert.equal(yield* Queue.take(frames), "ended");
    }),
  );

  it.effect("a replacing delta resets a stale live tail without duplicating output", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "retained\n" });
      const existing = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(existing)).text, "retained\n");
      // Queue a throttled append so we verify replace clears pendingAppend before flushing.
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "stale\n" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "retained\nmore\n", replace: true });
      yield* TestClock.adjust("1 second");
      assert.deepEqual(yield* takeFrame(existing), {
        kind: "replace",
        text: "retained\nmore\n",
        truncated: false,
        running: true,
      });
      const late = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(late)).text, "retained\nmore\n");
    }),
  );

  it.effect("an item read gets a running command's live tail, not a settled one's", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      const running = yield* writeCommandItem(threadId, { status: "running", output: "first\n" });
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "first\nready\n" });
      assert.deepInclude(yield* hub.withLiveOutput(running), { output: "first\nready\n" });
      yield* hub.finish({ threadId, itemId: ITEM_ID });
      assert.deepInclude(yield* hub.withLiveOutput(running), { output: "first\nready\n" });
      const settled = { ...running, status: "completed" as const, output: "done\n" };
      assert.equal(yield* hub.withLiveOutput(settled), settled);
    }),
  );
});
