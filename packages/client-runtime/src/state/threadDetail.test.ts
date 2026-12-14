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
import type { ThreadStructureVisibleTurnItem } from "./models.ts";
import {
  createEnvironmentThreadDetailAtoms,
  deriveWorkspaceMutationId,
  sameThreadStructure,
} from "./threadDetail.ts";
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

  it("sees a new item", () => {
    const next = { ...before, turnItems: [assistant, { ...assistant, id: TurnItemId.make("b") }] };
    expect(sameThreadStructure(before, next)).toBe(false);
  });

  it("holds through a recorded open", () => {
    const opened = withOpens(before, { openedAt: 1_000, score: 1, picks: [] });
    const reopened = withOpens(before, {
      openedAt: 2_000,
      scoredAt: 2_000,
      score: 1.9,
      picks: [{ query: "bench", at: 2_000 }],
    });
    expect(sameThreadStructure(opened, reopened)).toBe(true);
    // The server answers an open with its visit mark in the same update.
    const thread = { ...reopened.thread, lastVisitedAt: later, updatedAt: later };
    expect(sameThreadStructure(opened, { ...reopened, thread })).toBe(true);
  });

  it("sees other thread changes", () => {
    const thread = { ...before.thread, title: "Renamed" };
    expect(sameThreadStructure(before, { ...before, thread })).toBe(false);
  });

  it("sees changes outside the turn items", () => {
    expect(sameThreadStructure(before, { ...before, runs: [] })).toBe(false);
  });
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
});

