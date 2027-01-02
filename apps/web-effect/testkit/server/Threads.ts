import {
  type OrchestrationV2CommandOutputFrame,
  type OrchestrationV2DomainEvent,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2GetThreadProjectionError,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
} from "@t3tools/contracts/orchestrationV2";
import { EventId, RunId } from "@t3tools/contracts/baseSchemas";
import { applyOrchestrationV2ProjectionEvent } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { threadProjection } from "@t3tools/client-runtime/testkit/Orchestration";
import { threadPullRequestsOf } from "@t3tools/client-runtime/thread-pull-requests";
import { threadShellFromProjection } from "@t3tools/shared/orchestrationV2ThreadShell";
import { messageMatcher } from "@t3tools/shared/paletteSearch";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";

import { type ServerContext, endpoints, raw, serve } from "./Context.ts";

import { thread } from "../fixtures/ServerData.ts";
import type { FakeShell } from "./Shell.ts";

/** One page of older history, as the server returns it. */
export interface FakeHistoryPage {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  /** The records of the page's message items. */
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
}

/** A thread's detail beyond its shell. */
export interface FakeTimeline {
  /**
   * Its runs, messages and turn items (see `fixtures/Timeline.ts`); empty unless set. The
   * projection's `thread` is the shell's.
   */
  readonly projection?: Partial<Omit<OrchestrationV2ThreadProjection, "thread">>;
  /** Fields of the thread's record the shell row doesn't carry, such as its guest share. */
  readonly record?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  /** Older history the page loads on request, newest page first; none unless set. */
  readonly earlier?: ReadonlyArray<FakeHistoryPage>;
  /** Work the server deferred behind an item, by the item's `deferredWork.cursor`. */
  readonly work?: Readonly<Record<string, FakeHistoryPage>>;
  /**
   * The newest turn's rows between its prompt and the visible ones, which a page that accepts
   * history gaps loads on request; none unless set.
   */
  readonly gap?: FakeHistoryPage;
  /** What a command's output stream sends first, by the command's item id. */
  readonly commandOutput?: Readonly<
    Record<string, ReadonlyArray<OrchestrationV2CommandOutputFrame>>
  >;
}

/** Thread detail: each thread's timeline, and the prompt the server suggests next. */
export interface ThreadsOptions {
  /** Timelines by thread id; a thread without one has an empty timeline. */
  readonly timelines?: Readonly<Record<string, FakeTimeline>>;
  /** The prompt the server offers next on every thread; none unless set. */
  readonly suggestion?: string;
  /** Threads the server fails to read, such as a migrated one it cannot hydrate. */
  readonly unreadable?: ReadonlyArray<string>;
}

const FIRST_SEQUENCE = 1;
const pageCursor = (index: number) => `page-${index}`;
const GAP_CURSOR = "gap";

/**
 * Each thread's projection as the server holds it. A thread loads its bounded snapshot over HTTP,
 * then resumes its stream from that sequence; older history comes a page at a time.
 */
