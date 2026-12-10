import { expect, it } from "@effect/vitest";
import {
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadTraceQuery from "./ThreadTraceQuery.ts";

const T0 = DateTime.makeUnsafe("2026-12-09T10:00:00.000Z");
const T1 = DateTime.makeUnsafe("2026-12-09T10:00:05.000Z");

function makeThread(id: string, title: string): OrchestrationV2AppThread {
  return {
    id: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    title,
    providerInstanceId: ProviderInstanceId.make("claude"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-6",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: ThreadId.make("thread-root"),
      parentThreadId: id === "thread-root" ? null : ThreadId.make("thread-root"),
      relationshipToParent: id === "thread-root" ? "root" : "subagent",
    },
    forkedFrom: null,
    createdAt: T0,
    updatedAt: T1,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    creationSource: "user",
  } as unknown as OrchestrationV2AppThread;
}

function makeSubagent(
  id: string,
  threadId: string,
  childThreadId: string | null,
  title: string,
): OrchestrationV2Subagent {
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make(threadId),
    runId: RunId.make("run-1"),
    parentNodeId: NodeId.make("node-root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("claudeAgent"),
    providerInstanceId: ProviderInstanceId.make("claude"),
    providerThreadId: null,
    childThreadId: childThreadId === null ? null : ThreadId.make(childThreadId),
    nativeTaskRef: null,
    prompt: "SUPER LONG SUBAGENT PROMPT BODY",
    title,
    model: "claude-haiku-4-5",
    status: "completed",
    result: "SUPER LONG SUBAGENT RESULT BODY",
    startedAt: T0,
    completedAt: T1,
    updatedAt: T1,
  };
}

function makeCommandItem(id: string, threadId: string, ordinal: number): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: ThreadId.make(threadId),
    runId: RunId.make("run-1"),
    nodeId: NodeId.make("node-1"),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: ProviderTurnId.make("turn-1"),
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    type: "command_execution",
    status: "completed",
    title: null,
    input: "rg -n 'trace' apps/web",
    output: "MEGABYTES OF RAW OUTPUT BODY",
    exitCode: 1,
    startedAt: T0,
    completedAt: T1,
    updatedAt: T1,
  };
}

function makeLayer(recordsByThreadId: ReadonlyMap<string, Record<string, unknown>>) {
  return ThreadTraceQuery.layer.pipe(
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadRecords: ((threadId: ThreadId) => {
          const entry = recordsByThreadId.get(threadId);
          return entry
            ? Effect.succeed(entry)
            : Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }));
        }) as unknown as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"],
      }),
    ),
  );
}

it.layer(
  makeLayer(
    new Map([
      [
        "thread-root",
        {
          thread: makeThread("thread-root", "Root thread"),
          runs: [],
          nodes: [],
          subagents: [
            makeSubagent("sub-1", "thread-root", "thread-child", "Explore codebase"),
            makeSubagent("sub-missing", "thread-root", "thread-deleted", "Deleted child"),
          ],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [makeCommandItem("item-root-1", "thread-root", 1)],
        },
      ],
      [
        "thread-child",
        {
          thread: makeThread("thread-child", "Explore codebase"),
          runs: [],
          nodes: [],
          subagents: [
            makeSubagent("sub-cycle", "thread-child", "thread-root", "Cycle back to root"),
            makeSubagent("sub-grand", "thread-child", "thread-grandchild", "Deep child"),
          ],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [makeCommandItem("item-child-1", "thread-child", 1)],
        },
      ],
      [
        "thread-grandchild",
        {
          thread: makeThread("thread-grandchild", "Deep child"),
          runs: [],
          nodes: [],
          subagents: [],
          providerThreads: [],
          providerTurns: [],
          runtimeRequests: [],
          turnItems: [makeCommandItem("item-grand-1", "thread-grandchild", 1)],
        },
      ],
    ]),
  ),
)("ThreadTraceQuery", (it) => {
  it.effect(
    "recurses child subagent threads safely, strips bodies, and skips missing children",
    () =>
      Effect.gen(function* () {
        const query = yield* ThreadTraceQuery.ThreadTraceQuery;
        const trace = yield* query.getThreadTrace({ threadId: ThreadId.make("thread-root") });

        expect(trace.rootThreadId).toBe("thread-root");
        expect(trace.threads.map((thread) => [thread.threadId, thread.depth])).toEqual([
          ["thread-root", 0],
          ["thread-child", 1],
          ["thread-grandchild", 2],
        ]);
        expect(trace.truncated).toBe(false);

        const serialized = JSON.stringify(trace);
        expect(serialized).not.toContain("MEGABYTES OF RAW OUTPUT BODY");
        expect(serialized).not.toContain("SUPER LONG SUBAGENT PROMPT BODY");
        expect(serialized).not.toContain("SUPER LONG SUBAGENT RESULT BODY");

        const rootItem = trace.threads[0]!.items[0]!;
        expect(rootItem.commandProgram).toBe("rg");
        expect(rootItem.exitCode).toBe(1);
      }),
  );

  it.effect("enforces maxDepth and flags truncation when deeper child threads exist", () =>
    Effect.gen(function* () {
      const query = yield* ThreadTraceQuery.ThreadTraceQuery;
      const trace = yield* query.getThreadTrace({
        threadId: ThreadId.make("thread-root"),
        maxDepth: 1,
      });

      expect(trace.threads.map((thread) => thread.threadId)).toEqual([
        "thread-root",
        "thread-child",
      ]);
      expect(trace.truncated).toBe(true);
    }),
  );

  it.effect("fails with OrchestrationV2GetThreadTraceError when the root thread is missing", () =>
    Effect.gen(function* () {
      const query = yield* ThreadTraceQuery.ThreadTraceQuery;
      const error = yield* query
        .getThreadTrace({ threadId: ThreadId.make("thread-nonexistent") })
        .pipe(Effect.flip);

      expect(error._tag).toBe("OrchestrationV2GetThreadTraceError");
      expect(error.threadId).toBe("thread-nonexistent");
    }),
  );
});

