import {
  EventId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2GetTurnItemResult,
  OrchestrationV2RpcSchemas,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadStreamItem,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2SubscribeThreadInput,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem as OrchestrationV2ThreadStreamItemType,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { expect } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { v2Now, v2Projection, v2ThreadId } from "../../src/state/orchestrationV2TestFixtures.ts";
import { createEnvironmentThreadDetailAtoms } from "../../src/state/threadDetail.ts";
import * as ThreadHistoryController from "../../src/state/threadHistoryController.ts";
import {
  createEnvironmentThreadStateAtoms,
  makeEnvironmentThreadState,
  type EnvironmentThreadState,
} from "../../src/state/threads.ts";
import { FakeWebSocket, type FakeHostOptions } from "../FakeHost.ts";
import { Client, Host, doStep, expectStep } from "./Actors.ts";
import {
  atomRegistry as makeAtomRegistry,
  awaitAtom,
  awaitRef,
  createHostStore,
  makeAtomRuntime,
  recordRpcStream,
  type ClientStoryState,
  type HostRef,
  type RecordedRpcSubscription,
  type RpcStreamRecorder,
  type StoryStep,
} from "./Runner.ts";

const THREAD_ID = v2ThreadId;
const MESSAGE_AT = DateTime.makeUnsafe("2026-06-20T00:00:05.000Z");

const encodeBoundedSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const encodeHistoryPage = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
const encodeGetTurnItemResult = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2GetTurnItemResult),
);
const decodeSubscribeThreadInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeThread.input),
);
const decodeGetTurnItemInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.getTurnItem.input),
);
const decodeGetThreadHistoryPageInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.getThreadHistoryPage.input),
);

type ThreadSub = RecordedRpcSubscription<OrchestrationV2ThreadStreamItemType>;
type LoadEarlierResult = ThreadHistoryController.ThreadHistoryLoadEarlierResult;
type GateOpts = { readonly gate?: string; readonly signal?: string };

interface HistoryPageInput {
  readonly snapshotSequence: number;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly threadId?: ThreadId;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly deferredTurn?: true;
  readonly nextCursor?: string | null;
  readonly hasMoreHistory?: boolean;
}

type BoundedResponseSpec =
  | (GateOpts & {
      readonly kind: "snapshot";
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
      readonly latestLocalTurnOrdinal: number;
      readonly historyCursor?: string | null;
      readonly hasMoreHistory?: boolean;
    })
  | (GateOpts & { readonly kind: "json"; readonly status: number; readonly body: unknown })
  | (GateOpts & { readonly kind: "status"; readonly status: number; readonly body?: string });

type HistoryResponseSpec =
  | (GateOpts & HistoryPageInput & { readonly kind: "page" })
  | (GateOpts & { readonly kind: "status"; readonly status: number; readonly body?: string });

interface ThreadOpenOptions {
  readonly noise?: boolean;
  readonly bounded?: (url: URL) => BoundedResponseSpec;
  readonly history?: "deferred" | ((url: URL) => HistoryResponseSpec);
  readonly initialItems?: (
    input: OrchestrationV2SubscribeThreadInput,
    attemptNumber: number,
  ) => ReadonlyArray<OrchestrationV2ThreadStreamItemType>;
  readonly getTurnItem?: (itemId: TurnItemId) => OrchestrationV2TurnItem | null;
  readonly gateStorageLoad?: {
    readonly threadId: ThreadId;
    readonly gate: string;
    readonly skipFirst?: number;
  };
}

interface ThreadExpectSpec {
  readonly status?: EnvironmentThreadState["status"];
  readonly notStatus?: EnvironmentThreadState["status"];
  readonly sequence?: number;
  readonly minSequence?: number;
  readonly title?: string;
  readonly sameProjectionAs?: string;
  readonly history?: Partial<EnvironmentThreadState["history"]>;
  readonly visibleItems?: ReadonlyArray<string>;
  readonly visibleItemsPrefix?: ReadonlyArray<string>;
  readonly visibleItemsInclude?: ReadonlyArray<string>;
  readonly turnItems?: ReadonlyArray<string>;
  readonly messages?: ReadonlyArray<string>;
  readonly messagesInclude?: ReadonlyArray<string>;
  readonly itemStatus?: Readonly<Record<string, "completed" | "running">>;
  readonly deferredItems?: ReadonlyArray<string>;
  readonly expandedItems?: ReadonlyArray<string>;
}

interface ThreadHostExpectSpec {
  readonly boundedRequests?: number;
  readonly boundedDeferTurns?: ReadonlyArray<string | null>;
  readonly historyCount?: number;
  readonly historyCursors?: ReadonlyArray<string | null>;
  readonly lastHistoryParams?: Readonly<Record<string, string | null>>;
  readonly subscribeInputs?: ReadonlyArray<{
    readonly afterSequence?: number | undefined;
    readonly acceptDeferredTurns?: boolean | undefined;
  }>;
  readonly getTurnItemCalls?: ReadonlyArray<string>;
  readonly subs?: { readonly opened?: number; readonly active?: number };
  readonly threadLoads?: number;
  readonly threadRemoves?: number;
}

interface PendingHistoryLoad {
  readonly transport: "rpc" | "http";
  readonly cursor: string | null;
  readonly requestIndex: number | undefined;
  readonly response: Deferred.Deferred<OrchestrationV2ThreadHistoryPage>;
  readonly closed: Deferred.Deferred<void>;
}

