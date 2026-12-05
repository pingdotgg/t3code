import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
} from "./orchestrationV2Projection.ts";
import type { ThreadStructure, ThreadStructureVisibleTurnItem } from "./models.ts";
import {
  createEnvironmentThreadDetailAtoms,
  deriveWorkspaceMutationId,
  sameThreadStructure,
} from "./threadDetail.ts";
import { deriveThreadStructureRuntime } from "./threadExecution.ts";
import { mergeOlderHistoryIntoProjection } from "./threadHistoryMerge.ts";
import { EMPTY_ENVIRONMENT_THREAD_STATE } from "./threadState.ts";

const later = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");

const assistant: OrchestrationV2TurnItem = {
  id: TurnItemId.make("item-assistant"),
  threadId: v2ThreadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running",
  title: null,
  startedAt: v2Now,
  completedAt: null,
  updatedAt: v2Now,
  type: "assistant_message",
  messageId: MessageId.make("message-assistant"),
  text: "Hel",
  streaming: true,
};

const assistantMessage: OrchestrationV2ConversationMessage = {
  createdBy: "agent",
  creationSource: "provider",
  id: MessageId.make("message-assistant"),
  threadId: v2ThreadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  role: "assistant",
  text: "Hel",
  attachments: [],
  streaming: true,
  createdAt: v2Now,
  updatedAt: v2Now,
};

function withItem(
  item: OrchestrationV2TurnItem,
  updatedAt = v2Now,
  message: OrchestrationV2ConversationMessage = assistantMessage,
) {
  return {
    ...v2Projection,
    messages: [message],
    turnItems: [item],
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
        item,
      },
    ],
    updatedAt,
  };
}

function withOpens(
  projection: OrchestrationV2ThreadProjection,
  opens: NonNullable<OrchestrationV2ThreadProjection["thread"]["opens"]>,
): OrchestrationV2ThreadProjection {
  return { ...projection, thread: { ...projection.thread, opens } };
}

describe("sameThreadStructure", () => {
  const before = withItem(assistant);

  it("holds through streamed text", () => {
    const next = withItem({ ...assistant, text: "Hello", updatedAt: later }, later, {
      ...assistantMessage,
      text: "Hello",
      updatedAt: later,
    });
    expect(sameThreadStructure(before, next)).toBe(true);
  });

  it("sees the item finish streaming", () => {
    const next = withItem({ ...assistant, text: "Hello", streaming: false, status: "completed" });
    expect(sameThreadStructure(before, next)).toBe(false);
    const message = { ...assistantMessage, text: "Hello", streaming: false };
    expect(sameThreadStructure(before, withItem(assistant, v2Now, message))).toBe(false);
  });

  it("sees a new item", () => {
    const next = { ...before, turnItems: [assistant, { ...assistant, id: TurnItemId.make("b") }] };
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("sees other fields change on a streaming item", () => {
    const next = withItem({ ...assistant, text: "Hello", title: "Answer" });
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("holds through a visit mark", () => {
    const thread = { ...before.thread, lastVisitedAt: later, updatedAt: later };
    expect(sameThreadStructure(before, { ...before, thread })).toBe(true);
  });

  it("holds through a recorded open", () => {
    const opened = withOpens(before, { openedAt: 1_000, score: 1, picks: [] });
    // First open adds the optional `opens` key that newly created threads omit.
    expect(sameThreadStructure(before, opened)).toBe(true);
    const reopened = withOpens(before, {
      openedAt: 2_000,
      score: 1.9,
      picks: [{ query: "bench", at: 2_000 }],
    });
    expect(sameThreadStructure(opened, reopened)).toBe(true);
    // The server answers an open with its visit mark in the same update.
    const thread = { ...reopened.thread, lastVisitedAt: later, updatedAt: later };
    expect(sameThreadStructure(opened, { ...reopened, thread })).toBe(true);
    // Dropping `opens` while adding another optional field must still look like a structural change.
    expect(
      sameThreadStructure(opened, {
        ...before,
        thread: { ...before.thread, titleRenamed: true },
      }),
    ).toBe(false);
  });

  it("sees other thread changes", () => {
    const thread = { ...before.thread, title: "Renamed" };
    expect(sameThreadStructure(before, { ...before, thread })).toBe(false);
  });

  it("sees changes outside the turn items", () => {
    expect(sameThreadStructure(before, { ...before, runs: [] })).toBe(false);
  });
});

it("exposes a thread sync error as data and clears it on recovery", () => {
  const state = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE));
  const details = createEnvironmentThreadDetailAtoms(() => state);
  const ref = { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId };
  const error = details.errorAtom(ref);
  const registry = AtomRegistry.make();
  const unmount = registry.mount(error);
  try {
    expect(registry.get(error)).toBeNull();
    const failure = "Connection interrupted";
    registry.set(
      state,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, error: Option.some(failure) }),
    );
    expect(registry.get(error)).toBe(failure);
    registry.set(state, AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, status: "live" }));
    expect(registry.get(error)).toBeNull();
  } finally {
    unmount();
    registry.dispose();
  }
});