it.layer(
  ThreadTraceQuery.layer.pipe(
    Layer.provide(
      Layer.mock(ThreadManagement.ThreadManagementService)({
        readShellSnapshot: (() =>
          Effect.succeed(
            Effect.succeed({
              schemaVersion: 1,
              snapshotSequence: 1,
              threads: [
                makeThread("thread-root", "Root"),
                makeThread("thread-lineage-only", "Lineage subagent"),
              ],
              archivedThreads: [],
            }),
          )) as unknown as ThreadManagement.ThreadManagementService["Service"]["readShellSnapshot"],
        getThreadRecords: ((threadId: ThreadId) => {
          const map = new Map<string, Record<string, unknown>>([
            [
              "thread-root",
              {
                thread: makeThread("thread-root", "Root"),
                runs: [],
                nodes: [],
                subagents: [
                  makeSubagent("sub-big-1", "thread-root", "thread-big-1", "Big worker 1"),
                  makeSubagent("sub-big-2", "thread-root", "thread-big-2", "Big worker 2"),
                ],
                providerThreads: [],
                providerTurns: [],
                runtimeRequests: [],
                turnItems: Array.from({ length: 1500 }, (_, i) =>
                  makeCommandItem(`root-item-${i}`, "thread-root", i + 1),
                ),
              },
            ],
            [
              "thread-big-1",
              {
                thread: makeThread("thread-big-1", "Big worker 1"),
                runs: [],
                nodes: [],
                subagents: [],
                providerThreads: [],
                providerTurns: [],
                runtimeRequests: [],
                turnItems: Array.from({ length: 1500 }, (_, i) =>
                  makeCommandItem(`big1-item-${i}`, "thread-big-1", i + 1),
                ),
              },
            ],
            [
              "thread-big-2",
              {
                thread: makeThread("thread-big-2", "Big worker 2"),
                runs: [],
                nodes: [],
                subagents: [],
                providerThreads: [],
                providerTurns: [],
                runtimeRequests: [],
                turnItems: Array.from({ length: 1500 }, (_, i) =>
                  makeCommandItem(`big2-item-${i}`, "thread-big-2", i + 1),
                ),
              },
            ],
            [
              "thread-lineage-only",
              {
                thread: makeThread("thread-lineage-only", "Lineage subagent"),
                runs: [],
                nodes: [],
                subagents: [],
                providerThreads: [],
                providerTurns: [],
                runtimeRequests: [],
                turnItems: [makeCommandItem("lineage-item-1", "thread-lineage-only", 1)],
              },
            ],
          ]);
          const entry = map.get(threadId);
          return entry
            ? Effect.succeed(entry)
            : Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }));
        }) as unknown as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"],
      }),
    ),
  ),
)("ThreadTraceQuery subagent discovery and fair budgeting", (it) => {
  it.effect(
    "discovers lineage-linked subagent threads and never starves subagent items under total budget pressure",
    () =>
      Effect.gen(function* () {
        const query = yield* ThreadTraceQuery.ThreadTraceQuery;
        const trace = yield* query.getThreadTrace({ threadId: ThreadId.make("thread-root") });

        expect(trace.threads.map((t) => t.threadId)).toEqual([
          "thread-root",
          "thread-big-1",
          "thread-big-2",
          "thread-lineage-only",
        ]);
        // Every subagent received items despite root + big-1 + big-2 totaling 4500+ items.
        const lineageThread = trace.threads.find((t) => t.threadId === "thread-lineage-only")!;
        expect(lineageThread.items).toHaveLength(1);
        const big2Thread = trace.threads.find((t) => t.threadId === "thread-big-2")!;
        expect(big2Thread.items.length).toBeGreaterThan(1000);
        expect(trace.truncated).toBe(true);
      }),
  );
});