const makeBoxContext = Effect.fn("ThreadStory.makeBoxContext")(function* () {
  return {
    subs: undefined as RpcStreamRecorder<OrchestrationV2ThreadStreamItemType> | undefined,
    boundedRequestQueue: yield* Queue.unbounded<number>(),
    historyLoads: yield* Queue.unbounded<PendingHistoryLoad>(),
    subscribeInputs: [] as Array<OrchestrationV2SubscribeThreadInput>,
    getTurnItemCalls: [] as Array<TurnItemId>,
    boundedUrls: [] as Array<URL>,
    historyUrls: [] as Array<URL>,
    currentSub: undefined as ThreadSub | undefined,
    namedSubs: new Map<string, ThreadSub>(),
    currentHistoryLoad: undefined as PendingHistoryLoad | undefined,
    namedHistoryLoads: new Map<string, PendingHistoryLoad>(),
    gates: new Map<
      string,
      { readonly started: Deferred.Deferred<void>; readonly released: Deferred.Deferred<void> }
    >(),
    savedProjections: new Map<string, OrchestrationV2ThreadProjection>(),
    tasks: new Map<string, Fiber.Fiber<LoadEarlierResult | void, never>>(),
    warmAtoms: undefined as
      | {
          readonly registry: AtomRegistry.AtomRegistry;
          readonly details: ReturnType<typeof createEnvironmentThreadDetailAtoms>;
          readonly mounted: Map<ThreadId, () => void>;
          readonly existsAtoms: Map<ThreadId, Atom.Writable<boolean>>;
          readonly localDraftAtoms: Map<ThreadId, Atom.Writable<boolean>>;
          readonly existsAtomFor: (threadId: ThreadId) => Atom.Writable<boolean>;
          readonly localDraftAtomFor: (threadId: ThreadId) => Atom.Writable<boolean>;
        }
      | undefined,
    liveThreads: new Map<
      ThreadId,
      {
        readonly scope: Scope.Closeable;
        readonly ref: SubscriptionRef.SubscriptionRef<EnvironmentThreadState>;
      }
    >(),
  };
});

type ThreadBoxContext = Effect.Success<ReturnType<typeof makeBoxContext>>;

const boxStore = createHostStore("Thread box", makeBoxContext);

const requireEntry = <T>(value: T | undefined, description: string): T => {
  if (value === undefined) throw new Error(description);
  return value;
};

const getOrCreateGate = (ctx: ThreadBoxContext, name: string) => {
  let gate = ctx.gates.get(name);
  if (gate === undefined) {
    gate = { started: Deferred.makeUnsafe<void>(), released: Deferred.makeUnsafe<void>() };
    ctx.gates.set(name, gate);
  }
  return gate;
};

const requireSub = (state: ClientStoryState, box: HostRef, name?: string) => {
  const ctx = boxStore.require(state, box);
  return requireEntry(
    name === undefined ? ctx.currentSub : ctx.namedSubs.get(name),
    `No thread subscription${name ? ` '${name}'` : ""} for '${box.environmentId}'`,
  );
};

const requireHistoryLoad = (state: ClientStoryState, box: HostRef, name?: string) => {
  const ctx = boxStore.require(state, box);
  return requireEntry(
    name === undefined ? ctx.currentHistoryLoad : ctx.namedHistoryLoads.get(name),
    `No history load${name ? ` '${name}'` : ""} for '${box.environmentId}'`,
  );
};

const historyController = (state: ClientStoryState) =>
  Context.get(state.runtimeContext(), ThreadHistoryController.ThreadHistoryController);

const readThreadState = Effect.fn("ThreadStory.readThreadState")(function* (
  state: ClientStoryState,
  box: HostRef,
  threadId: ThreadId,
  awaitPredicate?: (value: EnvironmentThreadState) => boolean,
) {
  const ctx = boxStore.require(state, box);
  const live = ctx.liveThreads.get(threadId);
  if (live !== undefined) {
    return awaitPredicate === undefined
      ? yield* SubscriptionRef.get(live.ref)
      : yield* awaitRef(live.ref, awaitPredicate);
  }
  if (ctx.warmAtoms !== undefined) {
    const atom = ctx.warmAtoms.details.stateAtom({ environmentId: box.environmentId, threadId });
    return awaitPredicate === undefined
      ? ctx.warmAtoms.registry.get(atom)
      : yield* awaitAtom(ctx.warmAtoms.registry, atom, awaitPredicate);
  }
  throw new Error(
    `Thread '${threadId}' on '${box.environmentId}' is neither mounted nor opened live`,
  );
});

const applyGateOrSignal = Effect.fn("ThreadStory.applyGateOrSignal")(function* (
  ctx: ThreadBoxContext,
  spec: GateOpts,
) {
  if (spec.signal !== undefined) {
    yield* Deferred.succeed(getOrCreateGate(ctx, spec.signal).started, undefined);
  }
  if (spec.gate !== undefined) {
    const gate = getOrCreateGate(ctx, spec.gate);
    yield* Deferred.succeed(gate.started, undefined);
    yield* Deferred.await(gate.released);
  }
});

const toHistoryPage = (page: HistoryPageInput): OrchestrationV2ThreadHistoryPage => ({
  snapshotSequence: page.snapshotSequence,
  items: projectRows(page.items, page.threadId ?? THREAD_ID),
  ...(page.messages !== undefined ? { messages: page.messages } : {}),
  ...(page.deferredTurn !== undefined ? { deferredTurn: page.deferredTurn } : {}),
  nextCursor: page.nextCursor ?? null,
  hasMoreHistory: page.hasMoreHistory ?? false,
});