describe("lastVisitedAtAtom", () => {
  it("follows a visit mark the quiet thread holds through", () => {
    const projection = withItem(assistant);
    const state = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => state);
    const ref = { environmentId: EnvironmentId.make("env"), threadId: v2ThreadId };
    const registry = AtomRegistry.make();
    const unmountQuiet = registry.mount(details.quietThreadAtom(ref));
    const unmountVisit = registry.mount(details.lastVisitedAtAtom(ref));
    const quietBefore = registry.get(details.quietThreadAtom(ref));

    const visited = { ...projection, thread: { ...projection.thread, lastVisitedAt: later } };
    registry.set(
      state,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(visited) }),
    );

    expect(registry.get(details.quietThreadAtom(ref))).toBe(quietBefore);
    expect(registry.get(details.lastVisitedAtAtom(ref))).toBe(later);
    unmountQuiet();
    unmountVisit();
    registry.dispose();
  });
});

describe("quietThreadAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  function setup(initial: OrchestrationV2ThreadProjection) {
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const quietAtom = createEnvironmentThreadDetailAtoms(() => stateAtom).quietThreadAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(quietAtom);
    return {
      read: () => registry.get(quietAtom),
      [Symbol.dispose]: () => registry.dispose(),
      push: (projection: OrchestrationV2ThreadProjection | null) =>
        registry.set(
          stateAtom,
          AsyncResult.success({
            ...EMPTY_ENVIRONMENT_THREAD_STATE,
            data: Option.fromNullishOr(projection),
          }),
        ),
    };
  }

  it("keeps the same value through streamed text", () => {
    const thread = setup(withItem(assistant));
    const first = thread.read();
    thread.push(withItem({ ...assistant, text: "Hello", updatedAt: later }, later));
    thread.push(withItem({ ...assistant, text: "Hello there", updatedAt: later }, later));
    expect(thread.read()).toBe(first);
  });

  it("passes a structure change on", () => {
    const thread = setup(withItem(assistant));
    const first = thread.read();
    thread.push(withItem({ ...assistant, text: "Hello", updatedAt: later }, later));
    thread.push(withItem({ ...assistant, text: "Hello", status: "completed", streaming: false }));
    const next = thread.read();
    expect(next).not.toBe(first);
    expect(next?.projection.turnItems[0]).toMatchObject({ status: "completed", streaming: false });
  });

  it("discards structure held before the thread resets", () => {
    const initial = withItem(assistant);
    using thread = setup(initial);
    const first = thread.read();
    thread.push(replaceItem(initial, { ...assistant, text: "Hello" }));
    expect(thread.read()).toBe(first);
    thread.push(null);
    expect(thread.read()).toBeNull();
    const reset = withItem({ ...assistant, title: "Restored", text: "New snapshot" });
    thread.push(reset);
    expect(thread.read()).not.toBe(first);
    expect(thread.read()?.projection.turnItems[0]).toMatchObject({ title: "Restored" });
    thread.push(replaceItem(reset, { ...assistant, title: "Restored", text: "More text" }));
    expect(thread.read()?.projection.turnItems[0]).toMatchObject({ title: "Restored" });
  });

  it("leaves out the fields that streaming moves", () => {
    const thread = setup(withItem(assistant));
    const projection = thread.read()?.projection;
    expect(projection).not.toHaveProperty("updatedAt");
    expect(projection?.thread).not.toHaveProperty("updatedAt");
    expect(projection?.thread).not.toHaveProperty("lastVisitedAt");
    expect(projection?.turnItems[0]).not.toHaveProperty("text");
    expect(projection?.turnItems[0]).not.toHaveProperty("updatedAt");
    expect(projection?.visibleTurnItems[0]?.item).not.toHaveProperty("text");
    expect(projection?.visibleTurnItems[0]?.item).toMatchObject({
      messageId: assistant.messageId,
      streaming: true,
    });
  });
});

describe("timelineVisibleTurnItemsAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  it("holds through streamed assistant text while the message reads its own text", () => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem(assistant)),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const textAtom = details.assistantMessageTextAtom(ref, assistant.id);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    registry.mount(textAtom);
    const push = (item: OrchestrationV2TurnItem) =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem(item, later)),
        }),
      );
    const first = registry.get(timelineAtom);

    push({ ...assistant, text: "Hello", updatedAt: later });
    expect(registry.get(timelineAtom)).toBe(first);
    expect(registry.get(textAtom)).toBe("Hello");

    push({ ...assistant, text: "Hello", streaming: false, status: "completed" });
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: "Hello", streaming: false });
    registry.dispose();
  });

  it("follows a streaming reply's first visible text", () => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem({ ...assistant, text: "" })),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    const push = (text: string) =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem({ ...assistant, text, updatedAt: later }, later)),
        }),
      );
    const blank = registry.get(timelineAtom);

    push(" \t\n");
    expect(registry.get(timelineAtom)).toBe(blank);

    push("\u00a0\ufeff");
    expect(registry.get(timelineAtom)).toBe(blank);

    push("\nHi");
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: "\nHi" });
    registry.dispose();
  });

  it.each(["\0", "\b", "\x1b"])(
    "treats ASCII control character %j as non-blank like String.prototype.trim",
    (control) => {
      const stateAtom = Atom.make(
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some<OrchestrationV2ThreadProjection>(withItem({ ...assistant, text: "" })),
        }),
      );
      const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
      const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
      const registry = AtomRegistry.make();
      registry.mount(timelineAtom);
      const blank = registry.get(timelineAtom);

      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem({ ...assistant, text: control, updatedAt: later }, later)),
        }),
      );
      expect(registry.get(timelineAtom)).not.toBe(blank);
      expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: control });
      registry.dispose();
    },
  );
  it("holds quiet and timeline atoms steady across text-delta chunks until done", () => {
    const initial = withItem(assistant);
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(initial),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const quietAtom = details.quietThreadAtom(ref);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const textAtom = details.assistantMessageTextAtom(ref, assistant.id);
    const registry = AtomRegistry.make();
    registry.mount(quietAtom);
    registry.mount(timelineAtom);
    registry.mount(textAtom);

    const firstQuiet = registry.get(quietAtom);
    const firstTimeline = registry.get(timelineAtom);
    const mid = applyOrchestrationV2ThreadTextDelta(initial, {
      kind: "text-delta",
      sequence: 2,
      target: "message",
      id: assistantMessage.id,
      mirrorItemId: assistant.id,
      offset: 3,
      chunk: "lo world",
      occurredAt: later,
    });
    expect(mid).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(mid!) }),
    );
    expect(registry.get(quietAtom)).toBe(firstQuiet);
    expect(registry.get(timelineAtom)).toBe(firstTimeline);
    expect(registry.get(textAtom)).toBe("Hello world");

    const done = applyOrchestrationV2ThreadTextDelta(mid, {
      kind: "text-delta",
      sequence: 3,
      target: "message",
      id: assistantMessage.id,
      mirrorItemId: assistant.id,
      offset: 11,
      chunk: "!",
      occurredAt: later,
      done: true,
    });
    expect(done).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(done!) }),
    );
    expect(registry.get(quietAtom)).not.toBe(firstQuiet);
    expect(registry.get(timelineAtom)).not.toBe(firstTimeline);
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({
      text: "Hello world!",
      streaming: false,
      status: "completed",
    });
    registry.dispose();
  });

  it("holds isolatedTimelineVisibleTurnItemsAtom steady across streamed reasoning while reasoningTextAtom updates", () => {
    const reasoning: OrchestrationV2TurnItem = {
      ...assistant,
      id: TurnItemId.make("reasoning-stream"),
      type: "reasoning",
      text: "",
      streaming: true,
    };
    const initial = withItem(reasoning);
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(initial),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const isolatedAtom = details.isolatedTimelineVisibleTurnItemsAtom(ref);
    const reasoningAtom = details.reasoningTextAtom(ref, reasoning.id);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    registry.mount(isolatedAtom);
    registry.mount(reasoningAtom);

    const blankIsolated = registry.get(isolatedAtom);
    const firstChunk = applyOrchestrationV2ThreadTextDelta(initial, {
      kind: "text-delta",
      sequence: 2,
      target: "turn-item",
      id: reasoning.id,
      offset: 0,
      chunk: "Checking ",
      occurredAt: later,
    });
    expect(firstChunk).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(firstChunk!) }),
    );
    const firstIsolated = registry.get(isolatedAtom);
    const firstTimeline = registry.get(timelineAtom);
    expect(firstIsolated).not.toBe(blankIsolated);
    expect(registry.get(reasoningAtom)).toBe("Checking ");

    const secondChunk = applyOrchestrationV2ThreadTextDelta(firstChunk!, {
      kind: "text-delta",
      sequence: 3,
      target: "turn-item",
      id: reasoning.id,
      offset: 9,
      chunk: "files",
      occurredAt: later,
    });
    expect(secondChunk).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(secondChunk!) }),
    );
    expect(registry.get(isolatedAtom)).toBe(firstIsolated);
    expect(registry.get(timelineAtom)).not.toBe(firstTimeline);
    expect(registry.get(reasoningAtom)).toBe("Checking files");

    const settled = applyOrchestrationV2ThreadTextDelta(secondChunk!, {
      kind: "text-delta",
      sequence: 4,
      target: "turn-item",
      id: reasoning.id,
      offset: 14,
      chunk: ".",
      occurredAt: later,
      done: true,
    });
    expect(settled).not.toBeNull();
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(settled!) }),
    );
    expect(registry.get(isolatedAtom)).not.toBe(firstIsolated);
    expect(registry.get(isolatedAtom)[0]?.item).toMatchObject({
      text: "Checking files.",
      streaming: false,
      status: "completed",
    });
    registry.dispose();
  });

  it("follows a streaming reply's first visible text", () => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem({ ...assistant, text: "" })),
      }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(timelineAtom);
    const push = (text: string) =>
      registry.set(
        stateAtom,
        AsyncResult.success({
          ...EMPTY_ENVIRONMENT_THREAD_STATE,
          data: Option.some(withItem({ ...assistant, text, updatedAt: later }, later)),
        }),
      );
    const blank = registry.get(timelineAtom);

    push("\n");
    expect(registry.get(timelineAtom)).toBe(blank);

    push("\nHi");
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: "\nHi" });
    registry.dispose();
  });
});

