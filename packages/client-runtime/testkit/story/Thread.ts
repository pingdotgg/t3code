import {
  EnvironmentId,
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
import type { InMemoryStorage } from "../FakePlatform.ts";
import { Host, doStep, expectStep } from "./Actors.ts";
import {
  atomRegistry as makeAtomRegistry,
  awaitAtom,
  awaitRef,
  type ClientStoryState,
  type HostRef,
  type StoryStep,
} from "./Runner.ts";

const THREAD_ID = v2ThreadId;
const MESSAGE_AT = DateTime.makeUnsafe("2026-06-20T00:00:05.000Z");

const encodeBoundedSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const encodeHistoryPage = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const encodeStreamItem = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadStreamItem));
const encodeStreamItems = (items: ReadonlyArray<OrchestrationV2ThreadStreamItemType>) =>
  items.map((item) => encodeStreamItem(item));
const encodeGetTurnItemResult = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2GetTurnItemResult),
);
const decodeSubscribeThreadInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeThread.input),
);
const decodeGetTurnItemInput = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.getTurnItem.input),
);

interface ThreadSubscriptionHandle {
  readonly input: OrchestrationV2SubscribeThreadInput;
  readonly events: Queue.Queue<ReadonlyArray<OrchestrationV2ThreadStreamItemType>>;
  readonly interrupted: Deferred.Deferred<void>;
  readonly closed: Deferred.Deferred<void>;
}

interface PendingHistoryLoad {
  readonly cursor: string | null;
  readonly requestIndex: number;
  readonly response: Deferred.Deferred<OrchestrationV2ThreadHistoryPage>;
  readonly closed: Deferred.Deferred<void>;
}

interface NamedGate {
  readonly started: Deferred.Deferred<void>;
  readonly released: Deferred.Deferred<void>;
}

type BoundedResponseSpec =
  | {
      readonly kind: "snapshot";
      readonly snapshotSequence: number;
      readonly projection: OrchestrationV2ThreadProjection;
      readonly latestLocalTurnOrdinal: number;
      readonly historyCursor?: string | null;
      readonly hasMoreHistory?: boolean;
      readonly gate?: string;
      readonly signal?: string;
    }
  | {
      readonly kind: "json";
      readonly status: number;
      readonly body: unknown;
      readonly gate?: string;
      readonly signal?: string;
    }
  | {
      readonly kind: "status";
      readonly status: number;
      readonly body?: string;
      readonly gate?: string;
      readonly signal?: string;
    };

type HistoryResponseSpec =
  | {
      readonly kind: "page";
      readonly snapshotSequence: number;
      readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
      readonly threadId?: ThreadId;
      readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly deferredTurn?: true;
      readonly nextCursor?: string | null;
      readonly hasMoreHistory?: boolean;
      readonly gate?: string;
      readonly signal?: string;
    }
  | {
      readonly kind: "status";
      readonly status: number;
      readonly body?: string;
      readonly gate?: string;
      readonly signal?: string;
    };

interface ThreadHostOptions {
  readonly bounded?: (url: URL) => BoundedResponseSpec;
  readonly history?: "deferred" | ((url: URL) => HistoryResponseSpec);
  readonly initialItems?: (
    input: OrchestrationV2SubscribeThreadInput,
    attemptNumber: number,
  ) => ReadonlyArray<OrchestrationV2ThreadStreamItemType>;
  readonly getTurnItem?: (itemId: TurnItemId) => OrchestrationV2TurnItem | null;
  readonly signalOnBatch?: {
    readonly name: string;
    readonly when: (
      batch: ReadonlyArray<OrchestrationV2ThreadStreamItemType>,
      attemptNumber: number,
    ) => boolean;
  };
}

interface WarmAtomBinding {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly details: ReturnType<typeof createEnvironmentThreadDetailAtoms>;
  readonly mounted: Map<ThreadId, () => void>;
}

interface LiveThreadBinding {
  readonly scope: Scope.Closeable;
  readonly ref: SubscriptionRef.SubscriptionRef<EnvironmentThreadState>;
}

