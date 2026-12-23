import { assert, it } from "@effect/vitest";
import { type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { compileCommandProgressHint } from "@t3tools/shared/commandProgress";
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
    "status" | "output" | "exitCode" | "savedOutputPath"
  > & {
    readonly driver?: ProviderDriverKind;
    readonly startedAt?: DateTime.Utc;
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
      runId: null,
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

const subscribeFrames = (threadId: ThreadId, mode?: "progress" | "background") =>
  Effect.gen(function* () {
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const frames = yield* Queue.unbounded<OrchestrationV2CommandOutputFrame | "ended">();
    yield* hub.subscribe({ threadId, itemId: ITEM_ID, ...(mode ? { mode } : {}) }).pipe(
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
          savedOutputPath: "/logs/output.txt",
        });
        const final = yield* takeFrame(frames);
        assert.deepEqual(final, {
          kind: "replace",
          text: "building\n100%\ndone\n",
          savedOutputPath: "/logs/output.txt",
          truncated: false,
          running: false,
        });
        assert.equal(yield* Queue.take(frames), "ended");
      }),
  );

  it.effect(
    "a backgrounded command's settled row keeps streaming its live tail and text-free progress",
    () =>
      Effect.gen(function* () {
        const hub = yield* CommandOutputHub.CommandOutputHub;
        const threadId = yield* seedThread;
        // Claude settles a backgrounded call's row as soon as it returns its task id.
        yield* writeCommandItem(threadId, {
          status: "completed",
          exitCode: 0,
          output: "Command running in background with ID: b1.",
        });
        yield* hub.finish({ threadId, itemId: ITEM_ID });
        const output = yield* subscribeFrames(threadId, "background");
        assert.deepInclude(yield* takeFrame(output), { text: "", running: true });
        const frames = yield* subscribeFrames(threadId, "progress");
        assert.deepEqual(yield* takeFrame(frames), {
          kind: "progress",
          text: "",
          truncated: false,
          running: true,
        });

        yield* TestClock.adjust("1 second");
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "[1/30] step\n" });
        assert.deepEqual((yield* takeFrame(frames)).progress, {
          lastLine: "[1/30] step",
          quietMs: 0,
        });

        yield* TestClock.adjust("1 second");
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "[2/30] step\n" });
        const confirmed = yield* takeFrame(frames);
        assert.equal(confirmed.text, "");
        assert.deepInclude(confirmed.progress, { current: 2, total: 30, recognizer: "generic" });
        yield* TestClock.adjust("6 seconds");
        yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "[5/30] step\n" });
        assert.deepInclude((yield* takeFrame(frames)).progress, { etaSeconds: 50, rate: 0.5 });
        const live = yield* takeFrame(output);
        assert.isTrue(live.running);
        assert.include(live.text, "[1/30] step");
      }),
  );

  it.effect("an agent's progress hint reads a count no recognizer knows, but is not output", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      const frames = yield* subscribeFrames(threadId, "progress");
      yield* takeFrame(frames);
      const hint = compileCommandProgressHint({
        template: "processed {done}",
        total: 1900,
        noun: "scans",
      });
      assert.isFalse("error" in hint);
      if ("error" in hint) return;

      yield* hub.setProgressHint({ threadId, itemId: ITEM_ID, hint });
      yield* TestClock.adjust("1 second");
      // A quiet time here would warn about a command that never printed.
      assert.isUndefined((yield* takeFrame(frames)).progress?.quietMs);

      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "processed 380\n" });
      yield* TestClock.adjust("1 second");
      assert.deepEqual((yield* takeFrame(frames)).progress, {
        fraction: 0.2,
        current: 380,
        total: 1900,
        unit: "items",
        noun: "scans",
        lastLine: "processed 380",
        recognizer: "hint",
        quietMs: 1000,
      });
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
      const steps = (count: number) =>
        Array.from({ length: count }, (_, index) => `[${index + 1}/30] step\n`).join("");
      yield* writeCommandItem(threadId, { status: "running", output: steps(1) });
      const frames = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(frames)).text, steps(1));
      yield* TestClock.adjust("1 second");
      yield* writeCommandItem(threadId, { status: "running", output: steps(2) });
      const update = yield* takeFrame(frames);
      assert.deepEqual(update, {
        kind: "replace",
        text: steps(2),
        truncated: false,
        running: true,
      });

      // A collapsed row's progress reads the same snapshots, which never arrive as appends; a
      // generic count still confirms across two of them.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const progress = yield* subscribeFrames(threadId, "progress");
          assert.equal((yield* takeFrame(progress)).progress?.lastLine, "[2/30] step");
          yield* writeCommandItem(threadId, { status: "running", output: steps(3) });
          yield* TestClock.adjust("1 second");
          assert.include((yield* takeFrame(progress)).progress, { current: 3, total: 30 });
        }),
      );
      assert.equal((yield* takeFrame(frames)).text, steps(3));

      // Reopening on output already seen keeps how long the command has been quiet.
      yield* TestClock.adjust("2 minutes");
      yield* Effect.scoped(
        Effect.gen(function* () {
          const progress = yield* subscribeFrames(threadId, "progress");
          assert.isAtLeast((yield* takeFrame(progress)).progress?.quietMs ?? 0, 120_000);
        }),
      );

      // Output from other commands can evict this one's progress state; reopening still reads it.
      const hub = yield* CommandOutputHub.CommandOutputHub;
      for (let index = 0; index < 64; index += 1) {
        yield* hub.append({
          threadId,
          itemId: TurnItemId.make(`turn-item:other-${index}`),
          chunk: "x",
        });
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          const progress = yield* subscribeFrames(threadId, "progress");
          assert.equal((yield* takeFrame(progress)).progress?.lastLine, "[3/30] step");
        }),
      );

      // Output keeps following snapshots once no progress viewer feeds them.
      yield* writeCommandItem(threadId, { status: "running", output: steps(4) });
      yield* TestClock.adjust("1 second");
      assert.equal((yield* takeFrame(frames)).text, steps(4));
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