it("only compares replaced entries in a streamed reducer delta", () => {
  const size = 100;
  let slotReads = 0;
  const countReads = <T>(items: ReadonlyArray<T>): ReadonlyArray<T> =>
    new Proxy(items, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) slotReads++;
        return Reflect.get(target, key, receiver);
      },
    });
  const items = Array.from({ length: size }, (_, index) => ({
    ...assistant,
    id: TurnItemId.make(`item-${index}`),
    ordinal: index,
  }));
  const before = {
    ...v2Projection,
    turnItems: countReads(items),
    visibleTurnItems: countReads(
      items.map((item, position) => ({
        item,
        position,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
      })),
    ),
  };
  const next = applyOrchestrationV2ProjectionEvent(before, {
    id: EventId.make("text-delta"),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: later,
    payload: { ...items.at(-1)!, text: "Hello", updatedAt: later },
  });
  slotReads = 0;

  expect(sameThreadStructure(before, next!)).toBe(true);
  expect(slotReads).toBeLessThanOrEqual(2);
});

const checkpoint = (ordinal: number): OrchestrationV2Checkpoint => ({
  id: CheckpointId.make(`checkpoint-${ordinal}`),
  threadId: v2ThreadId,
  scopeId: CheckpointScopeId.make("scope"),
  runId: RunId.make("run-1"),
  nodeId: NodeId.make("node"),
  parentCheckpointId: null,
  ordinalWithinScope: ordinal,
  appRunOrdinal: ordinal,
  ref: CheckpointRef.make(`refs/t3/checkpoint-${ordinal}`),
  status: "ready",
  files: [],
  capturedAt: v2Now,
});
const checkpointCaptured = (ordinal: number) => ({
  id: EventId.make(`checkpoint-${ordinal}`),
  type: "checkpoint.captured" as const,
  threadId: v2ThreadId,
  occurredAt: later,
  payload: checkpoint(ordinal),
});

describe("derived thread state through a streamed message", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const runId = RunId.make("run-1");
  const streamed: OrchestrationV2ConversationMessage = {
    id: MessageId.make("message-assistant"),
    threadId: v2ThreadId,
    runId,
    nodeId: null,
    role: "assistant",
    text: "Hel",
    attachments: [],
    streaming: true,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: v2Now,
    updatedAt: v2Now,
  };
  const queuedMessage: OrchestrationV2ConversationMessage = {
    ...streamed,
    id: MessageId.make("message-queued"),
    runId: RunId.make("run-2"),
    role: "user",
    text: "Then run the tests",
    streaming: false,
    createdBy: "user",
    creationSource: "mobile",
  };
  const queuedRun: OrchestrationV2Run = {
    id: RunId.make("run-2"),
    threadId: v2ThreadId,
    ordinal: 2,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: queuedMessage.id,
    rootNodeId: null,
    activeAttemptId: null,
    status: "queued",
    requestedAt: v2Now,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };
  const initial: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [queuedRun],
    messages: [streamed, queuedMessage],
    checkpoints: [checkpoint(1)],
  };

  function setup() {
    const stateAtom = Atom.make(
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
    );
    const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
    const queue = details.queueWorkflowAtom(ref);
    const checkpoints = details.checkpointSummariesAtom(ref);
    const registry = AtomRegistry.make();
    registry.mount(queue);
    registry.mount(checkpoints);
    let projection = initial;
    return {
      queue: () => registry.get(queue),
      checkpoints: () => registry.get(checkpoints),
      apply: (event: Parameters<typeof applyOrchestrationV2ProjectionEvent>[1]) => {
        projection = applyOrchestrationV2ProjectionEvent(projection, event)!;
        registry.set(
          stateAtom,
          AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
        );
      },
      [Symbol.dispose]: () => registry.dispose(),
    };
  }

  const messageUpdated = (message: OrchestrationV2ConversationMessage) => ({
    id: EventId.make(`event-${message.id}-${message.text.length}`),
    type: "message.updated" as const,
    threadId: v2ThreadId,
    occurredAt: later,
    payload: message,
  });

  it("keeps the queue workflow through streamed text and follows a queued message edit", () => {
    using thread = setup();
    const first = thread.queue();
    thread.apply(messageUpdated({ ...streamed, text: "Hello", updatedAt: later }));
    thread.apply(messageUpdated({ ...streamed, text: "Hello there", updatedAt: later }));
    expect(thread.queue()).toBe(first);

    thread.apply(messageUpdated({ ...queuedMessage, text: "Then run lint", updatedAt: later }));
    expect(thread.queue()?.queuedRuns.map((queued) => queued.text)).toEqual(["Then run lint"]);
  });

  it("keeps checkpoint summaries through streamed text and follows new assistant messages and checkpoints", () => {
    using thread = setup();
    const first = thread.checkpoints();
    thread.apply(messageUpdated({ ...streamed, text: "Hello", updatedAt: later }));
    thread.apply(messageUpdated({ ...streamed, text: "Hello there", updatedAt: later }));
    expect(thread.checkpoints()).toBe(first);

    const followUp = { ...streamed, id: MessageId.make("message-follow-up"), text: "Done" };
    thread.apply(messageUpdated(followUp));
    expect(thread.checkpoints().map((summary) => summary.assistantMessageId)).toEqual([
      followUp.id,
    ]);

    thread.apply(checkpointCaptured(2));
    expect(thread.checkpoints().map((summary) => summary.checkpointTurnCount)).toEqual([1, 2]);
  });
});