const assertLoadEarlierResult = (
  result: LoadEarlierResult | void,
  expected: LoadEarlierResult["_tag"],
) => {
  if (result === undefined) {
    throw new Error(`Expected loadEarlier result '${expected}' but task returned void`);
  }
  if (expected === "error") expect(result._tag).toBe("error");
  else expect(result).toEqual({ _tag: expected });
};

const matchesSpec = (cur: EnvironmentThreadState, spec: ThreadExpectSpec): boolean => {
  if (spec.status !== undefined && cur.status !== spec.status) return false;
  if (spec.sequence !== undefined && cur.sequence !== spec.sequence) return false;
  if (spec.minSequence !== undefined && cur.sequence < spec.minSequence) return false;
  if (spec.history !== undefined) {
    for (const [key, expected] of Object.entries(spec.history)) {
      if (cur.history[key as keyof EnvironmentThreadState["history"]] !== expected) return false;
    }
  }
  const needsData =
    spec.title !== undefined ||
    spec.visibleItems !== undefined ||
    spec.visibleItemsInclude !== undefined ||
    spec.turnItems !== undefined;
  if (!needsData) return true;
  if (Option.isNone(cur.data)) return false;
  const data = cur.data.value;
  if (spec.title !== undefined && data.thread.title !== spec.title) return false;
  if (spec.visibleItems !== undefined) {
    const actual = data.visibleTurnItems.map((r) => String(r.sourceItemId));
    if (actual.length !== spec.visibleItems.length) return false;
    if (actual.some((id, idx) => id !== spec.visibleItems![idx])) return false;
  }
  if (spec.visibleItemsInclude !== undefined) {
    const ids = new Set(data.visibleTurnItems.map((r) => String(r.sourceItemId)));
    if (spec.visibleItemsInclude.some((id) => !ids.has(id))) return false;
  }
  if (spec.turnItems !== undefined) {
    const actual = data.turnItems.map((item) => String(item.id));
    if (actual.length !== spec.turnItems.length) return false;
    if (actual.some((id, idx) => id !== spec.turnItems![idx])) return false;
  }
  return true;
};

const assertThreadExpect = (
  cur: EnvironmentThreadState,
  spec: ThreadExpectSpec,
  ctx: ThreadBoxContext,
) => {
  if (spec.status !== undefined) expect(cur.status).toBe(spec.status);
  if (spec.notStatus !== undefined) expect(cur.status).not.toBe(spec.notStatus);
  if (spec.sequence !== undefined) expect(cur.sequence).toBe(spec.sequence);
  if (spec.minSequence !== undefined) expect(cur.sequence).toBeGreaterThanOrEqual(spec.minSequence);
  if (spec.history !== undefined) expect(cur.history).toMatchObject(spec.history);

  const data = () => Option.getOrThrow(cur.data);
  if (spec.title !== undefined) expect(data().thread.title).toBe(spec.title);
  if (spec.sameProjectionAs !== undefined) {
    expect(data()).toBe(
      requireEntry(
        ctx.savedProjections.get(spec.sameProjectionAs),
        `No remembered projection '${spec.sameProjectionAs}'`,
      ),
    );
  }
  if (spec.visibleItems !== undefined) {
    expect(data().visibleTurnItems.map((r) => String(r.sourceItemId))).toEqual(spec.visibleItems);
  }
  if (spec.visibleItemsPrefix !== undefined) {
    expect(
      data()
        .visibleTurnItems.slice(0, spec.visibleItemsPrefix.length)
        .map((r) => String(r.sourceItemId)),
    ).toEqual(spec.visibleItemsPrefix);
  }
  if (spec.visibleItemsInclude !== undefined) {
    const ids = new Set(data().visibleTurnItems.map((r) => String(r.sourceItemId)));
    for (const id of spec.visibleItemsInclude) expect(ids.has(id)).toBe(true);
  }
  if (spec.turnItems !== undefined) {
    expect(data().turnItems.map((item) => String(item.id))).toEqual(spec.turnItems);
  }
  if (spec.messages !== undefined) {
    expect(data().messages.map((m) => String(m.id))).toEqual(spec.messages);
  }
  if (spec.messagesInclude !== undefined) {
    const ids = new Set(data().messages.map((m) => String(m.id)));
    for (const id of spec.messagesInclude) expect(ids.has(id)).toBe(true);
  }
  if (spec.itemStatus !== undefined) {
    for (const [itemId, status] of Object.entries(spec.itemStatus)) {
      expect(data().turnItems.find((item) => String(item.id) === itemId)?.status).toBe(status);
    }
  }
  if (spec.deferredItems !== undefined) {
    expect(
      data()
        .visibleTurnItems.filter((r) => r.item.deferredWork?.deferredTurn === true)
        .map((r) => String(r.sourceItemId)),
    ).toEqual(spec.deferredItems);
  }
  if (spec.expandedItems !== undefined) {
    for (const id of spec.expandedItems) {
      const row = data().visibleTurnItems.find((r) => String(r.sourceItemId) === id);
      expect(row).toBeDefined();
      expect(row?.item.deferredWork).toBeUndefined();
    }
  }
};

function baseTurnItem(
  id: string,
  runId: RunId | null,
  ordinal: number,
  threadId: ThreadId,
  status: "completed" | "running" = "completed",
) {
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: runId === null ? null : NodeId.make(`node:${runId}`),
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status,
    startedAt: v2Now,
    completedAt: status === "running" ? null : v2Now,
    updatedAt: v2Now,
  };
}

function projectRows(
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  threadId: ThreadId = THREAD_ID,
): Array<OrchestrationV2ProjectedTurnItem> {
  return items.map((item, position) => ({
    position,
    visibility: "local" as const,
    sourceThreadId: threadId,
    sourceItemId: item.id,
    item,
  }));
}