describe("timelineVisibleTurnItemsAtom", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };

  it("holds through streamed assistant text while the message reads its own text", () => {
    const stateAtom = Atom.make(
      AsyncResult.success({
        ...EMPTY_ENVIRONMENT_THREAD_STATE,
        data: Option.some<OrchestrationV2ThreadProjection>(withItem({ ...assistant, text: " " })),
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
    const blank = registry.get(timelineAtom);
    push({ ...assistant, text: "Hel", updatedAt: later });
    const first = registry.get(timelineAtom);
    expect(first).not.toBe(blank);
    expect(first[0]?.item).toMatchObject({ text: "Hel", streaming: true });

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

    push("\n");
    expect(registry.get(timelineAtom)).toBe(blank);

    push("\nHi");
    expect(registry.get(timelineAtom)[0]?.item).toMatchObject({ text: "\nHi" });
    registry.dispose();
  });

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
  const checkpoint = (ordinal: number): OrchestrationV2Checkpoint => ({
    id: CheckpointId.make(`checkpoint-${ordinal}`),
    threadId: v2ThreadId,
    scopeId: CheckpointScopeId.make("scope"),
    runId,
    nodeId: NodeId.make("node"),
    parentCheckpointId: null,
    ordinalWithinScope: ordinal,
    appRunOrdinal: ordinal,
    ref: CheckpointRef.make(`refs/t3/checkpoint-${ordinal}`),
    status: "ready",
    files: [],
    capturedAt: v2Now,
  });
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

    thread.apply({
      id: EventId.make("checkpoint-2"),
      type: "checkpoint.captured",
      threadId: v2ThreadId,
      occurredAt: later,
      payload: checkpoint(2),
    });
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

it("finds a streaming reply's text without rescanning the thread on each delta", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  let itemReads = 0;
  const items = Array.from({ length: 100 }, (_, index) => ({
    ...assistant,
    id: TurnItemId.make(`item-${index}`),
    ordinal: index,
  }));
  const target = items.at(-1)!;
  const initial: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    turnItems: items,
    visibleTurnItems: items.map((item, position) => ({
      get item() {
        itemReads++;
        return item;
      },
      position,
      visibility: "local" as const,
      sourceThreadId: v2ThreadId,
      sourceItemId: item.id,
    })),
  };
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
    projection = applyOrchestrationV2ProjectionEvent(projection, {
      id: EventId.make(`delta-${text}`),
      type: "turn-item.updated",
      threadId: v2ThreadId,
      occurredAt: later,
      payload: { ...target, text, updatedAt: later },
    })!;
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

it("keeps streaming detail atoms O(1) when history has resolved questions and pending requests", () => {
  const ref = { environmentId: EnvironmentId.make("environment-1"), threadId: v2ThreadId };
  const resolvedRequestId = RuntimeRequestId.make("req-resolved-question");
  const pendingQuestionId = RuntimeRequestId.make("req-pending-question");
  const nodeId = NodeId.make("node-1");
  let visibleRowItemReads = 0;
  let turnItemTypeReads = 0;
  let messageIdReads = 0;

  const questionItem: OrchestrationV2TurnItem = {
    id: TurnItemId.make("item-resolved-question"),
    type: "user_input_request",
    threadId: v2ThreadId,
    runId: RunId.make("run-0"),
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    requestId: resolvedRequestId,
    responseMode: "message",
    questions: [
      {
        id: "choice",
        header: "Choice",
        question: "Continue?",
        required: true,
        allowCustomAnswer: false,
        options: [{ label: "Yes", value: "yes", description: "Proceed" }],
      },
    ],
    startedAt: v2Now,
    completedAt: v2Now,
    updatedAt: v2Now,
  };
  const pendingItem: Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }> = {
    ...questionItem,
    id: TurnItemId.make("item-pending-question"),
    runId: RunId.make("run-1"),
    ordinal: 1,
    status: "waiting",
    requestId: pendingQuestionId,
    completedAt: null,
  };
  const historyItems: Array<OrchestrationV2TurnItem> = Array.from({ length: 60 }, (_, index) => {
    const base: OrchestrationV2TurnItem = {
      ...assistant,
      id: TurnItemId.make(`item-history-${index}`),
      messageId: MessageId.make(`msg-history-${index}`),
      ordinal: index + 2,
      streaming: false,
      status: "completed",
    };
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === "type") turnItemTypeReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
  });
  const streamingMessageId = MessageId.make("msg-stream");
  const streamingItem: OrchestrationV2TurnItem = {
    ...assistant,
    id: TurnItemId.make("item-stream"),
    messageId: streamingMessageId,
    ordinal: 62,
    text: "Hello",
    streaming: true,
    status: "running",
  };
  const turnItems = [questionItem, pendingItem, ...historyItems, streamingItem];
  const visibleTurnItems = turnItems.map((item, position) =>
    item.id === streamingItem.id
      ? {
          item,
          position,
          visibility: "local" as const,
          sourceThreadId: v2ThreadId,
          sourceItemId: item.id,
        }
      : {
          get item() {
            visibleRowItemReads += 1;
            return item;
          },
          position,
          visibility: "local" as const,
          sourceThreadId: v2ThreadId,
          sourceItemId: item.id,
        },
  );
  const queuedUserMessageId = MessageId.make("msg-queued-user");
  const baseMessage: OrchestrationV2ConversationMessage = {
    id: streamingMessageId,
    threadId: v2ThreadId,
    runId: RunId.make("run-1"),
    nodeId: null,
    role: "assistant",
    text: "Hello",
    streaming: true,
    attachments: [],
    createdBy: "agent",
    creationSource: "provider",
    createdAt: v2Now,
    updatedAt: v2Now,
  };
  const messages: Array<OrchestrationV2ConversationMessage> = [
    ...Array.from({ length: 60 }, (_, index) => {
      const msg: OrchestrationV2ConversationMessage = {
        ...baseMessage,
        id: MessageId.make(`msg-history-${index}`),
        runId: RunId.make("run-0"),
        text: "done",
        streaming: false,
      };
      return new Proxy(msg, {
        get(target, prop, receiver) {
          if (prop === "id") messageIdReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
    }),
    {
      ...baseMessage,
      id: queuedUserMessageId,
      runId: RunId.make("run-queued"),
      role: "user",
      text: "Follow up",
      streaming: false,
      createdBy: "user",
      creationSource: "web",
    },
    baseMessage,
  ];
  const queuedRun: OrchestrationV2Run = {
    id: RunId.make("run-queued"),
    threadId: v2ThreadId,
    ordinal: 2,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    providerThreadId: null,
    userMessageId: queuedUserMessageId,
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
    messages,
    turnItems,
    visibleTurnItems,
    runtimeRequests: [
      {
        id: resolvedRequestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "resolved",
        responseCapability: { type: "message" },
        answers: { choice: "Yes" },
        createdAt: v2Now,
        resolvedAt: v2Now,
      },
      {
        id: pendingQuestionId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: v2Now,
        resolvedAt: null,
      },
    ],
  };

  const stateAtom = Atom.make(
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(initial) }),
  );
  const details = createEnvironmentThreadDetailAtoms(() => stateAtom);
  const timelineAtom = details.timelineVisibleTurnItemsAtom(ref);
  const textAtom = details.assistantMessageTextAtom(ref, streamingItem.id);
  const queueAtom = details.queueWorkflowAtom(ref);
  const queuedCountAtom = details.queuedCountAtom(ref);
  const pendingAtom = details.pendingRequestsAtom(ref);
  const registry = AtomRegistry.make();
  registry.mount(timelineAtom);
  registry.mount(textAtom);
  registry.mount(queueAtom);
  registry.mount(queuedCountAtom);
  registry.mount(pendingAtom);

  const initialTimeline = registry.get(timelineAtom);
  const initialQueue = registry.get(queueAtom);
  const initialPending = registry.get(pendingAtom);
  expect(registry.get(queuedCountAtom)).toBe(1);
  expect(initialPending?.userInputs).toHaveLength(1);

  let projection = initial;
  let sequence = 1;
  for (const chunk of [" world", "!"]) {
    const offset = projection.messages.at(-1)!.text.length;
    projection = applyOrchestrationV2ThreadTextDelta(projection, {
      kind: "text-delta",
      sequence: sequence++,
      target: "message",
      id: streamingMessageId,
      mirrorItemId: streamingItem.id,
      offset,
      chunk,
      occurredAt: later,
      updatedAt: later,
    })!;
    visibleRowItemReads = 0;
    turnItemTypeReads = 0;
    messageIdReads = 0;
    registry.set(
      stateAtom,
      AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
    );
    expect(registry.get(timelineAtom)).toBe(initialTimeline);
    expect(registry.get(queueAtom)).toBe(initialQueue);
    expect(registry.get(queuedCountAtom)).toBe(1);
    expect(registry.get(pendingAtom)).toBe(initialPending);
    expect(registry.get(textAtom)).toBe(projection.messages.at(-1)!.text);
    expect(visibleRowItemReads).toBe(0);
    expect(turnItemTypeReads).toBe(0);
    expect(messageIdReads).toBe(0);
  }

  // Pending request item updates still propagate immediately.
  projection = applyOrchestrationV2ProjectionEvent(projection, {
    id: EventId.make("question-text-updated"),
    type: "turn-item.updated",
    threadId: v2ThreadId,
    occurredAt: later,
    payload: {
      ...pendingItem,
      questions: [{ ...pendingItem.questions[0]!, question: "Proceed now?" }],
      updatedAt: later,
    },
  })!;
  registry.set(
    stateAtom,
    AsyncResult.success({ ...EMPTY_ENVIRONMENT_THREAD_STATE, data: Option.some(projection) }),
  );
  expect(registry.get(pendingAtom)?.userInputs[0]?.questions[0]?.question).toBe("Proceed now?");

  registry.dispose();
});
