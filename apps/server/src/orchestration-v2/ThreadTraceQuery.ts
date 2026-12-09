import {
  OrchestrationV2GetThreadTraceError,
  type NodeId,
  type OrchestrationV2GetThreadTraceInput,
  type OrchestrationV2ThreadTrace,
  type OrchestrationV2TraceThread,
  type ThreadId,
} from "@t3tools/contracts";
import {
  TRACE_DEFAULT_MAX_DEPTH,
  TRACE_MAX_DEPTH,
  TRACE_MAX_THREADS,
  TRACE_MAX_TOTAL_ITEMS,
  projectThreadRecordsToTraceThread,
} from "@t3tools/shared/threadTraceProjection";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ThreadManagement from "./ThreadManagementService.ts";

/** Reads a bounded, metadata-only execution trace for a thread and its subagent tree on demand. */
export class ThreadTraceQuery extends Context.Service<
  ThreadTraceQuery,
  {
    readonly getThreadTrace: (
      input: OrchestrationV2GetThreadTraceInput,
    ) => Effect.Effect<OrchestrationV2ThreadTrace, OrchestrationV2GetThreadTraceError>;
  }
>()("t3/orchestration-v2/ThreadTraceQuery") {}

interface TraceQueueEntry {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly parentSubagentId: NodeId | null;
  readonly depth: number;
}

const TRACE_RECORD_FIELDS = [
  "runs",
  "nodes",
  "subagents",
  "providerThreads",
  "providerTurns",
  "runtimeRequests",
  "turnItems",
] as const;

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;

  const getThreadTrace = Effect.fn("ThreadTraceQuery.getThreadTrace")(
    function* (input: OrchestrationV2GetThreadTraceInput) {
      yield* Effect.annotateCurrentSpan("threadId", input.threadId);
      const maxDepth = Math.min(
        TRACE_MAX_DEPTH,
        Math.max(0, input.maxDepth ?? TRACE_DEFAULT_MAX_DEPTH),
      );
      const generatedAt = yield* DateTime.now;

      const visited = new Set<ThreadId>([input.threadId]);
      const queue: TraceQueueEntry[] = [
        {
          threadId: input.threadId,
          parentThreadId: null,
          parentSubagentId: null,
          depth: 0,
        },
      ];
      const traceThreads: OrchestrationV2TraceThread[] = [];
      let remainingItemBudget = TRACE_MAX_TOTAL_ITEMS;
      let truncated = false;

      while (queue.length > 0) {
        const entry = queue.shift()!;
        const isRoot = entry.depth === 0;
        const records = isRoot
          ? yield* threads.getThreadRecords(entry.threadId, TRACE_RECORD_FIELDS)
          : yield* threads
              .getThreadRecords(entry.threadId, TRACE_RECORD_FIELDS)
              .pipe(Effect.orElseSucceed(() => null));

        if (records === null) {
          continue;
        }

        const projected = projectThreadRecordsToTraceThread({
          thread: records.thread,
          parentThreadId: entry.parentThreadId,
          parentSubagentId: entry.parentSubagentId,
          depth: entry.depth,
          runs: records.runs,
          nodes: records.nodes,
          subagents: records.subagents,
          providerThreads: records.providerThreads,
          providerTurns: records.providerTurns,
          runtimeRequests: records.runtimeRequests,
          turnItems: records.turnItems,
          itemBudget: remainingItemBudget,
        });

        traceThreads.push(projected);
        remainingItemBudget = Math.max(0, remainingItemBudget - projected.items.length);
        if (projected.itemsTruncated) {
          truncated = true;
        }

        const childTargets: Array<{
          readonly threadId: ThreadId;
          readonly subagentId: NodeId;
        }> = [];
        for (const subagent of records.subagents) {
          if (subagent.childThreadId !== null) {
            childTargets.push({ threadId: subagent.childThreadId, subagentId: subagent.id });
          }
          for (const agent of subagent.workflow?.agents ?? []) {
            if (agent.childThreadId !== undefined) {
              childTargets.push({ threadId: agent.childThreadId, subagentId: subagent.id });
            }
          }
        }

        for (const target of childTargets) {
          if (visited.has(target.threadId)) continue;
          if (entry.depth >= maxDepth || visited.size >= TRACE_MAX_THREADS) {
            truncated = true;
            continue;
          }
          visited.add(target.threadId);
          queue.push({
            threadId: target.threadId,
            parentThreadId: entry.threadId,
            parentSubagentId: target.subagentId,
            depth: entry.depth + 1,
          });
        }
      }

      return {
        rootThreadId: input.threadId,
        generatedAt,
        maxDepth,
        threads: traceThreads,
        truncated,
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) => new OrchestrationV2GetThreadTraceError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  return ThreadTraceQuery.of({ getThreadTrace });
});

export const layer = Layer.effect(ThreadTraceQuery, make);