interface ThreadBoxContext {
  subs: Queue.Queue<ThreadSubscriptionHandle>;
  historyLoads: Queue.Queue<PendingHistoryLoad>;
  subscribeInputs: Array<OrchestrationV2SubscribeThreadInput>;
  getTurnItemCalls: Array<TurnItemId>;
  boundedUrls: Array<URL>;
  historyUrls: Array<URL>;
  opened: number;
  active: number;
  currentSub: ThreadSubscriptionHandle | undefined;
  readonly namedSubs: Map<string, ThreadSubscriptionHandle>;
  currentHistoryLoad: PendingHistoryLoad | undefined;
  readonly namedHistoryLoads: Map<string, PendingHistoryLoad>;
  readonly gates: Map<string, NamedGate>;
  readonly savedProjections: Map<string, OrchestrationV2ThreadProjection>;
  readonly loadEarlierTasks: Map<
    string,
    Fiber.Fiber<ThreadHistoryController.ThreadHistoryLoadEarlierResult, never>
  >;
  readonly reconcileTasks: Map<string, Fiber.Fiber<void, never>>;
  warmAtoms: WarmAtomBinding | undefined;
  readonly liveThreads: Map<ThreadId, LiveThreadBinding>;
  clearStorageLoadGate: (() => void) | undefined;
}

interface ThreadHostCheckHelpers {
  readonly boundedUrls: ReadonlyArray<URL>;
  readonly historyUrls: ReadonlyArray<URL>;
  readonly boundedRequestCount: number;
  readonly subscribeInputs: ReadonlyArray<OrchestrationV2SubscribeThreadInput>;
  readonly getTurnItemCalls: ReadonlyArray<TurnItemId>;
  readonly counts: { readonly opened: number; readonly active: number };
  readonly storage: InMemoryStorage;
}

interface ThreadStateCheckHelpers extends ThreadHostCheckHelpers {
  readonly data: () => OrchestrationV2ThreadProjection;
  readonly remembered: (key: string) => OrchestrationV2ThreadProjection;
}

const storyThreadContexts = new WeakMap<ClientStoryState, Map<EnvironmentId, ThreadBoxContext>>();

const getBoxMap = (state: ClientStoryState): Map<EnvironmentId, ThreadBoxContext> => {
  let map = storyThreadContexts.get(state);
  if (map === undefined) {
    map = new Map();
    storyThreadContexts.set(state, map);
  }
  return map;
};

const getOrCreateBox = Effect.fn("ThreadStory.getOrCreateBox")(function* (
  state: ClientStoryState,
  box: HostRef,
) {
  const map = getBoxMap(state);
  let ctx = map.get(box.environmentId);
  if (ctx === undefined) {
    ctx = {
      subs: yield* Queue.unbounded<ThreadSubscriptionHandle>(),
      historyLoads: yield* Queue.unbounded<PendingHistoryLoad>(),
      subscribeInputs: [],
      getTurnItemCalls: [],
      boundedUrls: [],
      historyUrls: [],
      opened: 0,
      active: 0,
      currentSub: undefined,
      namedSubs: new Map(),
      currentHistoryLoad: undefined,
      namedHistoryLoads: new Map(),
      gates: new Map(),
      savedProjections: new Map(),
      loadEarlierTasks: new Map(),
      reconcileTasks: new Map(),
      warmAtoms: undefined,
      liveThreads: new Map(),
      clearStorageLoadGate: undefined,
    };
    map.set(box.environmentId, ctx);
  }
  return ctx;
});

const requireBox = (state: ClientStoryState, box: HostRef): ThreadBoxContext => {
  const ctx = getBoxMap(state).get(box.environmentId);
  if (ctx === undefined) {
    throw new Error(`Thread box '${box.environmentId}' has not been configured in this story yet`);
  }
  return ctx;
};

const getOrCreateGate = (ctx: ThreadBoxContext, name: string): NamedGate => {
  let gate = ctx.gates.get(name);
  if (gate === undefined) {
    gate = {
      started: Deferred.makeUnsafe<void>(),
      released: Deferred.makeUnsafe<void>(),
    };
    ctx.gates.set(name, gate);
  }
  return gate;
};

const requireSub = (
  state: ClientStoryState,
  box: HostRef,
  name?: string,
): ThreadSubscriptionHandle => {
  const ctx = requireBox(state, box);
  const sub = name === undefined ? ctx.currentSub : ctx.namedSubs.get(name);
  if (sub === undefined) {
    throw new Error(
      name === undefined
        ? `No active thread subscription for '${box.environmentId}'. Call Thread.acceptSub(box) first.`
        : `No named thread subscription '${name}' for '${box.environmentId}'.`,
    );
  }
  return sub;
};

