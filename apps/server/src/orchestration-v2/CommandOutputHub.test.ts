import { assert, it } from "@effect/vitest";
import { type ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2AppThread,
  OrchestrationV2CommandOutputFrame,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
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
import * as Schema from "effect/Schema";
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
    ? appendTerminalOutput(
        { ...EMPTY_TERMINAL_OUTPUT, truncated: frame.truncated, lineOffset: frame.lineOffset },
        frame.text,
      )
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
        assert.equal(client.text, "\u001b[32mbuilding\u001b[0m\n55%");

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

  it.effect("a late subscriber resumes a cursor inside the cropped prefix", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      const target = { threadId, itemId: ITEM_ID };
      const line = "..Status: streaming | ".padEnd(TERMINAL_OUTPUT_TAIL_CHARS + 2, ".");
      const codec = Schema.fromJsonString(OrchestrationV2CommandOutputFrame);
      const roundtrip = (frame: OrchestrationV2CommandOutputFrame) =>
        Schema.encodeEffect(codec)(frame).pipe(Effect.flatMap(Schema.decodeEffect(codec)));
      for (const chunk of line.match(/.{1,16384}/gu)!) {
        yield* hub.append({ ...target, chunk });
      }
      yield* hub.append({ ...target, chunk: "\u001b[1G" });
      const frames = yield* subscribeFrames(threadId);
      const first = yield* roundtrip(yield* takeFrame(frames));
      assert.deepInclude(first, { kind: "replace", lineOffset: 2, running: true, truncated: true });
      const client = applyFrame(EMPTY_TERMINAL_OUTPUT, first);
      yield* TestClock.adjust("1 second");
      yield* hub.append({ ...target, chunk: "X" });
      const next = yield* takeFrame(frames);
      assert.equal(next.kind, "append");
      assert.equal(applyFrame(client, next).text, line.slice(2));

      // A trailing carriage return keeps the pending prefix redraw for late subscribers.
      yield* hub.append({ ...target, chunk: "\rOK\r" });
      const redrawFrames = yield* subscribeFrames(threadId);
      const redrawFirst = yield* roundtrip(yield* takeFrame(redrawFrames));
      assert.deepInclude(redrawFirst, {
        kind: "replace",
        lineOffset: 2,
        running: true,
        truncated: true,
      });
      const redrawClient = applyFrame(EMPTY_TERMINAL_OUTPUT, redrawFirst);
      yield* TestClock.adjust("1 second");
      yield* hub.append({ ...target, chunk: "\u001b[2C\u001b[K" });
      const redrawNext = yield* takeFrame(redrawFrames);
      assert.equal(redrawNext.kind, "append");
      assert.equal(applyFrame(redrawClient, redrawNext).text, "OK");

      // Erasing the entire cropped line clears lineOffset before a subsequent rewrite.
      yield* hub.append({ ...target, chunk: line, replace: true });
      yield* hub.append({ ...target, chunk: "\u001b[2K" });
      const erasedFrames = yield* subscribeFrames(threadId);
      const erasedFirst = yield* roundtrip(yield* takeFrame(erasedFrames));
      assert.equal(erasedFirst.kind, "replace");
      assert.isUndefined(erasedFirst.lineOffset);
      const erasedClient = applyFrame(EMPTY_TERMINAL_OUTPUT, erasedFirst);
      yield* TestClock.adjust("1 second");
      yield* hub.append({ ...target, chunk: "\rX" });
      const erasedNext = yield* takeFrame(erasedFrames);
      assert.equal(erasedNext.kind, "append");
      assert.equal(applyFrame(erasedClient, erasedNext).text, "X");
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
      yield* hub.append({ threadId, itemId: ITEM_ID, chunk: "", replace: true });
      yield* TestClock.adjust("1 second");
      assert.equal((yield* takeFrame(existing)).text, "");
      assert.equal((yield* takeFrame(late)).text, "");
    }),
  );

  it.effect("recovers an evicted tail for existing and late viewers on the next append", () =>
    Effect.gen(function* () {
      const hub = yield* CommandOutputHub.CommandOutputHub;
      const threadId = yield* seedThread;
      yield* writeCommandItem(threadId, { status: "running" });
      const target = { threadId, itemId: ITEM_ID };
      yield* hub.append({ ...target, chunk: "start", replace: true });
      const existing = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(existing)).text, "start");
      let reads = 0;
      const snapshot = () => {
        reads++;
        return "start middle end";
      };
      yield* hub.append({ ...target, chunk: " middle", snapshot });
      assert.equal(reads, 0);
      for (let i = 0; i < 64; i++) {
        yield* hub.append({ threadId, itemId: TurnItemId.make("other-" + i), chunk: "busy" });
      }
      yield* hub.append({ ...target, chunk: " end", snapshot });
      yield* TestClock.adjust("1 second");
      assert.equal((yield* takeFrame(existing)).text, "start middle end");
      const late = yield* subscribeFrames(threadId);
      assert.equal((yield* takeFrame(late)).text, "start middle end");
      assert.equal(reads, 1);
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