function makeWorkItem(
  id: string,
  runId: RunId | null,
  ordinal: number,
  options?: {
    readonly threadId?: ThreadId;
    readonly deferredWork?: OrchestrationV2TurnItem["deferredWork"];
    readonly status?: "completed" | "running";
    readonly title?: string;
    readonly input?: string;
    readonly output?: string;
  },
): OrchestrationV2TurnItem {
  return {
    ...baseTurnItem(id, runId, ordinal, options?.threadId ?? THREAD_ID, options?.status),
    type: "command_execution",
    title: options?.title ?? id,
    input: options?.input ?? `echo ${id}`,
    exitCode: 0,
    ...(options?.output !== undefined ? { output: options.output } : {}),
    ...(options?.deferredWork !== undefined ? { deferredWork: options.deferredWork } : {}),
  };
}

function makeTurnMessage(
  id: string,
  messageId: string,
  runId: RunId,
  ordinal: number,
  text: string,
  threadId: ThreadId = THREAD_ID,
): {
  readonly item: OrchestrationV2TurnItem;
  readonly message: OrchestrationV2ConversationMessage;
} {
  return {
    item: {
      ...baseTurnItem(id, runId, ordinal, threadId),
      type: "assistant_message",
      title: null,
      messageId: MessageId.make(messageId),
      text,
      streaming: false,
    },
    message: {
      id: MessageId.make(messageId),
      threadId,
      runId,
      nodeId: NodeId.make(`node:${runId}`),
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdAt: MESSAGE_AT,
      updatedAt: MESSAGE_AT,
      createdBy: "agent",
      creationSource: "provider",
    },
  };
}