const requireHistoryLoad = (
  state: ClientStoryState,
  box: HostRef,
  name?: string,
): PendingHistoryLoad => {
  const ctx = requireBox(state, box);
  const load = name === undefined ? ctx.currentHistoryLoad : ctx.namedHistoryLoads.get(name);
  if (load === undefined) {
    throw new Error(
      name === undefined
        ? `No active history load for '${box.environmentId}'. Call Thread.acceptHistoryLoad(box) first.`
        : `No named history load '${name}' for '${box.environmentId}'.`,
    );
  }
  return load;
};

const historyController = (state: ClientStoryState) =>
  Context.get(state.runtimeContext(), ThreadHistoryController.ThreadHistoryController);

const getOrInitWarmAtoms = Effect.fn("ThreadStory.getOrInitWarmAtoms")(function* (
  state: ClientStoryState,
  ctx: ThreadBoxContext,
) {
  if (ctx.warmAtoms !== undefined) return ctx.warmAtoms;
  const registry = yield* makeAtomRegistry({ defaultIdleTTL: 60_000, timeoutResolution: 1 });
  const raw = createEnvironmentThreadStateAtoms(Atom.runtime(state.runtimeLayer()));
  const details = createEnvironmentThreadDetailAtoms(raw.stateAtom);
  ctx.warmAtoms = { registry, details, mounted: new Map() };
  return ctx.warmAtoms;
});

const readThreadState = Effect.fn("ThreadStory.readThreadState")(function* (
  state: ClientStoryState,
  box: HostRef,
  threadId: ThreadId,
  awaitPredicate?: (value: EnvironmentThreadState) => boolean,
) {
  const ctx = requireBox(state, box);
  const live = ctx.liveThreads.get(threadId);
  if (live !== undefined) {
    return awaitPredicate === undefined
      ? yield* SubscriptionRef.get(live.ref)
      : yield* awaitRef(live.ref, awaitPredicate);
  }
  if (ctx.warmAtoms !== undefined) {
    const atom = ctx.warmAtoms.details.stateAtom({
      environmentId: box.environmentId,
      threadId,
    });
    return awaitPredicate === undefined
      ? ctx.warmAtoms.registry.get(atom)
      : yield* awaitAtom(ctx.warmAtoms.registry, atom, awaitPredicate);
  }
  throw new Error(
    `Thread '${threadId}' on '${box.environmentId}' is neither mounted nor opened live`,
  );
});

const makeHostCheckHelpers = (
  state: ClientStoryState,
  box: HostRef,
  ctx: ThreadBoxContext,
): ThreadHostCheckHelpers => {
  const host = state.host(box);
  return {
    boundedUrls: ctx.boundedUrls,
    historyUrls: ctx.historyUrls,
    boundedRequestCount: host.httpRequests.filter((request) =>
      request.pathname.endsWith("/bounded"),
    ).length,
    subscribeInputs: ctx.subscribeInputs,
    getTurnItemCalls: ctx.getTurnItemCalls,
    counts: { opened: ctx.opened, active: ctx.active },
    storage: state.storage,
  };
};

const assertLoadEarlierResult = (
  result: ThreadHistoryController.ThreadHistoryLoadEarlierResult,
  expected: ThreadHistoryController.ThreadHistoryLoadEarlierResult["_tag"],
) => {
  if (expected === "error") {
    expect(result._tag).toBe("error");
  } else {
    expect(result).toEqual({ _tag: expected });
  }
};