it("blocks promoting a queued message when only the Stop marker arrives", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const running = {
    ...v2Projection,
    thread: { ...v2Projection.thread, activeProviderThreadId: "provider-thread" },
    runs: [
      { id: "active", ordinal: 1, status: "running", userMessageId: "first", activeAttemptId: "a" },
      { id: "queued", ordinal: 2, status: "queued", userMessageId: "second" },
    ],
    providerThreads: [{ id: "provider-thread", providerSessionId: "session" }],
    providerSessions: [
      {
        id: "session",
        status: "running",
        capabilities: { turns: { supportsActiveSteering: true } },
      },
    ],
    providerTurns: [{ runAttemptId: "a", status: "running" }],
  } as unknown as OrchestrationV2ThreadProjection;
  const state = (projection: OrchestrationV2ThreadProjection) =>
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) });
  const stateAtom = Atom.make(state(running));
  const queue = createEnvironmentThreadDetailAtoms(() => stateAtom).queueWorkflowAtom(ref);
  const registry = AtomRegistry.make();
  registry.mount(queue);
  expect(registry.get(queue)?.queuedRuns[0]?.stopBlocksPromotion).toBe(false);

  const stop = {
    runId: "active",
    type: "run_interrupt_request",
  } as unknown as OrchestrationV2TurnItem;
  registry.set(stateAtom, state({ ...running, turnItems: [stop] }));
  expect(registry.get(queue)?.queuedRuns[0]?.stopBlocksPromotion).toBe(true);
  registry.dispose();
});

it("follows a Stop and its unresponsive mark through the quiet thread", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const running = {
    ...v2Projection,
    runs: [{ id: "active", ordinal: 1, status: "running" }],
  } as unknown as OrchestrationV2ThreadProjection;
  const stop = {
    id: "stop",
    runId: "active",
    type: "run_interrupt_request",
    status: "running",
    startedAt: v2Now,
    updatedAt: v2Now,
  } as unknown as OrchestrationV2TurnItem;
  const state = (projection: OrchestrationV2ThreadProjection) =>
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) });
  const stateAtom = Atom.make(state(running));
  const runStop = createEnvironmentThreadDetailAtoms(() => stateAtom).runStopAtom(ref);
  const registry = AtomRegistry.make();
  registry.mount(runStop);
  expect(registry.get(runStop)).toBeNull();

  registry.set(stateAtom, state({ ...running, turnItems: [stop] }));
  expect(registry.get(runStop)?.state).toBe("stopping");

  const unresponsive = {
    ...stop,
    unresponsiveAt: later,
    updatedAt: later,
  } as unknown as OrchestrationV2TurnItem;
  registry.set(stateAtom, state({ ...running, turnItems: [unresponsive] }));
  expect(registry.get(runStop)?.state).toBe("unresponsive");
  registry.dispose();
});

function replaceItem(projection: OrchestrationV2ThreadProjection, item: OrchestrationV2TurnItem) {
  return applyOrchestrationV2ProjectionEvent(projection, {
    id: EventId.make(`event-${item.id}`),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: item.updatedAt,
    payload: item,
  })!;
}

it("matches full structure comparisons across streamed, batched, and reordered updates", () => {
  const message = { ...assistant, ordinal: 2 };
  const reasoning = {
    ...assistant,
    id: TurnItemId.make("reasoning"),
    type: "reasoning" as const,
    ordinal: 1,
  };
  const initial = mergeOlderHistoryIntoProjection(withItem(message), [
    withItem(reasoning).visibleTurnItems[0]!,
  ]);
  const updates = [
    { ...message, text: "Hello", updatedAt: later },
    { ...reasoning, text: "Thinking", updatedAt: later },
    { ...reasoning, text: "Done", status: "completed" as const, streaming: false },
    { ...message, text: "Hello there", updatedAt: later },
    { ...message, text: "Hello there", ordinal: 0 },
    { ...message, text: "More text", ordinal: 0 },
    { ...message, text: "More text", ordinal: 2 },
    { ...message, text: "More text", runId: RunId.make("another-run") },
  ];
  const projections = [initial];
  const withoutHints = (projection: OrchestrationV2ThreadProjection) => ({
    ...projection,
    turnItems: projection.turnItems.slice(),
    visibleTurnItems: projection.visibleTurnItems.slice(),
  });
  const consecutive: boolean[] = [];
  for (const item of updates) {
    const previous = projections.at(-1)!;
    const next = replaceItem(previous, item);
    consecutive.push(sameThreadStructure(previous, next));
    // All earlier snapshots include readers that skip one or several updates in a batch.
    for (const before of projections) {
      expect(sameThreadStructure(before, next)).toBe(
        sameThreadStructure(withoutHints(before), withoutHints(next)),
      );
    }
    projections.push(next);
  }

  // A resumed snapshot can reuse item ids while changing a different row.
  const snapshot = withoutHints(projections[1]!);
  const resumed = replaceItem(snapshot, { ...reasoning, title: "Restored reasoning" });
  const sibling = replaceItem(initial, { ...message, text: "Another stream" });
  const reconnected = replaceItem(resumed, { ...message, text: "Resumed stream" });
  for (const before of [initial, sibling, projections[1]!, resumed]) {
    expect(sameThreadStructure(before, reconnected)).toBe(
      sameThreadStructure(withoutHints(before), withoutHints(reconnected)),
    );
  }
  expect(sameThreadStructure(sibling, reconnected)).toBe(false);
  expect(sameThreadStructure(resumed, reconnected)).toBe(true);

  expect(consecutive).toEqual([true, true, false, true, false, true, false, false]);
  expect(sameThreadStructure(initial, projections[4]!)).toBe(false);
  expect(projections[5]!.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [assistant.id, 0],
    [reasoning.id, 1],
  ]);
  expect(projections[7]!.visibleTurnItems.map((row) => [row.item.id, row.position])).toEqual([
    [reasoning.id, 0],
    [assistant.id, 1],
  ]);
});