export const install = (ctx: ServerContext, shell: FakeShell, options: ThreadsOptions = {}) => {
  const timelines = options.timelines ?? {};
  const unreadable = new Set(options.unreadable ?? []);
  const held = new Map<string, OrchestrationV2ThreadProjection>();
  const sequences = new Map<string, number>();
  const sequenceOf = (threadId: string) => sequences.get(threadId) ?? FIRST_SEQUENCE;
  // A thread's projection starts from its row and timeline; the server's events fold into it with
  // the client's own reducer, and its row follows, derived as ProjectionStore derives it.
  const projectionOf = (threadId: string): OrchestrationV2ThreadProjection | undefined => {
    const current = held.get(threadId);
    if (current !== undefined) return current;
    const row = shell.thread(threadId);
    if (row === undefined) return undefined;
    const timeline = timelines[threadId]?.projection;
    const base = threadProjection(row);
    const projection = {
      ...base,
      ...timeline,
      thread: { ...base.thread, ...timelines[threadId]?.record },
    };
    // A timeline written as its visible rows holds those items, so later events land on them.
    return timeline?.turnItems === undefined
      ? { ...projection, turnItems: projection.visibleTurnItems.map((row) => row.item) }
      : projection;
  };
  let eventCount = 0;

  // Where the thread's older history starts, as every snapshot of it tells the page.
  const historyOf = (threadId: string, acceptsGap: boolean) => {
    const earlier = timelines[threadId]?.earlier ?? [];
    return {
      historyCursor: earlier.length > 0 ? pageCursor(0) : null,
      hasMoreHistory: earlier.length > 0,
      ...(acceptsGap && timelines[threadId]?.gap !== undefined
        ? { historyGapCursor: GAP_CURSOR }
        : {}),
    };
  };

  /** The thread's opening snapshot on a stream, as the server sends it. */
  const snapshotOf = (
    threadId: string,
    acceptsGap: boolean,
  ): Extract<OrchestrationV2ThreadStreamItem, { kind: "snapshot" }> | undefined => {
    const projection = projectionOf(threadId);
    return projection === undefined
      ? undefined
      : {
          kind: "snapshot",
          snapshotSequence: sequenceOf(threadId),
          projection,
          ...historyOf(threadId, acceptsGap),
        };
  };

  const loads = serve(
    ctx,
    endpoints.orchestration.endpoints.threadBoundedSnapshot,
    ({ url, params: { threadId = "" } }) =>
      Effect.sync(() => {
        if (unreadable.has(threadId)) return raw("unavailable", { status: 500 });
        const projection = projectionOf(threadId);
        if (projection === undefined) {
          ctx.miss(`thread snapshot of unknown thread ${threadId}`);
          return raw("not found", { status: 404 });
        }
        return {
          snapshotSequence: sequenceOf(threadId),
          projection,
          ...historyOf(threadId, url.searchParams.get("historyGap") === "1"),
          latestLocalTurnOrdinal: null,
        };
      }),
  );
  /** The page of a thread's history `cursor` names, as the server answers it. */
  const historyPage = (threadId: string, cursor: string) =>
    Effect.sync(() => {
      const earlier = timelines[threadId]?.earlier ?? [];
      const gap = cursor === GAP_CURSOR ? timelines[threadId]?.gap : undefined;
      const work = gap ?? timelines[threadId]?.work?.[cursor];
      if (work !== undefined) {
        // A gap's cursor pages back like any other, so the older history follows it.
        const next = gap !== undefined && earlier.length > 0 ? pageCursor(0) : null;
        return {
          snapshotSequence: sequenceOf(threadId),
          items: work.items,
          nextCursor: next,
          hasMoreHistory: next !== null,
          ...(work.messages === undefined ? {} : { messages: work.messages }),
        };
      }
      const index = earlier.findIndex((_, candidate) => pageCursor(candidate) === cursor);
      const page = earlier[index];
      if (page === undefined) {
        ctx.miss(`history page ${cursor} of ${threadId}`);
        return raw("not found", { status: 404 });
      }
      const more = index + 1 < earlier.length;
      return {
        snapshotSequence: sequenceOf(threadId),
        items: page.items,
        nextCursor: more ? pageCursor(index + 1) : null,
        hasMoreHistory: more,
        ...(page.messages === undefined ? {} : { messages: page.messages }),
      };
    });
  const historyReads = serve(
    ctx,
    endpoints.orchestration.endpoints.threadHistoryPage,
    ({ url, params: { threadId = "" } }) =>
      historyPage(threadId, url.searchParams.get("cursor") ?? ""),
  );
  const streams = subscription(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.subscribeThread,
    ({
      threadId,
      afterSequence,
      acceptHistoryGap,
    }): ReadonlyArray<OrchestrationV2ThreadStreamItem> => {
      const snapshot = snapshotOf(threadId, acceptHistoryGap === true);
      if (snapshot === undefined || afterSequence === sequenceOf(threadId)) {
        return [{ kind: "synchronized" }];
      }
      return [snapshot, { kind: "synchronized" }];
    },
    ({ threadId }) =>
      unreadable.has(threadId)
        ? new OrchestrationV2GetThreadProjectionError({
            threadId,
            message: `Failed to read thread ${threadId}`,
          })
        : undefined,
  );
  const commandOutputs = subscription(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.subscribeCommandOutput,
    ({ threadId, itemId }) => {
      const frames = timelines[threadId]?.commandOutput?.[itemId];
      if (frames === undefined) ctx.miss(`output of command ${itemId} on ${threadId}`);
      return frames ?? [];
    },
  );
  const projectionReads = answer(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
    ({ threadId }) => {
      const projection = projectionOf(threadId);
      if (projection !== undefined) return projection;
      ctx.miss(`projection of unknown thread ${threadId}`);
      return Effect.fail(
        new OrchestrationV2GetThreadProjectionError({ threadId, message: "Thread not found" }),
      );
    },
  );
  // Titles of threads the live shell no longer lists, such as an archived parent's.
  answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.getThreadTitles, ({ threadIds }) =>
    Object.fromEntries(
      threadIds.flatMap((threadId) => {
        const title = shell.thread(threadId)?.title;
        return title === undefined ? [] : [[threadId, title]];
      }),
    ),
  );
  // One record, read whole, as a clipped or withheld item asks for it; null where the thread has none.
  answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.getTurnItem, ({ threadId, itemId }) => ({
    item: projectionOf(threadId)?.turnItems.find((item) => item.id === itemId) ?? null,
  }));
  const suggestions = subscription(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
    () =>
      options.suggestion === undefined
        ? []
        : [{ runId: RunId.make("run-1"), text: options.suggestion }],
  );

  // Message search, graded by the server's matcher. No story searches a message's words yet, so
  // a hit is a miss until one needs its snippet.
  const searches = answer(ctx.host, ORCHESTRATION_V2_WS_METHODS.searchThreads, ({ query }) => {
    const matches = messageMatcher(query);
    for (const row of shell.current().threads) {
      const hit = projectionOf(row.id)?.messages.find((message) => matches(message.text) !== null);
      if (hit !== undefined) ctx.miss(`message search for "${query}" matching ${row.id}`);
    }
    return { matches: [] };
  });

  // A timeline's row starts as the server derives it, so its goal, work and run agree.
  for (const threadId of Object.keys(timelines)) {
    const projection = projectionOf(threadId);
    if (projection !== undefined) {
      shell.setRow(threadShellFromProjection(projection, threadPullRequestsOf));
    }
  }

  return {
    loads,
    historyReads,
    commandOutputs,
    historyPage,
    snapshotOf,
    streams,
    projectionReads,
    suggestions,
    searches,
    /** A thread's projection as the server holds it now. */
    projection: projectionOf,
    /**
     * The server's events for a thread, as its decider emits them: each folds into the thread's
     * projection, streams to the thread's open subscriptions, and its row follows.
     */
    emit: (threadId: string, events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>) => {
      let projection = projectionOf(threadId);
      if (projection === undefined) {
        ctx.miss(`events for unknown thread ${threadId}`);
        return;
      }
      for (const pending of events) {
        eventCount += 1;
        const event = {
          ...pending,
          id: EventId.make(`event-${ctx.idPrefix}-${eventCount}`),
        } as OrchestrationV2DomainEvent;
        projection = applyOrchestrationV2ProjectionEvent(projection, event) ?? projection;
        const sequence = sequenceOf(threadId) + 1;
        sequences.set(threadId, sequence);
        streams.push(
          [{ kind: "event", sequence, event }],
          (opened) => opened.threadId === threadId,
        );
      }
      held.set(threadId, projection);
      shell.setRow(threadShellFromProjection(projection, threadPullRequestsOf));
    },
    /** A thread the server created, such as a fork: its record, and the row derived from it. */
    createThread: (record: OrchestrationV2ThreadProjection["thread"]) => {
      const projection = {
        ...threadProjection(thread({ id: record.id, projectId: record.projectId })),
        thread: record,
      };
      held.set(record.id, projection);
      shell.setRow(threadShellFromProjection(projection, threadPullRequestsOf));
    },
    /** Deletes a thread: its projection and its row. */
    removeThread: (threadId: string) => {
      held.delete(threadId);
      shell.removeRow(threadId);
    },
  };
};

export type FakeThreads = ReturnType<typeof install>;