export const Thread = {
  THREAD_ID,

  box(id: string, extra?: Partial<Omit<FakeHostOptions, "environmentId">>): HostRef {
    return Host.define(id, { label: id, httpBaseUrl: `https://${id}.example.test`, ...extra });
  },

  workItem: makeWorkItem,
  turnMessage: makeTurnMessage,

  deferredRun(
    prefix: string,
    baseOrdinal: number,
    options?: {
      readonly threadId?: ThreadId;
      readonly cursor?: string;
      readonly legacyCursor?: string;
      readonly itemCount?: number;
      readonly lastOrdinal?: number;
      readonly midOffset?: number;
      readonly finalOffset?: number;
    },
  ) {
    const threadId = options?.threadId ?? THREAD_ID;
    const runId = RunId.make(`run-${prefix}`);
    const cursor = options?.cursor ?? `cursor-${prefix}`;
    const itemCount = options?.itemCount ?? 160;
    const lastOrdinal = options?.lastOrdinal ?? baseOrdinal + itemCount - 1;
    const anchorId = `item-${prefix}-anchor`;

    return {
      runId,
      cursor,
      anchorId,
      anchor: makeWorkItem(anchorId, runId, baseOrdinal, {
        threadId,
        deferredWork: { cursor, itemCount, lastOrdinal, deferredTurn: true },
      }),
      legacyAnchor:
        options?.legacyCursor === undefined
          ? undefined
          : makeWorkItem(anchorId, runId, baseOrdinal, {
              threadId,
              deferredWork: {
                cursor: options.legacyCursor,
                itemCount: Math.max(1, itemCount - 1),
                lastOrdinal,
              },
            }),
      expandedAnchor: makeWorkItem(anchorId, runId, baseOrdinal, { threadId }),
      mid: makeTurnMessage(
        `item-${prefix}-mid`,
        `msg-${prefix}-mid`,
        runId,
        baseOrdinal + (options?.midOffset ?? 80),
        `Mid note ${prefix}`,
        threadId,
      ),
      final: makeTurnMessage(
        `item-${prefix}-final`,
        `msg-${prefix}-final`,
        runId,
        baseOrdinal + (options?.finalOffset ?? 160),
        `Final ${prefix}`,
        threadId,
      ),
    };
  },

  projection(options?: {
    readonly threadId?: ThreadId;
    readonly title?: string;
    readonly activeRunId?: string;
    readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
    readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  }): OrchestrationV2ThreadProjection {
    const threadId = options?.threadId ?? THREAD_ID;
    const turnItems = [...(options?.turnItems ?? [])];
    return {
      ...v2Projection,
      thread: {
        ...v2Projection.thread,
        id: threadId,
        title: options?.title ?? v2Projection.thread.title,
        lineage: { ...v2Projection.thread.lineage, rootThreadId: threadId },
      },
      ...(options?.activeRunId === undefined
        ? {}
        : {
            runs: [
              {
                id: RunId.make(options.activeRunId),
                threadId,
                ordinal: 99,
                providerInstanceId: v2Projection.thread.providerInstanceId,
                modelSelection: v2Projection.thread.modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make(`user-${options.activeRunId}`),
                rootNodeId: null,
                activeAttemptId: null,
                status: "running" as const,
                requestedAt: v2Now,
                startedAt: v2Now,
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            ],
          }),
      messages: [...(options?.messages ?? [])],
      turnItems,
      visibleTurnItems: projectRows(turnItems, threadId),
    };
  },

  cursor(threadId: ThreadId, fields: Record<string, unknown>): string {
    return Buffer.from(
      JSON.stringify({ v: 1, seq: 0, st: String(threadId), inclusive: true, ...fields }),
      "utf8",
    ).toString("base64url");
  },

  snapshot(
    snapshotSequence: number,
    projection: OrchestrationV2ThreadProjection,
    options?: {
      readonly historyCursor?: string | null;
      readonly hasMoreHistory?: boolean;
      readonly latestLocalTurnOrdinal?: number;
    },
  ): OrchestrationV2ThreadStreamItemType {
    return { kind: "snapshot", snapshotSequence, projection, ...options };
  },

  synced: (): OrchestrationV2ThreadStreamItemType => ({ kind: "synchronized" }),

  titleEvent(
    projection: OrchestrationV2ThreadProjection,
    sequence: number,
    title: string,
  ): OrchestrationV2ThreadStreamItemType {
    return {
      kind: "event",
      sequence,
      event: {
        id: EventId.make(`title-${projection.thread.id}-${sequence}`),
        type: "thread.metadata-updated",
        threadId: projection.thread.id,
        occurredAt: projection.thread.updatedAt,
        payload: { ...projection.thread, title },
      },
    };
  },

  workItemEvent(
    threadId: ThreadId,
    runId: RunId,
    sequence: number,
    itemId: string,
    ordinal: number,
  ): OrchestrationV2ThreadStreamItemType {
    return {
      kind: "event",
      sequence,
      event: {
        id: EventId.make(`event:${threadId}:${sequence}`),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: NodeId.make(`node:${runId}`),
        occurredAt: v2Now,
        payload: makeWorkItem(itemId, runId, ordinal, { threadId }),
      },
    };
  },

  boundedSnapshot(
    snapshotSequence: number,
    projection: OrchestrationV2ThreadProjection,
    latestLocalTurnOrdinal: number,
    options?: GateOpts & {
      readonly historyCursor?: string | null;
      readonly hasMoreHistory?: boolean;
    },
  ): BoundedResponseSpec {
    return { kind: "snapshot", snapshotSequence, projection, latestLocalTurnOrdinal, ...options };
  },

  historyPage(
    snapshotSequence: number,
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    options?: GateOpts & Omit<HistoryPageInput, "snapshotSequence" | "items">,
  ): HistoryResponseSpec {
    return { kind: "page", snapshotSequence, items, ...options };
  },

  httpJson: (status: number, body: unknown, options?: GateOpts) => ({
    kind: "json" as const,
    status,
    body,
    ...options,
  }),

  httpStatus: (status: number, body = "", options?: GateOpts) => ({
    kind: "status" as const,
    status,
    body,
    ...options,
  }),

  open(box: HostRef, options: ThreadOpenOptions = {}): StoryStep {
    return doStep(`open thread host ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const ctx = yield* boxStore.getOrCreate(state, box);

        if (options.bounded !== undefined) {
          const handleBounded = options.bounded;
          host.setHttpPatternHandler(
            "bounded",
            (p) => p.endsWith("/bounded"),
            ({ url }) =>
              Effect.gen(function* () {
                ctx.boundedUrls.push(url);
                yield* Queue.offer(ctx.boundedRequestQueue, ctx.boundedUrls.length);
                const spec = handleBounded(url);
                yield* applyGateOrSignal(ctx, spec);
                if (spec.kind === "json") return Response.json(spec.body, { status: spec.status });
                if (spec.kind === "status") {
                  return new Response(spec.body ?? "", { status: spec.status });
                }
                return Response.json(
                  encodeBoundedSnapshot({
                    snapshotSequence: spec.snapshotSequence,
                    projection: spec.projection,
                    historyCursor: spec.historyCursor ?? null,
                    hasMoreHistory: spec.hasMoreHistory ?? false,
                    latestLocalTurnOrdinal: spec.latestLocalTurnOrdinal,
                  }),
                );
              }),
          );
        }

        if (options.history === "deferred") {
          host.setHttpPatternHandler(
            "history",
            (p) => p.endsWith("/history"),
            ({ url }) =>
              Effect.gen(function* () {
                ctx.historyUrls.push(url);
                const response = yield* Deferred.make<OrchestrationV2ThreadHistoryPage>();
                const closed = yield* Deferred.make<void>();
                yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
                yield* Queue.offer(ctx.historyLoads, {
                  transport: "http",
                  cursor: url.searchParams.get("cursor"),
                  requestIndex: host.httpRequests.length - 1,
                  response,
                  closed,
                });
                return Response.json(encodeHistoryPage(yield* Deferred.await(response)));
              }).pipe(Effect.scoped),
          );
          host.setRpcHandler(
            ORCHESTRATION_V2_WS_METHODS.getThreadHistoryPage,
            ({ socket, request, interrupted }) =>
              Effect.gen(function* () {
                const input = decodeGetThreadHistoryPageInput(request.payload);
                const response = yield* Deferred.make<OrchestrationV2ThreadHistoryPage>();
                const closed = yield* Deferred.make<void>();
                yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
                yield* Queue.offer(ctx.historyLoads, {
                  transport: "rpc",
                  cursor: input.cursor,
                  requestIndex: undefined,
                  response,
                  closed,
                });
                yield* Effect.raceFirst(
                  Deferred.await(interrupted),
                  Deferred.await(response).pipe(
                    Effect.flatMap((page) =>
                      Effect.sync(() => {
                        if (socket.readyState === FakeWebSocket.OPEN) {
                          socket.sendExitSuccess(request.id, encodeHistoryPage(page));
                        }
                      }),
                    ),
                  ),
                );
              }).pipe(Effect.scoped),
          );
        } else if (options.history !== undefined) {
          const handleHistory = options.history;
          host.setHttpPatternHandler(
            "history",
            (p) => p.endsWith("/history"),
            ({ url }) =>
              Effect.gen(function* () {
                ctx.historyUrls.push(url);
                const spec = handleHistory(url);
                yield* applyGateOrSignal(ctx, spec);
                if (spec.kind === "status") {
                  return new Response(spec.body ?? "", { status: spec.status });
                }
                return Response.json(encodeHistoryPage(toHistoryPage(spec)));
              }),
          );
        }

        if (options.getTurnItem !== undefined) {
          const resolveItem = options.getTurnItem;
          host.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.getTurnItem, ({ socket, request }) =>
            Effect.sync(() => {
              const input = decodeGetTurnItemInput(request.payload);
              ctx.getTurnItemCalls.push(input.itemId);
              socket.sendExitSuccess(
                request.id,
                encodeGetTurnItemResult({ item: resolveItem(input.itemId) }),
              );
            }),
          );
        }

        ctx.subs = yield* recordRpcStream<OrchestrationV2ThreadStreamItemType>(
          host,
          ORCHESTRATION_V2_WS_METHODS.subscribeThread,
          {
            encode: encodeStreamItem,
            onSub: (sub, index) => {
              const input = decodeSubscribeThreadInput(sub.request.payload);
              ctx.subscribeInputs.push(input);
              const initial = options.initialItems?.(input, index + 1) ?? [];
              if (initial.length > 0 && sub.socket.readyState === FakeWebSocket.OPEN) {
                sub.send(...initial);
              }
            },
          },
        );

        if (options.gateStorageLoad !== undefined) {
          const { threadId, gate: gateName, skipFirst = 0 } = options.gateStorageLoad;
          let loadCalls = 0;
          state.storage.beforeLoadThread = (_envId, loadedThreadId) => {
            if (loadedThreadId !== threadId) return Effect.void;
            loadCalls += 1;
            if (loadCalls <= skipFirst) return Effect.void;
            const gate = getOrCreateGate(ctx, gateName);
            return Deferred.succeed(gate.started, undefined).pipe(
              Effect.andThen(Deferred.await(gate.released)),
            );
          };
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              state.storage.beforeLoadThread = undefined;
            }),
          );
        }

        if (options.noise === true) {
          state.pinNoise(box);
        }
        yield* Client.registerBearer(box).run(state);
        yield* state.awaitState(box.environmentId, (s) => s.phase === "connected", "connected");
      }),
    );
  },

  awaitGate: (box: HostRef, name: string): StoryStep =>
    doStep(`await gate '${name}' on ${box.environmentId}`, (state) =>
      Deferred.await(getOrCreateGate(boxStore.require(state, box), name).started),
    ),

  releaseGate: (box: HostRef, name: string): StoryStep =>
    doStep(`release gate '${name}' on ${box.environmentId}`, (state) =>
      Deferred.succeed(
        getOrCreateGate(boxStore.require(state, box), name).released,
        undefined,
      ).pipe(Effect.asVoid),
    ),

  flushMicrotasks: (): StoryStep =>
    doStep("flush microtasks", () =>
      Effect.gen(function* () {
        for (let count = 0; count < 6; count += 1) {
          yield* Effect.promise(() => Promise.resolve());
          yield* Effect.yieldNow;
        }
      }),
    ),

  mount: (
    box: HostRef,
    threadId: ThreadId = THREAD_ID,
    options?: { readonly exists?: boolean; readonly localDraft?: boolean },
  ): StoryStep =>
    doStep(`mount thread ${threadId} on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* boxStore.getOrCreate(state, box);
        if (ctx.warmAtoms === undefined) {
          const registry = yield* makeAtomRegistry({
            defaultIdleTTL: 60_000,
            timeoutResolution: 1,
          });
          const existsAtoms = new Map<ThreadId, Atom.Writable<boolean>>();
          const localDraftAtoms = new Map<ThreadId, Atom.Writable<boolean>>();
          const existsAtomFor = (id: ThreadId) => {
            let atom = existsAtoms.get(id);
            if (atom === undefined) {
              atom = Atom.make(true);
              existsAtoms.set(id, atom);
            }
            return atom;
          };
          const localDraftAtomFor = (id: ThreadId) => {
            let atom = localDraftAtoms.get(id);
            if (atom === undefined) {
              atom = Atom.make(false);
              localDraftAtoms.set(id, atom);
            }
            return atom;
          };
          const raw = createEnvironmentThreadStateAtoms(
            yield* makeAtomRuntime(state),
            (ref) => existsAtomFor(ref.threadId),
            (ref) => localDraftAtomFor(ref.threadId),
          );
          ctx.warmAtoms = {
            registry,
            details: createEnvironmentThreadDetailAtoms(raw.stateAtom),
            mounted: new Map(),
            existsAtoms,
            localDraftAtoms,
            existsAtomFor,
            localDraftAtomFor,
          };
        }
        if (options?.exists !== undefined) {
          ctx.warmAtoms.registry.set(ctx.warmAtoms.existsAtomFor(threadId), options.exists);
        }
        if (options?.localDraft !== undefined) {
          ctx.warmAtoms.registry.set(ctx.warmAtoms.localDraftAtomFor(threadId), options.localDraft);
        }
        const atom = ctx.warmAtoms.details.stateAtom({
          environmentId: box.environmentId,
          threadId,
        });
        ctx.warmAtoms.mounted.set(threadId, ctx.warmAtoms.registry.mount(atom));
      }),
    ),

  setExists: (box: HostRef, threadId: ThreadId, exists: boolean): StoryStep =>
    doStep(
      `set shell exists=${String(exists)} for ${threadId} on ${box.environmentId}`,
      (state) => {
        const warm = requireEntry(
          boxStore.require(state, box).warmAtoms,
          `Thread '${threadId}' on '${box.environmentId}' has no warm atoms`,
        );
        warm.registry.set(warm.existsAtomFor(threadId), exists);
      },
    ),

  awaitBoundedRequest: (box: HostRef, expectedCount?: number): StoryStep =>
    doStep(`host ${box.environmentId} receives bounded snapshot request`, (state) =>
      Effect.gen(function* () {
        const count = yield* Queue.take(boxStore.require(state, box).boundedRequestQueue);
        if (expectedCount !== undefined) expect(count).toBe(expectedCount);
      }),
    ),

  unmount: (box: HostRef, threadId: ThreadId = THREAD_ID): StoryStep =>
    doStep(`unmount thread ${threadId} on ${box.environmentId}`, (state) => {
      const ctx = boxStore.require(state, box);
      const unmount = requireEntry(
        ctx.warmAtoms?.mounted.get(threadId),
        `Thread '${threadId}' on '${box.environmentId}' is not mounted`,
      );
      ctx.warmAtoms?.mounted.delete(threadId);
      unmount();
    }),

  openLive: (box: HostRef, threadId: ThreadId = THREAD_ID): StoryStep =>
    doStep(`open live thread ${threadId} on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* boxStore.getOrCreate(state, box);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() =>
          Scope.close(scope, Exit.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                ctx.liveThreads.delete(threadId);
              }),
            ),
          ),
        );
        const ref = yield* state
          .registry()
          .run(box.environmentId, makeEnvironmentThreadState(threadId))
          .pipe(Effect.provide(state.runtimeContext()), Scope.provide(scope));
        ctx.liveThreads.set(threadId, { scope, ref });
        yield* awaitRef(ref, (next) => next.status === "live" && Option.isSome(next.data));
      }),
    ),

  acceptSub: (
    box: HostRef,
    options?: {
      readonly as?: string;
      readonly match?: Partial<OrchestrationV2SubscribeThreadInput>;
      readonly without?: ReadonlyArray<keyof OrchestrationV2SubscribeThreadInput>;
    },
  ): StoryStep =>
    doStep(
      `host ${box.environmentId} receives subscribeThread${options?.as ? ` (${options.as})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = boxStore.require(state, box);
          const sub = yield* requireEntry(
            ctx.subs,
            `Thread host '${box.environmentId}' was not opened`,
          ).take();
          ctx.currentSub = sub;
          if (options?.as !== undefined) ctx.namedSubs.set(options.as, sub);
          const input = decodeSubscribeThreadInput(sub.request.payload);
          if (options?.match !== undefined) expect(input).toMatchObject(options.match);
          for (const forbidden of options?.without ?? []) expect(input[forbidden]).toBeUndefined();
        }),
    ),

  push: (box: HostRef, ...items: ReadonlyArray<OrchestrationV2ThreadStreamItemType>): StoryStep =>
    doStep(`host ${box.environmentId} pushes ${items.length} thread item(s)`, (state) => {
      requireSub(state, box).send(...items);
    }),

  pushOn: (
    box: HostRef,
    subName: string,
    ...items: ReadonlyArray<OrchestrationV2ThreadStreamItemType>
  ): StoryStep =>
    doStep(`host ${box.environmentId} pushes ${items.length} item(s) on '${subName}'`, (state) => {
      requireSub(state, box, subName).send(...items);
    }),

  awaitSubClosed: (box: HostRef, subName?: string): StoryStep =>
    doStep(
      `await thread subscription closed on ${box.environmentId}${subName ? ` (${subName})` : ""}`,
      (state) => {
        const sub = requireSub(state, box, subName);
        return Deferred.await(sub.interrupted).pipe(Effect.andThen(Deferred.await(sub.closed)));
      },
    ),

  acceptHistoryLoad: (
    box: HostRef,
    options?: {
      readonly as?: string;
      readonly cursor?: string | null;
      readonly transport?: "rpc" | "http";
    },
  ): StoryStep =>
    doStep(
      `host ${box.environmentId} receives history load${options?.as ? ` (${options.as})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = boxStore.require(state, box);
          const load = yield* Queue.take(ctx.historyLoads);
          ctx.currentHistoryLoad = load;
          if (options?.as !== undefined) ctx.namedHistoryLoads.set(options.as, load);
          if (options?.cursor !== undefined) expect(load.cursor).toBe(options.cursor);
          if (options?.transport !== undefined) expect(load.transport).toBe(options.transport);
        }),
    ),

  resolveHistoryLoad: (box: HostRef, page: HistoryPageInput, loadName?: string): StoryStep =>
    doStep(
      `resolve history load on ${box.environmentId}${loadName ? ` (${loadName})` : ""}`,
      (state) =>
        Deferred.succeed(
          requireHistoryLoad(state, box, loadName).response,
          toHistoryPage(page),
        ).pipe(Effect.asVoid),
    ),

  awaitHistoryAborted: (box: HostRef, loadName?: string): StoryStep =>
    expectStep(
      `history load aborted on ${box.environmentId}${loadName ? ` (${loadName})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const load = requireHistoryLoad(state, box, loadName);
          yield* Deferred.await(load.closed);
          if (load.requestIndex !== undefined) {
            expect(state.host(box).httpRequests[load.requestIndex]?.aborted).toBe(true);
          }
        }),
    ),

  loadEarlier: (
    box: HostRef,
    threadId: ThreadId,
    options?: {
      readonly as?: string;
      readonly throughEntryId?: string;
      readonly workAnchorId?: string;
      readonly range?: ThreadHistoryController.ThreadHistoryRangeRequest;
      readonly expect?: LoadEarlierResult["_tag"];
    },
  ): StoryStep =>
    doStep(
      `${options?.as ? `start loadEarlier '${options.as}'` : "loadEarlier"} on ${threadId}`,
      (state) =>
        Effect.gen(function* () {
          const effect = historyController(state).loadEarlier(
            box.environmentId,
            threadId,
            options?.throughEntryId,
            options?.workAnchorId,
            options?.range,
          );
          if (options?.as !== undefined) {
            boxStore.require(state, box).tasks.set(options.as, yield* Effect.forkScoped(effect));
            return;
          }
          const result = yield* effect;
          if (options?.expect !== undefined) assertLoadEarlierResult(result, options.expect);
        }),
    ),

  reconcilePendingWork: (
    box: HostRef,
    threadId: ThreadId,
    options?: { readonly as?: string },
  ): StoryStep =>
    doStep(
      `${options?.as ? `start reconcilePendingWork '${options.as}'` : "reconcilePendingWork"} on ${threadId}`,
      (state) =>
        Effect.gen(function* () {
          const effect = historyController(state).reconcilePendingWork(box.environmentId, threadId);
          if (options?.as !== undefined) {
            boxStore.require(state, box).tasks.set(options.as, yield* Effect.forkScoped(effect));
            return;
          }
          yield* effect;
        }),
    ),

  awaitTask: (
    box: HostRef,
    name: string,
    options?: { readonly expect?: LoadEarlierResult["_tag"] },
  ): StoryStep =>
    doStep(`await task '${name}' on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const fiber = requireEntry(
          ctx.tasks.get(name),
          `No task '${name}' for '${box.environmentId}'`,
        );
        ctx.tasks.delete(name);
        if (options?.expect === undefined) {
          yield* Fiber.await(fiber);
          return;
        }
        assertLoadEarlierResult(yield* Fiber.join(fiber), options.expect);
      }),
    ),

  remember: (box: HostRef, threadId: ThreadId, key: string): StoryStep =>
    doStep(`remember thread projection '${key}' on ${threadId}`, (state) =>
      Effect.gen(function* () {
        const current = yield* readThreadState(state, box, threadId);
        boxStore.require(state, box).savedProjections.set(key, Option.getOrThrow(current.data));
      }),
    ),

  await: (box: HostRef, threadId: ThreadId, spec: ThreadExpectSpec): StoryStep =>
    expectStep(`await ${box.environmentId}/${threadId} state`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        const current = yield* readThreadState(state, box, threadId, (cur) =>
          matchesSpec(cur, spec),
        );
        assertThreadExpect(current, spec, ctx);
      }),
    ),

  expect: (box: HostRef, threadId: ThreadId, spec: ThreadExpectSpec): StoryStep =>
    expectStep(`expect ${box.environmentId}/${threadId} state`, (state) =>
      Effect.gen(function* () {
        const ctx = boxStore.require(state, box);
        assertThreadExpect(yield* readThreadState(state, box, threadId), spec, ctx);
      }),
    ),

  expectHost: (box: HostRef, spec: ThreadHostExpectSpec): StoryStep =>
    expectStep(`expect host ${box.environmentId} metrics`, (state) => {
      const ctx = boxStore.require(state, box);
      if (spec.boundedRequests !== undefined) {
        expect(
          state.host(box).httpRequests.filter((r) => r.pathname.endsWith("/bounded")),
        ).toHaveLength(spec.boundedRequests);
      }
      if (spec.boundedDeferTurns !== undefined) {
        expect(ctx.boundedUrls.map((u) => u.searchParams.get("deferTurns"))).toEqual(
          spec.boundedDeferTurns,
        );
      }
      if (spec.historyCount !== undefined) expect(ctx.historyUrls).toHaveLength(spec.historyCount);
      if (spec.historyCursors !== undefined) {
        expect(ctx.historyUrls.map((u) => u.searchParams.get("cursor"))).toEqual(
          spec.historyCursors,
        );
      }
      if (spec.lastHistoryParams !== undefined) {
        const last = ctx.historyUrls.at(-1);
        for (const [key, value] of Object.entries(spec.lastHistoryParams)) {
          expect(last?.searchParams.get(key) ?? null).toBe(value);
        }
      }
      if (spec.subscribeInputs !== undefined) {
        expect(ctx.subscribeInputs).toHaveLength(spec.subscribeInputs.length);
        spec.subscribeInputs.forEach((expected, index) => {
          const actual = ctx.subscribeInputs[index];
          if ("afterSequence" in expected)
            expect(actual?.afterSequence).toBe(expected.afterSequence);
          if ("acceptDeferredTurns" in expected) {
            expect(actual?.acceptDeferredTurns).toBe(expected.acceptDeferredTurns);
          }
        });
      }
      if (spec.getTurnItemCalls !== undefined) {
        expect(ctx.getTurnItemCalls).toEqual(spec.getTurnItemCalls);
      }
      if (spec.subs !== undefined) {
        if (spec.subs.opened !== undefined)
          expect(ctx.subs?.all.length ?? 0).toBe(spec.subs.opened);
        if (spec.subs.active !== undefined) {
          expect(ctx.subs?.activeCount() ?? 0).toBe(spec.subs.active);
        }
      }
      if (spec.threadLoads !== undefined) {
        expect(state.storage.counters.threadLoads).toBe(spec.threadLoads);
      }
      if (spec.threadRemoves !== undefined) {
        expect(state.storage.counters.threadRemoves).toBe(spec.threadRemoves);
      }
    }),
};