describe("deriveWorkspaceMutationId", () => {
  const item = (id: string, type: string, status: string) =>
    ({
      item: { id: TurnItemId.make(id), type, status },
    }) as unknown as ThreadStructureVisibleTurnItem;

  it("keys on the latest finished command or file change and the latest checkpoint", () => {
    expect(
      deriveWorkspaceMutationId(
        [
          item("edit", "file_change", "completed"),
          item("reply", "assistant_message", "completed"),
          item("command", "command_execution", "running"),
        ],
        "2026-01-01T00:00:00.000Z",
      ),
    ).toBe(JSON.stringify(["edit", "2026-01-01T00:00:00.000Z"]));
    expect(
      deriveWorkspaceMutationId(
        [item("edit", "file_change", "completed"), item("mcp", "dynamic_tool", "completed")],
        null,
      ),
    ).toBe(JSON.stringify(["mcp", null]));
  });

  it("is null before anything could have touched the workspace", () => {
    expect(deriveWorkspaceMutationId([item("reply", "assistant_message", "completed")], null)).toBe(
      null,
    );
  });

  it("changes when an earlier background tool finishes after a later one", () => {
    const running = [
      item("background-write", "command_execution", "running"),
      item("check", "command_execution", "completed"),
    ];
    const finished = [item("background-write", "command_execution", "completed"), running[1]!];
    expect(deriveWorkspaceMutationId(finished, null)).not.toBe(
      deriveWorkspaceMutationId(running, null),
    );
  });
});

const questionRequestId = RuntimeRequestId.make("request-question");
const questionItem = (question: string): OrchestrationV2TurnItem => ({
  ...assistant,
  id: TurnItemId.make("item-question"),
  ordinal: 0,
  type: "user_input_request",
  requestId: questionRequestId,
  responseMode: "message",
  questions: [
    { id: "q", header: "Q", question, required: true, allowCustomAnswer: true, options: [] },
  ],
});
const questionRequest = (
  status: "pending" | "resolved",
): OrchestrationV2ThreadProjection["runtimeRequests"][number] => ({
  id: questionRequestId,
  nodeId: NodeId.make("node"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "user_input",
  status,
  responseCapability: { type: "message" },
  ...(status === "resolved" ? { answers: { q: "yes" } } : {}),
  createdAt: v2Now,
  resolvedAt: status === "resolved" ? v2Now : null,
});
const streamDelta = (target: OrchestrationV2TurnItem, text: string) => ({
  id: EventId.make(`delta-${text}`),
  type: "turn-item.updated" as const,
  threadId: v2ThreadId,
  occurredAt: later,
  payload: { ...target, text, updatedAt: later },
});

// Row 0 is an answered question, followed by streaming replies. `onRead` counts reads of each
// row's item and of the type of each reply before the last, which converting it to structure reads.
const longThreadItem = (index: number) => ({
  ...assistant,
  id: TurnItemId.make(`item-${index}`),
  ordinal: index,
});
const longThread = (size: number, onRead?: () => void): OrchestrationV2ThreadProjection => {
  const rows = [
    questionItem("Go?"),
    ...Array.from({ length: size - 1 }, (_, index) =>
      Object.defineProperty(longThreadItem(index + 1), "type", {
        get() {
          onRead?.();
          return assistant.type;
        },
        enumerable: true,
      }),
    ),
    longThreadItem(size),
  ];
  return {
    ...v2Projection,
    turnItems: rows,
    runtimeRequests: [questionRequest("resolved")],
    visibleTurnItems: rows.map((item, position) => ({
      get item() {
        onRead?.();
        return item;
      },
      position,
      visibility: "local" as const,
      sourceThreadId: v2ThreadId,
      sourceItemId: item.id,
    })),
  };
};

it("finds a streaming reply's text without rescanning the thread on each delta", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  let itemReads = 0;
  // A resolved question in history must not force a rescan of every row.
  const initial = longThread(100, () => itemReads++);
  const target = longThreadItem(100);
  const stateAtom = Atom.make(
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
  );
  const textAtom = createEnvironmentThreadDetailAtoms(() => stateAtom).assistantMessageTextAtom(
    ref,
    target.id,
  );
  const registry = AtomRegistry.make();
  registry.mount(textAtom);
  let projection = initial;
  for (const text of ["Hello", "Hello world"]) {
    projection = applyOrchestrationV2ProjectionEvent(projection, streamDelta(target, text))!;
    itemReads = 0;
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    expect(registry.get(textAtom)).toBe(text);
    expect(itemReads).toBeLessThanOrEqual(2);
  }
  registry.dispose();
});

