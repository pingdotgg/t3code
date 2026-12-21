import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ConversationMessage,
  OrchestrationV2GetThreadProjectionError,
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadBoundedSnapshot,
  OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  RunId,
} from "@t3tools/contracts";
import { threadProjection } from "@t3tools/client-runtime/testkit/Orchestration";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { ServerContext } from "./Context.ts";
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
  /** Older history the page loads on request, newest page first; none unless set. */
  readonly earlier?: ReadonlyArray<FakeHistoryPage>;
}

/** Thread detail: each thread's timeline, and the prompt the server suggests next. */
export interface ThreadsOptions {
  /** Timelines by thread id; a thread without one has an empty timeline. */
  readonly timelines?: Readonly<Record<string, FakeTimeline>>;
  /** The prompt the server offers next on every thread; none unless set. */
  readonly suggestion?: string;
}

const encodeBoundedSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const encodeHistoryPage = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage));
const FIRST_SEQUENCE = 1;
const pageCursor = (index: number) => `page-${index}`;

/**
 * Each thread's projection as the server holds it. A thread loads its bounded snapshot over HTTP,
 * then resumes its stream from that sequence; older history comes a page at a time.
 */
export const install = (ctx: ServerContext, shell: FakeShell, options: ThreadsOptions = {}) => {
  const timelines = options.timelines ?? {};
  const held = new Map<string, OrchestrationV2ThreadProjection>();
  const sequences = new Map<string, number>();
  const sequenceOf = (threadId: string) => sequences.get(threadId) ?? FIRST_SEQUENCE;
  const projectionOf = (threadId: string): OrchestrationV2ThreadProjection | undefined => {
    const current = held.get(threadId);
    const shellThread = shell.thread(threadId);
    if (shellThread === undefined) return undefined;
    const base = current ?? {
      ...threadProjection(shellThread),
      ...timelines[threadId]?.projection,
    };
    // The shell owns the thread's own fields, as a server projects both from the same events.
    return { ...base, thread: threadProjection(shellThread).thread };
  };

  const loads: Array<string> = [];
  ctx.host.setHttpPatternHandler(
    "thread-snapshots",
    (pathname) => /^\/api\/orchestration\/threads\/[^/]+\/bounded$/.test(pathname),
    ({ url }) =>
      Effect.sync(() => {
        const threadId = decodeURIComponent(url.pathname.split("/")[4] ?? "");
        loads.push(threadId);
        const projection = projectionOf(threadId);
        if (projection === undefined) {
          ctx.miss(`thread snapshot of unknown thread ${threadId}`);
          return new Response("not found", { status: 404 });
        }
        const earlier = timelines[threadId]?.earlier ?? [];
        return Response.json(
          encodeBoundedSnapshot({
            snapshotSequence: sequenceOf(threadId),
            projection,
            historyCursor: earlier.length > 0 ? pageCursor(0) : null,
            hasMoreHistory: earlier.length > 0,
            latestLocalTurnOrdinal: null,
          }),
        );
      }),
  );
  const historyReads: Array<{ readonly threadId: string; readonly cursor: string }> = [];
  ctx.host.setHttpPatternHandler(
    "thread-history",
    (pathname) => /^\/api\/orchestration\/threads\/[^/]+\/history$/.test(pathname),
    ({ url }) =>
      Effect.sync(() => {
        const threadId = decodeURIComponent(url.pathname.split("/")[4] ?? "");
        const cursor = url.searchParams.get("cursor") ?? "";
        historyReads.push({ threadId, cursor });
        const earlier = timelines[threadId]?.earlier ?? [];
        const index = earlier.findIndex((_, candidate) => pageCursor(candidate) === cursor);
        const page = earlier[index];
        if (page === undefined) {
          ctx.miss(`history page ${cursor} of ${threadId}`);
          return new Response("not found", { status: 404 });
        }
        const more = index + 1 < earlier.length;
        return Response.json(
          encodeHistoryPage({
            snapshotSequence: sequenceOf(threadId),
            items: page.items,
            nextCursor: more ? pageCursor(index + 1) : null,
            hasMoreHistory: more,
            ...(page.messages === undefined ? {} : { messages: page.messages }),
          }),
        );
      }),
  );
  const streams = subscription(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.subscribeThread,
    ({ threadId, afterSequence }): ReadonlyArray<OrchestrationV2ThreadStreamItem> => {
      const projection = projectionOf(threadId);
      if (projection === undefined || afterSequence === sequenceOf(threadId)) {
        return [{ kind: "synchronized" }];
      }
      return [
        { kind: "snapshot", snapshotSequence: sequenceOf(threadId), projection },
        { kind: "synchronized" },
      ];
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
  const suggestions = subscription(
    ctx.host,
    ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
    () =>
      options.suggestion === undefined
        ? []
        : [{ runId: RunId.make("run-1"), text: options.suggestion }],
  );

  return {
    loads,
    historyReads,
    streams,
    projectionReads,
    suggestions,
    /** A thread's projection as the server holds it now. */
    projection: projectionOf,
    /** Changes a thread's projection and streams it to the thread's open subscriptions. */
    updateProjection: (
      threadId: string,
      update: (projection: OrchestrationV2ThreadProjection) => OrchestrationV2ThreadProjection,
    ) => {
      const current = projectionOf(threadId);
      if (current === undefined) return;
      const next = update(current);
      const sequence = sequenceOf(threadId) + 1;
      held.set(threadId, next);
      sequences.set(threadId, sequence);
      streams.push({ kind: "snapshot", snapshotSequence: sequence, projection: next });
    },
  };
};

export type FakeThreads = ReturnType<typeof install>;
