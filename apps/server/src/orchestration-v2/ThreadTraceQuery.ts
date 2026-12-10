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
  TRACE_MAX_ITEMS_PER_THREAD,
  TRACE_MAX_THREADS,
  TRACE_MAX_TOTAL_ITEMS,
  allocateThreadItemBudgets,
  isTraceBookkeepingItem,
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

      // Best-effort family lookup discovers lineage-linked subagent child threads that may not be
      // present on a parent's subagents[] table (e.g., workflow-spawned or inherited subagents).
      const familyChildrenByParent = new Map<ThreadId, ThreadId[]>();
      const readFamilySnapshot = yield* Effect.suspend(() =>
        threads.readShellSnapshot({ familyOf: input.threadId }),
      ).pipe(
        Effect.flatten,
        Effect.catchCause(() => Effect.succeed(null)),
      );
      if (readFamilySnapshot !== null) {
        for (const shell of readFamilySnapshot.threads) {
          if (
            shell.lineage.relationshipToParent !== "subagent" ||
            shell.lineage.sideChat === true ||
            shell.lineage.parentThreadId === null ||
            shell.lineage.parentThreadId === shell.id
          ) {
            continue;
          }
          const list = familyChildrenByParent.get(shell.lineage.parentThreadId);
          if (list) list.push(shell.id);
          else familyChildrenByParent.set(shell.lineage.parentThreadId, [shell.id]);
        }
      }

      const visited = new Set<ThreadId>([input.threadId]);
      const queue: TraceQueueEntry[] = [
        {
          threadId: input.threadId,
          parentThreadId: null,
          parentSubagentId: null,
          depth: 0,
        },
      ];
      let truncated = false;

      type LoadedRecords = Effect.Success<
        ReturnType<typeof threads.getThreadRecords<(typeof TRACE_RECORD_FIELDS)[number]>>
      >;
      const loaded: Array<{
        readonly entry: TraceQueueEntry;
        readonly records: LoadedRecords;
        readonly eligibleItemCount: number;
      }> = [];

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

        const rolledBackRunIds = new Set(
          records.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
        );
        const eligibleItemCount = records.turnItems.filter(
          (item) =>
            !isTraceBookkeepingItem(item) &&
            (item.runId === null || !rolledBackRunIds.has(item.runId)),
        ).length;

        loaded.push({ entry, records, eligibleItemCount });

        const rolledBackChildThreadIds = new Set<ThreadId>();
        const keptChildThreadIds = new Set<ThreadId>();
        const childTargets: Array<{
          readonly threadId: ThreadId;
          readonly subagentId: NodeId | null;
        }> = [];

        for (const subagent of records.subagents) {
          const isRolledBack = subagent.runId !== null && rolledBackRunIds.has(subagent.runId);
          if (subagent.childThreadId !== null) {
            if (isRolledBack) {
              rolledBackChildThreadIds.add(subagent.childThreadId);
            } else {
              keptChildThreadIds.add(subagent.childThreadId);
              childTargets.push({ threadId: subagent.childThreadId, subagentId: subagent.id });
            }
          }
          for (const agent of subagent.workflow?.agents ?? []) {
            if (agent.childThreadId !== undefined) {
              if (isRolledBack) {
                rolledBackChildThreadIds.add(agent.childThreadId);
              } else {
                keptChildThreadIds.add(agent.childThreadId);
                childTargets.push({ threadId: agent.childThreadId, subagentId: subagent.id });
              }
            }
          }
        }

        // Also follow subagent turn items in case a child thread link is present there first.
        for (const item of records.turnItems) {
          if (item.type !== "subagent" || item.childThreadId === null) continue;
          if (item.runId !== null && rolledBackRunIds.has(item.runId)) {
            rolledBackChildThreadIds.add(item.childThreadId);
            continue;
          }
          keptChildThreadIds.add(item.childThreadId);
          childTargets.push({ threadId: item.childThreadId, subagentId: item.subagentId });
        }

        // Also follow lineage-linked subagent child threads that weren't listed in subagents[].
        for (const familyChildId of familyChildrenByParent.get(entry.threadId) ?? []) {
          if (keptChildThreadIds.has(familyChildId)) continue;
          if (rolledBackChildThreadIds.has(familyChildId)) continue;
          childTargets.push({ threadId: familyChildId, subagentId: null });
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

      // Distribute the total item budget fairly across all loaded threads so large parent
      // threads never starve subagent child threads to 0 items.
      const budgets = allocateThreadItemBudgets(
        loaded.map((item) => item.eligibleItemCount),
        TRACE_MAX_TOTAL_ITEMS,
        TRACE_MAX_ITEMS_PER_THREAD,
      );

      const traceThreads: OrchestrationV2TraceThread[] = loaded.map(({ entry, records }, index) => {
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
          itemBudget: budgets[index] ?? 0,
        });
        if (projected.itemsTruncated) {
          truncated = true;
        }
        return projected;
      });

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