it("keeps pending requests through streamed text and follows an edit to the pending question", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const state = (projection: OrchestrationV2ThreadProjection) =>
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) });
  let projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    turnItems: [questionItem("Go?"), assistant],
    runtimeRequests: [questionRequest("pending")],
  };
  const stateAtom = Atom.make(state(projection));
  const pending = createEnvironmentThreadDetailAtoms(() => stateAtom).pendingRequestsAtom(ref);
  const registry = AtomRegistry.make();
  registry.mount(pending);
  const first = registry.get(pending);
  expect(first?.userInputs.map((input) => input.questions[0]?.question)).toEqual(["Go?"]);

  for (const text of ["Hello", "Hello world"]) {
    projection = applyOrchestrationV2ProjectionEvent(projection, streamDelta(assistant, text))!;
    registry.set(stateAtom, state(projection));
    expect(registry.get(pending)).toBe(first);
  }

  projection = applyOrchestrationV2ProjectionEvent(projection, {
    id: EventId.make("question-edit"),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: later,
    payload: { ...questionItem("Go now?"), updatedAt: later },
  })!;
  registry.set(stateAtom, state(projection));
  expect(registry.get(pending)?.userInputs.map((input) => input.questions[0]?.question)).toEqual([
    "Go now?",
  ]);
  registry.dispose();
});

it("keeps unchanged history rows out of structural updates during a turn", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  let reads = 0;
  let projection = longThread(100, () => reads++);
  const target = longThreadItem(100);
  const stateAtom = Atom.make(
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
  );
  const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
  const registry = AtomRegistry.make();
  registry.mount(details.quietThreadAtom(ref));
  registry.mount(details.quietVisibleTurnItemsAtom(ref));
  registry.mount(details.runStopAtom(ref));
  const quiet = registry.get(details.quietVisibleTurnItemsAtom(ref));
  const updates = [
    checkpointCaptured(1),
    streamDelta(target, "Hello"),
    { ...streamDelta(target, "Hello"), payload: { ...target, text: "Hello", streaming: false } },
  ];
  for (const event of updates) {
    projection = applyOrchestrationV2ProjectionEvent(projection, event)!;
    reads = 0;
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    registry.get(details.quietThreadAtom(ref));
    registry.get(details.quietVisibleTurnItemsAtom(ref));
    registry.get(details.runStopAtom(ref));
    expect(reads, "structural updates rescanned unchanged history rows").toBeLessThanOrEqual(2);
  }
  const rows = registry.get(details.quietVisibleTurnItemsAtom(ref));
  expect(rows).not.toBe(quiet);
  expect(rows[0]?.item).toMatchObject({ questionAnswer: { answers: { q: "yes" } } });
  expect(rows.at(-1)?.item).toMatchObject({ id: target.id, streaming: false });
  registry.dispose();
});

it("matches fresh structure readers and notifies like them across active-turn updates", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const state = (projection: OrchestrationV2ThreadProjection | null) =>
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.fromNullishOr(projection),
    });
  const read = (
    details: ReturnType<typeof createEnvironmentThreadDetailAtoms>,
    r: AtomRegistry.AtomRegistry,
  ) => ({
    quiet: r.get(details.quietThreadAtom(ref)),
    rows: r.get(details.quietVisibleTurnItemsAtom(ref)),
    stop: r.get(details.runStopAtom(ref)),
    mutation: r.get(details.workspaceMutationIdAtom(ref)),
    fork: r.get(details.latestForkTargetAtom(ref)),
  });
  const initial = longThread(10);
  const stateAtom = Atom.make(state(initial));
  const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
  const registry = AtomRegistry.make();
  let rowNotifications = 0;
  registry.mount(details.quietThreadAtom(ref));
  registry.mount(details.workspaceMutationIdAtom(ref));
  registry.mount(details.latestForkTargetAtom(ref));
  registry.mount(details.runStopAtom(ref));
  registry.subscribe(details.quietVisibleTurnItemsAtom(ref), () => rowNotifications++);
  const replace = (item: OrchestrationV2TurnItem) => ({
    id: EventId.make(`replace-${item.id}`),
    type: "turn-item.updated" as const,
    threadId: v2ThreadId,
    occurredAt: later,
    payload: item,
  });
  const settled = (index: number, text = assistant.text) =>
    replace({ ...longThreadItem(index), text, status: "completed", streaming: false });
  const apply = (
    projection: OrchestrationV2ThreadProjection,
    event: Parameters<typeof applyOrchestrationV2ProjectionEvent>[1],
  ) => applyOrchestrationV2ProjectionEvent(projection, event)!;
  const p1 = apply(initial, checkpointCaptured(1));
  const p2 = apply(p1, streamDelta(longThreadItem(10), "Held"));
  const p3 = apply(p2, settled(4));
  const p4 = apply(p3, {
    id: EventId.make("request-pending"),
    type: "runtime-request.updated",
    threadId: v2ThreadId,
    occurredAt: later,
    payload: questionRequest("pending"),
  });
  // Two slots in one delivery carry no replacement hint.
  const p5 = apply(apply(p4, settled(2)), settled(7));
  const p6 = apply(p5, settled(10, "Held"));
  let quietChanges = 0;
  let previous = read(details, registry);
  for (const projection of [p1, p2, p3, p4, p5, null, initial, p6]) {
    registry.set(stateAtom, state(projection));
    const next = read(details, registry);
    const fresh = AtomRegistry.make();
    const freshDetails = createEnvironmentThreadDetailAtoms(() => Atom.make(state(projection)));
    expect(next).toEqual(read(freshDetails, fresh));
    fresh.dispose();
    if (next.quiet !== previous.quiet) quietChanges++;
    expect(next.rows !== previous.rows).toBe(next.quiet !== previous.quiet);
    previous = next;
  }
  expect(quietChanges).toBe(7);
  expect(rowNotifications).toBe(quietChanges);
  registry.dispose();
});