const applyGateOrSignal = Effect.fn("ThreadStory.applyGateOrSignal")(function* (
  ctx: ThreadBoxContext,
  spec: { readonly gate?: string; readonly signal?: string },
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
    return Host.define(id, {
      label: id,
      httpBaseUrl: `https://${id}.example.test`,
      ...extra,
    });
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
    readonly runs?: OrchestrationV2ThreadProjection["runs"];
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
      ...(options?.runs !== undefined ? { runs: options.runs } : {}),
      messages: [...(options?.messages ?? [])],
      turnItems,
      visibleTurnItems: projectRows(turnItems, threadId),
    };
  },

  activeRun(id: string, threadId: ThreadId): OrchestrationV2ThreadProjection["runs"] {
    return [
      {
        id: RunId.make(id),
        threadId,
        ordinal: 99,
        providerInstanceId: v2Projection.thread.providerInstanceId,
        modelSelection: v2Projection.thread.modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`user-${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: v2Now,
        startedAt: v2Now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    ];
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
    return {
      kind: "snapshot",
      snapshotSequence,
      projection,
      ...(options?.historyCursor !== undefined ? { historyCursor: options.historyCursor } : {}),
      ...(options?.hasMoreHistory !== undefined ? { hasMoreHistory: options.hasMoreHistory } : {}),
      ...(options?.latestLocalTurnOrdinal !== undefined
        ? { latestLocalTurnOrdinal: options.latestLocalTurnOrdinal }
        : {}),
    };
  },

  synced(): OrchestrationV2ThreadStreamItemType {
    return { kind: "synchronized" };
  },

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
    options?: {
      readonly historyCursor?: string | null;
      readonly hasMoreHistory?: boolean;
      readonly gate?: string;
      readonly signal?: string;
    },
  ): BoundedResponseSpec {
    return {
      kind: "snapshot",
      snapshotSequence,
      projection,
      latestLocalTurnOrdinal,
      ...options,
    };
  },

  historyPage(
    snapshotSequence: number,
    items: ReadonlyArray<OrchestrationV2TurnItem>,
    options?: {
      readonly threadId?: ThreadId;
      readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly deferredTurn?: true;
      readonly nextCursor?: string | null;
      readonly hasMoreHistory?: boolean;
      readonly gate?: string;
      readonly signal?: string;
    },
  ): HistoryResponseSpec {
    return {
      kind: "page",
      snapshotSequence,
      items,
      ...options,
    };
  },

  httpJson(
    status: number,
    body: unknown,
    options?: { readonly gate?: string; readonly signal?: string },
  ): Extract<BoundedResponseSpec, { readonly kind: "json" }> {
    return { kind: "json", status, body, ...options };
  },

  httpStatus(
    status: number,
    body = "",
    options?: { readonly gate?: string; readonly signal?: string },
  ): {
    readonly kind: "status";
    readonly status: number;
    readonly body: string;
    readonly gate?: string;
    readonly signal?: string;
  } {
    return { kind: "status", status, body, ...options };
  },

  configure(box: HostRef, options: ThreadHostOptions = {}): StoryStep {
    return doStep(`configure thread host ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const host = state.host(box);
        const ctx = yield* getOrCreateBox(state, box);

        ctx.subs = yield* Queue.unbounded<ThreadSubscriptionHandle>();
        ctx.historyLoads = yield* Queue.unbounded<PendingHistoryLoad>();
        ctx.subscribeInputs = [];
        ctx.getTurnItemCalls = [];
        ctx.boundedUrls = [];
        ctx.historyUrls = [];
        ctx.opened = 0;
        ctx.active = 0;
        ctx.currentSub = undefined;
        ctx.namedSubs.clear();
        ctx.currentHistoryLoad = undefined;
        ctx.namedHistoryLoads.clear();
        ctx.gates.clear();

        if (options.bounded !== undefined) {
          const handleBounded = options.bounded;
          host.setHttpPatternHandler(
            "bounded",
            (pathname) => pathname.endsWith("/bounded"),
            ({ url }) =>
              Effect.gen(function* () {
                ctx.boundedUrls.push(url);
                const spec = handleBounded(url);
                yield* applyGateOrSignal(ctx, spec);
                if (spec.kind === "json") {
                  return Response.json(spec.body, { status: spec.status });
                }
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
        } else {
          host.setHttpPatternHandler(
            "bounded",
            (pathname) => pathname.endsWith("/bounded"),
            undefined,
          );
        }

        if (options.history === "deferred") {
          const historyLoads = ctx.historyLoads;
          host.setHttpPatternHandler(
            "history",
            (pathname) => pathname.endsWith("/history"),
            ({ url }) =>
              Effect.gen(function* () {
                ctx.historyUrls.push(url);
                const response = yield* Deferred.make<OrchestrationV2ThreadHistoryPage>();
                const closed = yield* Deferred.make<void>();
                const requestIndex = host.httpRequests.length - 1;
                yield* Effect.addFinalizer(() => Deferred.succeed(closed, undefined));
                yield* Queue.offer(historyLoads, {
                  cursor: url.searchParams.get("cursor"),
                  requestIndex,
                  response,
                  closed,
                });
                return Response.json(encodeHistoryPage(yield* Deferred.await(response)));
              }).pipe(Effect.scoped),
          );
        } else if (options.history !== undefined) {
          const handleHistory = options.history;
          host.setHttpPatternHandler(
            "history",
            (pathname) => pathname.endsWith("/history"),
            ({ url }) =>
              Effect.gen(function* () {
                ctx.historyUrls.push(url);
                const spec = handleHistory(url);
                yield* applyGateOrSignal(ctx, spec);
                if (spec.kind === "status") {
                  return new Response(spec.body ?? "", { status: spec.status });
                }
                return Response.json(
                  encodeHistoryPage({
                    snapshotSequence: spec.snapshotSequence,
                    items: projectRows(spec.items, spec.threadId ?? THREAD_ID),
                    ...(spec.messages !== undefined ? { messages: spec.messages } : {}),
                    ...(spec.deferredTurn !== undefined ? { deferredTurn: spec.deferredTurn } : {}),
                    nextCursor: spec.nextCursor ?? null,
                    hasMoreHistory: spec.hasMoreHistory ?? false,
                  }),
                );
              }),
          );
        } else {
          host.setHttpPatternHandler(
            "history",
            (pathname) => pathname.endsWith("/history"),
            undefined,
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
        } else {
          host.setRpcHandler(ORCHESTRATION_V2_WS_METHODS.getTurnItem, undefined);
        }

        const subs = ctx.subs;
        host.setRpcHandler(
          ORCHESTRATION_V2_WS_METHODS.subscribeThread,
          ({ socket, request, interrupted }) =>
            Effect.gen(function* () {
              const input = decodeSubscribeThreadInput(request.payload);
              const events =
                yield* Queue.unbounded<ReadonlyArray<OrchestrationV2ThreadStreamItemType>>();
              const closed = yield* Deferred.make<void>();
              ctx.subscribeInputs.push(input);
              ctx.opened += 1;
              const attemptNumber = ctx.opened;
              ctx.active += 1;

              yield* Effect.ensuring(
                Effect.gen(function* () {
                  const initial = options.initialItems?.(input, attemptNumber) ?? [];
                  if (initial.length > 0 && socket.readyState === FakeWebSocket.OPEN) {
                    socket.sendChunk(request.id, encodeStreamItems(initial));
                  }
                  yield* Queue.offer(subs, { input, events, interrupted, closed });
                  for (;;) {
                    const batch = yield* Queue.take(events);
                    if (socket.readyState !== FakeWebSocket.OPEN) return;
                    if (batch.length > 0) {
                      socket.sendChunk(request.id, encodeStreamItems(batch));
                      if (
                        options.signalOnBatch !== undefined &&
                        options.signalOnBatch.when(batch, attemptNumber)
                      ) {
                        yield* Deferred.succeed(
                          getOrCreateGate(ctx, options.signalOnBatch.name).started,
                          undefined,
                        );
                      }
                    }
                  }
                }),
                Effect.sync(() => {
                  ctx.active -= 1;
                }).pipe(Effect.andThen(Deferred.succeed(closed, undefined))),
              );
            }),
        );
      }),
    );
  },

  gateStorageLoad(
    box: HostRef,
    threadId: ThreadId,
    options: { readonly gate: string; readonly skipFirst?: number },
  ): StoryStep {
    return doStep(`gate storage thread load on ${threadId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const skipFirst = options.skipFirst ?? 0;
        let loadCalls = 0;

        const clear = () => {
          state.storage.beforeLoadThread = undefined;
        };
        ctx.clearStorageLoadGate = clear;
        state.storage.beforeLoadThread = (_envId, loadedThreadId) => {
          if (loadedThreadId !== threadId) return Effect.void;
          loadCalls += 1;
          if (loadCalls <= skipFirst) return Effect.void;
          const gate = getOrCreateGate(ctx, options.gate);
          return Deferred.succeed(gate.started, undefined).pipe(
            Effect.andThen(Deferred.await(gate.released)),
          );
        };
        yield* Effect.addFinalizer(() => Effect.sync(clear));
      }),
    );
  },

  awaitGate(box: HostRef, name: string): StoryStep {
    return doStep(`await gate '${name}' on ${box.environmentId}`, (state) =>
      Deferred.await(getOrCreateGate(requireBox(state, box), name).started),
    );
  },

  releaseGate(box: HostRef, name: string): StoryStep {
    return doStep(`release gate '${name}' on ${box.environmentId}`, (state) =>
      Deferred.succeed(getOrCreateGate(requireBox(state, box), name).released, undefined).pipe(
        Effect.asVoid,
      ),
    );
  },

  flushMicrotasks(): StoryStep {
    return doStep("flush microtasks", () =>
      Effect.gen(function* () {
        for (let count = 0; count < 6; count += 1) {
          yield* Effect.promise(() => Promise.resolve());
          yield* Effect.yieldNow;
        }
      }),
    );
  },

  mount(box: HostRef, threadId: ThreadId = THREAD_ID): StoryStep {
    return doStep(`mount thread ${threadId} on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateBox(state, box);
        const warm = yield* getOrInitWarmAtoms(state, ctx);
        const atom = warm.details.stateAtom({
          environmentId: box.environmentId,
          threadId,
        });
        const unmount = warm.registry.mount(atom);
        warm.mounted.set(threadId, unmount);
      }),
    );
  },

  unmount(box: HostRef, threadId: ThreadId = THREAD_ID): StoryStep {
    return doStep(`unmount thread ${threadId} on ${box.environmentId}`, (state) => {
      const ctx = requireBox(state, box);
      const unmount = ctx.warmAtoms?.mounted.get(threadId);
      if (unmount === undefined) {
        throw new Error(`Thread '${threadId}' on '${box.environmentId}' is not mounted`);
      }
      ctx.warmAtoms?.mounted.delete(threadId);
      unmount();
    });
  },

  openLive(box: HostRef, threadId: ThreadId = THREAD_ID): StoryStep {
    return doStep(`open live thread ${threadId} on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = yield* getOrCreateBox(state, box);
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() =>
          Effect.suspend(() =>
            ctx.liveThreads.get(threadId)?.scope === scope
              ? Scope.close(scope, Exit.void).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      ctx.liveThreads.delete(threadId);
                    }),
                  ),
                )
              : Effect.void,
          ),
        );
        const ref = yield* state
          .registry()
          .run(box.environmentId, makeEnvironmentThreadState(threadId))
          .pipe(Effect.provide(state.runtimeContext()), Scope.provide(scope));
        ctx.liveThreads.set(threadId, { scope, ref });
        yield* awaitRef(ref, (next) => next.status === "live" && Option.isSome(next.data));
      }),
    );
  },

  closeLive(box: HostRef, threadId: ThreadId = THREAD_ID): StoryStep {
    return doStep(`close live thread ${threadId} on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const binding = ctx.liveThreads.get(threadId);
        if (binding !== undefined) {
          ctx.liveThreads.delete(threadId);
          yield* Scope.close(binding.scope, Exit.void);
        }
        if (ctx.clearStorageLoadGate !== undefined) {
          const clear = ctx.clearStorageLoadGate;
          ctx.clearStorageLoadGate = undefined;
          clear();
        }
      }),
    );
  },

  acceptSub(
    box: HostRef,
    options?: {
      readonly as?: string;
      readonly match?: Partial<OrchestrationV2SubscribeThreadInput>;
      readonly without?: ReadonlyArray<keyof OrchestrationV2SubscribeThreadInput>;
    },
  ): StoryStep {
    return doStep(
      `host ${box.environmentId} receives subscribeThread${options?.as ? ` (${options.as})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = requireBox(state, box);
          const sub = yield* Queue.take(ctx.subs);
          ctx.currentSub = sub;
          if (options?.as !== undefined) {
            ctx.namedSubs.set(options.as, sub);
          }
          if (options?.match !== undefined) {
            expect(sub.input).toMatchObject(options.match);
          }
          for (const forbidden of options?.without ?? []) {
            expect(sub.input[forbidden]).toBeUndefined();
          }
        }),
    );
  },

  push(box: HostRef, ...items: ReadonlyArray<OrchestrationV2ThreadStreamItemType>): StoryStep {
    return doStep(`host ${box.environmentId} pushes ${items.length} thread item(s)`, (state) =>
      Queue.offer(requireSub(state, box).events, items).pipe(Effect.asVoid),
    );
  },

  pushOn(
    box: HostRef,
    subName: string,
    ...items: ReadonlyArray<OrchestrationV2ThreadStreamItemType>
  ): StoryStep {
    return doStep(
      `host ${box.environmentId} pushes ${items.length} item(s) on '${subName}'`,
      (state) => Queue.offer(requireSub(state, box, subName).events, items).pipe(Effect.asVoid),
    );
  },

  awaitSubClosed(box: HostRef, subName?: string): StoryStep {
    return doStep(
      `await thread subscription closed on ${box.environmentId}${subName ? ` (${subName})` : ""}`,
      (state) => {
        const sub = requireSub(state, box, subName);
        return Deferred.await(sub.interrupted).pipe(Effect.andThen(Deferred.await(sub.closed)));
      },
    );
  },

  acceptHistoryLoad(
    box: HostRef,
    options?: { readonly as?: string; readonly cursor?: string | null },
  ): StoryStep {
    return doStep(
      `host ${box.environmentId} receives history load${options?.as ? ` (${options.as})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const ctx = requireBox(state, box);
          const load = yield* Queue.take(ctx.historyLoads);
          ctx.currentHistoryLoad = load;
          if (options?.as !== undefined) {
            ctx.namedHistoryLoads.set(options.as, load);
          }
          if (options?.cursor !== undefined) {
            expect(load.cursor).toBe(options.cursor);
          }
        }),
    );
  },

  resolveHistoryLoad(
    box: HostRef,
    page: {
      readonly snapshotSequence: number;
      readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
      readonly threadId?: ThreadId;
      readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
      readonly deferredTurn?: true;
      readonly nextCursor?: string | null;
      readonly hasMoreHistory?: boolean;
    },
    loadName?: string,
  ): StoryStep {
    return doStep(
      `resolve history load on ${box.environmentId}${loadName ? ` (${loadName})` : ""}`,
      (state) => {
        const load = requireHistoryLoad(state, box, loadName);
        return Deferred.succeed(load.response, {
          snapshotSequence: page.snapshotSequence,
          items: projectRows(page.items, page.threadId ?? THREAD_ID),
          ...(page.messages !== undefined ? { messages: page.messages } : {}),
          ...(page.deferredTurn !== undefined ? { deferredTurn: page.deferredTurn } : {}),
          nextCursor: page.nextCursor ?? null,
          hasMoreHistory: page.hasMoreHistory ?? false,
        }).pipe(Effect.asVoid);
      },
    );
  },

  awaitHistoryAborted(box: HostRef, loadName?: string): StoryStep {
    return expectStep(
      `history load aborted on ${box.environmentId}${loadName ? ` (${loadName})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const load = requireHistoryLoad(state, box, loadName);
          yield* Deferred.await(load.closed);
          expect(state.host(box).httpRequests[load.requestIndex]?.aborted).toBe(true);
        }),
    );
  },

  loadEarlier(
    box: HostRef,
    threadId: ThreadId,
    options?: {
      readonly throughEntryId?: string;
      readonly workAnchorId?: string;
      readonly range?: ThreadHistoryController.ThreadHistoryRangeRequest;
      readonly expect?: ThreadHistoryController.ThreadHistoryLoadEarlierResult["_tag"];
    },
  ): StoryStep {
    return doStep(`loadEarlier on ${threadId}`, (state) =>
      Effect.gen(function* () {
        const result = yield* historyController(state).loadEarlier(
          box.environmentId,
          threadId,
          options?.throughEntryId,
          options?.workAnchorId,
          options?.range,
        );
        if (options?.expect !== undefined) {
          assertLoadEarlierResult(result, options.expect);
        }
      }),
    );
  },

  startLoadEarlier(
    box: HostRef,
    threadId: ThreadId,
    options: {
      readonly as: string;
      readonly throughEntryId?: string;
      readonly workAnchorId?: string;
      readonly range?: ThreadHistoryController.ThreadHistoryRangeRequest;
    },
  ): StoryStep {
    return doStep(`start loadEarlier '${options.as}' on ${threadId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const fiber = yield* historyController(state)
          .loadEarlier(
            box.environmentId,
            threadId,
            options.throughEntryId,
            options.workAnchorId,
            options.range,
          )
          .pipe(Effect.forkScoped);
        ctx.loadEarlierTasks.set(options.as, fiber);
      }),
    );
  },

  awaitLoadEarlier(
    box: HostRef,
    name: string,
    options?: { readonly expect?: ThreadHistoryController.ThreadHistoryLoadEarlierResult["_tag"] },
  ): StoryStep {
    return doStep(`await loadEarlier '${name}' on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const fiber = ctx.loadEarlierTasks.get(name);
        if (fiber === undefined) {
          throw new Error(`No loadEarlier task '${name}' for '${box.environmentId}'`);
        }
        ctx.loadEarlierTasks.delete(name);
        if (options?.expect === undefined) {
          yield* Fiber.await(fiber);
          return;
        }
        const result = yield* Fiber.join(fiber);
        assertLoadEarlierResult(result, options.expect);
      }),
    );
  },

  reconcilePendingWork(box: HostRef, threadId: ThreadId): StoryStep {
    return doStep(`reconcilePendingWork on ${threadId}`, (state) =>
      historyController(state).reconcilePendingWork(box.environmentId, threadId),
    );
  },

  startReconcilePendingWork(
    box: HostRef,
    threadId: ThreadId,
    options: { readonly as: string },
  ): StoryStep {
    return doStep(`start reconcilePendingWork '${options.as}' on ${threadId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const fiber = yield* historyController(state)
          .reconcilePendingWork(box.environmentId, threadId)
          .pipe(Effect.forkScoped);
        ctx.reconcileTasks.set(options.as, fiber);
      }),
    );
  },

  awaitReconcilePendingWork(box: HostRef, name: string): StoryStep {
    return doStep(`await reconcilePendingWork '${name}' on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const fiber = ctx.reconcileTasks.get(name);
        if (fiber === undefined) {
          throw new Error(`No reconcilePendingWork task '${name}' for '${box.environmentId}'`);
        }
        ctx.reconcileTasks.delete(name);
        yield* Fiber.join(fiber);
      }),
    );
  },

  remember(box: HostRef, threadId: ThreadId, key: string): StoryStep {
    return doStep(`remember thread projection '${key}' on ${threadId}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const current = yield* readThreadState(state, box, threadId);
        ctx.savedProjections.set(key, Option.getOrThrow(current.data));
      }),
    );
  },

  expectLive(
    box: HostRef,
    threadId: ThreadId,
    options?: {
      readonly title?: string;
      readonly sequence?: number;
      readonly minSequence?: number;
      readonly historyCursor?: string | null;
      readonly latestLocalTurnOrdinal?: number;
    },
  ): StoryStep {
    return expectStep(`${threadId} is live on ${box.environmentId}`, (state) =>
      Effect.gen(function* () {
        const live = yield* readThreadState(
          state,
          box,
          threadId,
          (next) =>
            next.status === "live" &&
            (options?.sequence === undefined || next.sequence === options.sequence) &&
            (options?.minSequence === undefined || next.sequence >= options.minSequence) &&
            (options?.historyCursor === undefined ||
              next.history.historyCursor === options.historyCursor),
        );
        if (options?.title !== undefined) {
          expect(Option.getOrThrow(live.data).thread.title).toBe(options.title);
        }
        if (options?.historyCursor !== undefined) {
          expect(live.history.historyCursor).toBe(options.historyCursor);
        }
        if (options?.latestLocalTurnOrdinal !== undefined) {
          expect(live.history.latestLocalTurnOrdinal).toBe(options.latestLocalTurnOrdinal);
        }
      }),
    );
  },

  expectState(
    box: HostRef,
    threadId: ThreadId,
    label: string,
    check: (current: EnvironmentThreadState, helpers: ThreadStateCheckHelpers) => void,
    options?: { readonly awaitPredicate?: (s: EnvironmentThreadState) => boolean },
  ): StoryStep {
    return expectStep(`${box.environmentId}/${threadId}: ${label}`, (state) =>
      Effect.gen(function* () {
        const ctx = requireBox(state, box);
        const current = yield* readThreadState(state, box, threadId, options?.awaitPredicate);
        check(current, {
          ...makeHostCheckHelpers(state, box, ctx),
          data: () => Option.getOrThrow(current.data),
          remembered: (key) => {
            const found = ctx.savedProjections.get(key);
            if (found === undefined) throw new Error(`No remembered projection '${key}'`);
            return found;
          },
        });
      }),
    );
  },

  expectHost(
    box: HostRef,
    label: string,
    check: (helpers: ThreadHostCheckHelpers) => void,
  ): StoryStep {
    return expectStep(`${box.environmentId}: ${label}`, (state) => {
      const ctx = requireBox(state, box);
      check(makeHostCheckHelpers(state, box, ctx));
    });
  },
};