const selectRuntimeStatus = (structure: ThreadStructure | null) =>
  structure === null ? null : (deriveThreadStructureRuntime(structure)?.status ?? null);
const selectUserRows = (rows: ReadonlyArray<ThreadStructureVisibleTurnItem>) =>
  rows.filter((row) => row.item.type === "user_message");

it("holds the outline and selected values through tool calls and follows the run ending", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const run = {
    id: RunId.make("run-1"),
    ordinal: 1,
    status: "running",
    userMessageId: MessageId.make("message-user"),
    activeAttemptId: null,
    requestedAt: v2Now,
    startedAt: v2Now,
    completedAt: null,
  } as unknown as OrchestrationV2Run;
  const command = (id: string, ordinal: number, status: "running" | "completed") =>
    ({
      ...assistant,
      id: TurnItemId.make(id),
      ordinal,
      status,
      completedAt: status === "completed" ? later : null,
      updatedAt: later,
      type: "command_execution",
      input: "ls",
      output: "",
      exitCode: status === "completed" ? 0 : null,
    }) as unknown as OrchestrationV2TurnItem;
  const node = (id: string, status: "running" | "completed") => ({
    id: EventId.make(`event-${id}-${status}`),
    type: "node.updated" as const,
    threadId: v2ThreadId,
    occurredAt: later,
    payload: { id: NodeId.make(id), runId: run.id, kind: "tool", status },
  });
  const state = (projection: OrchestrationV2ThreadProjection) =>
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) });
  let projection: OrchestrationV2ThreadProjection = {
    ...withItem({
      ...assistant,
      id: TurnItemId.make("item-user"),
      ordinal: 0,
      type: "user_message",
    } as never),
    runs: [run],
  };
  const stateAtom = Atom.make(state(projection));
  const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
  const registry = AtomRegistry.make();
  const counts = { structure: 0, outline: 0, runtime: 0, userRows: 0 };
  const atoms = {
    structure: details.quietThreadAtom(ref),
    outline: details.threadOutlineAtom(ref),
    runtime: details.structureValueAtom(ref, selectRuntimeStatus),
    userRows: details.quietVisibleTurnItemsValueAtom(ref, selectUserRows),
  };
  registry.subscribe(atoms.structure, () => counts.structure++);
  registry.subscribe(atoms.outline, () => counts.outline++);
  registry.subscribe(atoms.runtime, () => counts.runtime++);
  registry.subscribe(atoms.userRows, () => counts.userRows++);
  expect(details.structureValueAtom(ref, selectRuntimeStatus)).toBe(atoms.runtime);
  expect(registry.get(atoms.runtime)).toBe("running");
  expect(registry.get(atoms.userRows)).toHaveLength(1);
  const apply = (event: Parameters<typeof applyOrchestrationV2ProjectionEvent>[1]) => {
    projection = applyOrchestrationV2ProjectionEvent(projection, event)!;
    registry.set(stateAtom, state(projection));
  };

  for (const [index, id] of ["first", "second"].entries()) {
    // Reply text streamed between tool calls replaces its message without a structure change.
    apply({
      id: EventId.make(`event-message-${id}`),
      type: "message.updated",
      threadId: v2ThreadId,
      occurredAt: later,
      payload: { ...assistantMessage, text: `Hello ${id}`, updatedAt: later },
    });
    apply(node(`node-${id}`, "running") as never);
    projection = replaceItem(projection, command(`item-${id}`, index + 2, "running"));
    registry.set(stateAtom, state(projection));
    projection = replaceItem(projection, command(`item-${id}`, index + 2, "completed"));
    registry.set(stateAtom, state(projection));
    apply(node(`node-${id}`, "completed") as never);
  }
  expect(counts.structure).toBe(8);
  expect(counts, "tool calls reached readers that do not show them").toMatchObject({
    outline: 0,
    runtime: 0,
    userRows: 0,
  });
  expect(registry.get(atoms.structure)?.projection.visibleTurnItems).toHaveLength(3);

  apply({
    id: EventId.make("event-run-completed"),
    type: "run.updated",
    threadId: v2ThreadId,
    occurredAt: later,
    payload: { ...run, status: "completed", completedAt: later },
  } as never);
  expect(counts).toMatchObject({ outline: 1, runtime: 1, userRows: 0 });
  expect(registry.get(atoms.outline)?.projection.runs[0]?.status).toBe("completed");
  expect(registry.get(atoms.runtime)).toBe("completed");
  registry.dispose();
});
