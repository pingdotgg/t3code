import { expect, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type {
  ProjectionRecordField,
  ProjectionRecords,
  ProjectionStoreV2Error,
} from "../orchestration-v2/ProjectionStore.ts";
import type { ThreadUsageScope, ThreadUsageScopeReader, UsageWindow } from "./threadUsageScope.ts";
import { resolveThreadUsageScope } from "./threadUsageScope.ts";

const threadId = (id: string) => ThreadId.make(`thread:${id}`);
const runId = (id: string) => RunId.make(`run:${id}`);
const taskId = (id: string) => NodeId.make(`node:${id}`);
const messageId = (id: string) => MessageId.make(`message:${id}`);
const providerThreadId = (id: string) => ProviderThreadId.make(`provider-thread:${id}`);
const at = (milliseconds: number) => DateTime.makeUnsafe(milliseconds);

interface Fixture {
  readonly createdAt?: number;
  readonly runs?: ReadonlyArray<OrchestrationV2Run>;
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly contextTransfers?: ReadonlyArray<OrchestrationV2ContextTransfer>;
}

const makeRun = (
  thread: ThreadId,
  id: string,
  session: string | null,
  start: number | null,
  end: number | null = null,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run =>
  ({
    id: runId(id),
    threadId: thread,
    providerThreadId: session === null ? null : providerThreadId(session),
    userMessageId: messageId(`${id}-user`),
    requestedAt: at(start ?? 0),
    startedAt: start === null ? null : at(start),
    completedAt: end === null ? null : at(end),
    ...extra,
  }) as OrchestrationV2Run;

const makeProviderThread = (
  id: string,
  nativeId: string,
  appThreadId: ThreadId | null = null,
): OrchestrationV2ProviderThread =>
  ({
    id: providerThreadId(id),
    appThreadId,
    nativeThreadRef: { driver: "codex", nativeId, strength: "strong" },
  }) as OrchestrationV2ProviderThread;

const makeTask = (
  parent: ThreadId,
  id: string,
  sourceRunId: RunId | null,
  child: ThreadId | null,
  extra: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent =>
  ({
    id: taskId(id),
    threadId: parent,
    runId: sourceRunId,
    origin: "app_owned",
    childThreadId: child,
    remoteChild: undefined,
    ...extra,
  }) as OrchestrationV2Subagent;

const makeTransfer = (
  source: ThreadId,
  target: ThreadId,
  targetRun: RunId,
): OrchestrationV2ContextTransfer =>
  ({
    type: "subagent_spawn",
    sourceThreadId: source,
    targetThreadId: target,
    targetRunId: targetRun,
  }) as OrchestrationV2ContextTransfer;

const makeReader = (
  fixtures: ReadonlyMap<ThreadId, Fixture>,
  sent: ReadonlyMap<
    ThreadId,
    ReadonlyArray<{
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly createdAt: DateTime.Utc;
    }>
  > = new Map(),
): ThreadUsageScopeReader => ({
  getThreadRecords: <K extends ProjectionRecordField>(
    thread: ThreadId,
    _fields: ReadonlyArray<K>,
  ) => {
    const fixture = fixtures.get(thread) ?? {};
    const records = {
      thread: { createdAt: at(fixture.createdAt ?? 0) },
      runs: fixture.runs ?? [],
      providerThreads: fixture.providerThreads ?? [],
      subagents: fixture.subagents ?? [],
      contextTransfers: fixture.contextTransfers ?? [],
    };
    return Effect.succeed(records as unknown as ProjectionRecords<K>) as Effect.Effect<
      ProjectionRecords<K>,
      ProjectionStoreV2Error
    >;
  },
  listMessagesSentBy: (senderThreadId) => Effect.succeed(sent.get(senderThreadId) ?? []),
});

const expectScope = (
  scope: ThreadUsageScope,
  windows: Readonly<Record<string, ReadonlyArray<UsageWindow>>>,
  counts: {
    readonly threads: number;
    readonly remoteTasks?: number;
    readonly inferredTasks?: number;
  },
) => {
  expect(Object.fromEntries(scope.sessions)).toEqual(windows);
  expect(scope.threads).toBe(counts.threads);
  expect(scope.remoteTasks).toBe(counts.remoteTasks ?? 0);
  expect(scope.inferredTasks).toBe(counts.inferredTasks ?? 0);
};

it.effect("counts the child run owned by a delegated task", () =>
  Effect.gen(function* () {
    const root = threadId("delegated-root");
    const child = threadId("delegated-child");
    const task = taskId("delegated-task");
    const parentRun = makeRun(root, "delegated-parent-run", "root-provider", 10, 20);
    const childRun = makeRun(child, "delegated-child-run", "child-provider", 100, null, {
      delegatedTaskId: task,
    });
    const reader = makeReader(
      new Map([
        [
          root,
          {
            createdAt: 0,
            runs: [parentRun],
            providerThreads: [makeProviderThread("root-provider", "root-session")],
            subagents: [makeTask(root, "delegated-task", parentRun.id, child)],
          },
        ],
        [
          child,
          {
            runs: [childRun],
            providerThreads: [makeProviderThread("child-provider", "child-session")],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      {
        "root-session": [{ startMs: 0, endMs: null }],
        "child-session": [{ startMs: 100, endMs: null }],
      },
      { threads: 2 },
    );
  }),
);

it.effect("ends a delegated run when a reused child starts a manual follow-up", () =>
  Effect.gen(function* () {
    const root = threadId("reuse-root");
    const child = threadId("reuse-child");
    const task = taskId("reuse-task");
    const parentRun = makeRun(root, "reuse-parent", "reuse-root-provider", 10, 20);
    const taskRun = makeRun(child, "reuse-task-run", "reuse-child-provider", 100, 150, {
      delegatedTaskId: task,
    });
    const manualRun = makeRun(child, "reuse-manual-run", "reuse-child-provider", 200, 250);
    const reader = makeReader(
      new Map([
        [
          root,
          { runs: [parentRun], subagents: [makeTask(root, "reuse-task", parentRun.id, child)] },
        ],
        [
          child,
          {
            runs: [taskRun, manualRun],
            providerThreads: [makeProviderThread("reuse-child-provider", "reuse-session")],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "reuse-session": [{ startMs: 100, endMs: 200 }] }, { threads: 2 });
  }),
);

it.effect("does not give a delegated provider thread the root's open usage window", () =>
  Effect.gen(function* () {
    const root = threadId("provider-owner-root");
    const child = threadId("provider-owner-child");
    const task = taskId("provider-owner-task");
    const parentRun = makeRun(root, "provider-owner-parent-run", "owner-root", 10, 20);
    const taskRun = makeRun(child, "provider-owner-task-run", "owner-child", 100, 150, {
      delegatedTaskId: task,
    });
    const manualRun = makeRun(child, "provider-owner-manual-run", "owner-child", 200, 250);
    const reader = makeReader(
      new Map([
        [
          root,
          {
            createdAt: 0,
            runs: [parentRun],
            providerThreads: [
              makeProviderThread("owner-root", "owner-root-session", root),
              makeProviderThread("owner-child", "owner-child-session", child),
            ],
            subagents: [makeTask(root, "provider-owner-task", parentRun.id, child)],
          },
        ],
        [
          child,
          {
            runs: [taskRun, manualRun],
            providerThreads: [makeProviderThread("owner-child", "owner-child-session", child)],
          },
        ],
      ]),
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      {
        "owner-root-session": [{ startMs: 0, endMs: null }],
        "owner-child-session": [{ startMs: 100, endMs: 200 }],
      },
      { threads: 2 },
    );
  }),
);

it.effect("includes a run launched by a managed thread message", () =>
  Effect.gen(function* () {
    const root = threadId("launch-root");
    const target = threadId("launch-target");
    const launchMessage = messageId("launch-message");
    const parentRun = makeRun(root, "launch-parent", "launch-root-provider", 10, 20);
    const targetRun = makeRun(target, "launch-target-run", "launch-target-provider", 16, null, {
      userMessageId: launchMessage,
    });
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [parentRun],
            providerThreads: [makeProviderThread("launch-root-provider", "launch-root-session")],
          },
        ],
        [
          target,
          {
            runs: [targetRun],
            providerThreads: [
              makeProviderThread("launch-target-provider", "launch-target-session"),
            ],
          },
        ],
      ]),
      new Map([[root, [{ threadId: target, messageId: launchMessage, createdAt: at(15) }]]]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      {
        "launch-root-session": [{ startMs: 0, endMs: null }],
        "launch-target-session": [{ startMs: 16, endMs: null }],
      },
      { threads: 2 },
    );
  }),
);

it.effect("includes a run started by a managed send", () =>
  Effect.gen(function* () {
    const root = threadId("send-root");
    const target = threadId("send-target");
    const sentMessage = messageId("send-message");
    const parentRun = makeRun(root, "send-parent", null, 10, 20);
    const targetRun = makeRun(target, "send-target-run", "send-target-provider", 22, null, {
      userMessageId: sentMessage,
    });
    const reader = makeReader(
      new Map([
        [root, { runs: [parentRun] }],
        [
          target,
          {
            runs: [targetRun],
            providerThreads: [makeProviderThread("send-target-provider", "send-target-session")],
          },
        ],
      ]),
      new Map([[root, [{ threadId: target, messageId: sentMessage, createdAt: at(19) }]]]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "send-target-session": [{ startMs: 22, endMs: null }] }, { threads: 2 });
  }),
);

it.effect("excludes an unrelated manual run on a managed target thread", () =>
  Effect.gen(function* () {
    const root = threadId("managed-manual-root");
    const target = threadId("managed-manual-target");
    const managedMessage = messageId("managed-message");
    const parentRun = makeRun(root, "managed-parent", null, 10, 20);
    const managedRun = makeRun(target, "managed-run", "managed-provider", 30, 40, {
      userMessageId: managedMessage,
    });
    const manualRun = makeRun(target, "managed-manual-run", "managed-provider", 50, 60);
    const reader = makeReader(
      new Map([
        [root, { runs: [parentRun] }],
        [
          target,
          {
            runs: [managedRun, manualRun],
            providerThreads: [makeProviderThread("managed-provider", "managed-session")],
          },
        ],
      ]),
      new Map([[root, [{ threadId: target, messageId: managedMessage, createdAt: at(15) }]]]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "managed-session": [{ startMs: 30, endMs: 50 }] }, { threads: 2 });
  }),
);

it.effect("excludes sends made only by a child's manual run", () =>
  Effect.gen(function* () {
    const root = threadId("manual-sender-root");
    const child = threadId("manual-sender-child");
    const target = threadId("manual-sender-target");
    const task = taskId("manual-sender-task");
    const targetMessage = messageId("manual-sender-message");
    const parentRun = makeRun(root, "manual-sender-parent", null, 10, 20);
    const taskRun = makeRun(
      child,
      "manual-sender-task-run",
      "manual-sender-child-provider",
      100,
      200,
      { delegatedTaskId: task },
    );
    const manualRun = makeRun(
      child,
      "manual-sender-manual-run",
      "manual-sender-child-provider",
      200,
      250,
    );
    const targetRun = makeRun(
      target,
      "manual-sender-target-run",
      "manual-sender-target-provider",
      205,
      null,
      { userMessageId: targetMessage },
    );
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [parentRun],
            subagents: [makeTask(root, "manual-sender-task", parentRun.id, child)],
          },
        ],
        [
          child,
          {
            runs: [taskRun, manualRun],
            providerThreads: [
              makeProviderThread("manual-sender-child-provider", "manual-sender-child-session"),
            ],
          },
        ],
        [
          target,
          {
            runs: [targetRun],
            providerThreads: [
              makeProviderThread("manual-sender-target-provider", "manual-sender-target-session"),
            ],
          },
        ],
      ]),
      new Map([[child, [{ threadId: target, messageId: targetMessage, createdAt: at(210) }]]]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      { "manual-sender-child-session": [{ startMs: 100, endMs: 200 }] },
      { threads: 2 },
    );
  }),
);

it.effect("counts a nested delegated grandchild", () =>
  Effect.gen(function* () {
    const root = threadId("nested-root");
    const child = threadId("nested-child");
    const grandchild = threadId("nested-grandchild");
    const parentTask = taskId("nested-parent-task");
    const childTask = taskId("nested-child-task");
    const parentRun = makeRun(root, "nested-parent-run", null, 10, 20);
    const childRun = makeRun(child, "nested-child-run", "nested-child-provider", 100, 110, {
      delegatedTaskId: parentTask,
    });
    const grandchildRun = makeRun(
      grandchild,
      "nested-grandchild-run",
      "nested-grandchild-provider",
      200,
      null,
      { delegatedTaskId: childTask },
    );
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [parentRun],
            subagents: [makeTask(root, "nested-parent-task", parentRun.id, child)],
          },
        ],
        [
          child,
          {
            runs: [childRun],
            providerThreads: [makeProviderThread("nested-child-provider", "nested-child-provider")],
            subagents: [makeTask(child, "nested-child-task", childRun.id, grandchild)],
          },
        ],
        [
          grandchild,
          {
            runs: [grandchildRun],
            providerThreads: [
              makeProviderThread("nested-grandchild-provider", "nested-grandchild-session"),
            ],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      {
        "nested-child-provider": [{ startMs: 100, endMs: null }],
        "nested-grandchild-session": [{ startMs: 200, endMs: null }],
      },
      { threads: 3 },
    );
  }),
);

it.effect("terminates message cycles without duplicating windows", () =>
  Effect.gen(function* () {
    const root = threadId("cycle-root");
    const other = threadId("cycle-other");
    const rootMessage = messageId("cycle-root-message");
    const otherMessage = messageId("cycle-other-message");
    const repeatMessage = messageId("cycle-repeat-message");
    const rootRun = makeRun(root, "cycle-root-run", "cycle-root-provider", 10, 30, {
      userMessageId: rootMessage,
    });
    const firstOtherRun = makeRun(other, "cycle-other-run-1", "cycle-other-provider-1", 100, 200, {
      userMessageId: otherMessage,
    });
    const secondOtherRun = makeRun(
      other,
      "cycle-other-run-2",
      "cycle-other-provider-2",
      210,
      null,
      { userMessageId: repeatMessage },
    );
    const reader = makeReader(
      new Map([
        [
          root,
          {
            createdAt: 0,
            runs: [rootRun],
            providerThreads: [makeProviderThread("cycle-root-provider", "cycle-root-session")],
          },
        ],
        [
          other,
          {
            runs: [firstOtherRun, secondOtherRun],
            providerThreads: [
              makeProviderThread("cycle-other-provider-1", "cycle-other-session-1"),
              makeProviderThread("cycle-other-provider-2", "cycle-other-session-2"),
            ],
          },
        ],
      ]),
      new Map([
        [root, [{ threadId: other, messageId: otherMessage, createdAt: at(15) }]],
        [
          other,
          [
            { threadId: root, messageId: rootMessage, createdAt: at(150) },
            { threadId: other, messageId: repeatMessage, createdAt: at(160) },
          ],
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      {
        "cycle-root-session": [{ startMs: 0, endMs: null }],
        "cycle-other-session-1": [{ startMs: 100, endMs: null }],
        "cycle-other-session-2": [{ startMs: 210, endMs: null }],
      },
      { threads: 2 },
    );
  }),
);

it.effect("counts remote tasks without adding a remote session window", () =>
  Effect.gen(function* () {
    const root = threadId("remote-root");
    const parentRun = makeRun(root, "remote-parent", "remote-root-provider", 10, 20);
    const remoteTask = makeTask(root, "remote-task", parentRun.id, null, {
      remoteChild: {
        environmentId: "environment:remote",
        threadId: threadId("remote-target"),
        label: "remote",
      },
    });
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [parentRun],
            providerThreads: [makeProviderThread("remote-root-provider", "remote-root-session")],
            subagents: [remoteTask],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      { "remote-root-session": [{ startMs: 0, endMs: null }] },
      { threads: 1, remoteTasks: 1 },
    );
  }),
);

it.effect("infers the first run of a legacy child when no transfer identifies it", () =>
  Effect.gen(function* () {
    const root = threadId("legacy-root");
    const child = threadId("legacy-child");
    const parentRun = makeRun(root, "legacy-parent", null, 10, 20);
    const legacyRun = makeRun(child, "legacy-child-run", "legacy-child-provider", 100, null);
    const reader = makeReader(
      new Map([
        [
          root,
          { runs: [parentRun], subagents: [makeTask(root, "legacy-task", parentRun.id, child)] },
        ],
        [
          child,
          {
            runs: [legacyRun],
            providerThreads: [makeProviderThread("legacy-child-provider", "legacy-child-session")],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      { "legacy-child-session": [{ startMs: 100, endMs: null }] },
      { threads: 2, inferredTasks: 1 },
    );
  }),
);

it.effect("uses the spawn transfer to find a legacy child's task run", () =>
  Effect.gen(function* () {
    const root = threadId("transfer-root");
    const child = threadId("transfer-child");
    const parentRun = makeRun(root, "transfer-parent", null, 10, 20);
    const earlierRun = makeRun(child, "transfer-earlier-run", "transfer-provider", 50, 60);
    const taskRun = makeRun(child, "transfer-task-run", "transfer-provider", 100, null);
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [parentRun],
            subagents: [makeTask(root, "transfer-task", parentRun.id, child)],
            contextTransfers: [makeTransfer(root, child, taskRun.id)],
          },
        ],
        [
          child,
          {
            runs: [earlierRun, taskRun],
            providerThreads: [makeProviderThread("transfer-provider", "transfer-session")],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "transfer-session": [{ startMs: 100, endMs: null }] }, { threads: 2 });
  }),
);

it.effect("includes restart continuations of an in-scope child run", () =>
  Effect.gen(function* () {
    const root = threadId("restart-root");
    const child = threadId("restart-child");
    const task = taskId("restart-task");
    const parentRun = makeRun(root, "restart-parent", null, 10, 20);
    const taskRun = makeRun(child, "restart-task-run", "restart-provider", 100, 120, {
      delegatedTaskId: task,
    });
    const restartRun = makeRun(child, "restart-run", "restart-provider", 130, null, {
      restartContinuationOfRunId: taskRun.id,
    });
    const reader = makeReader(
      new Map([
        [
          root,
          { runs: [parentRun], subagents: [makeTask(root, "restart-task", parentRun.id, child)] },
        ],
        [
          child,
          {
            runs: [taskRun, restartRun],
            providerThreads: [makeProviderThread("restart-provider", "restart-session")],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "restart-session": [{ startMs: 100, endMs: null }] }, { threads: 2 });
  }),
);

it.effect("includes usage-limit continuations of an in-scope child run", () =>
  Effect.gen(function* () {
    const root = threadId("limit-root");
    const child = threadId("limit-child");
    const task = taskId("limit-task");
    const parentRun = makeRun(root, "limit-parent", null, 10, 20);
    const taskRun = makeRun(child, "limit-task-run", "limit-provider", 100, 120, {
      delegatedTaskId: task,
    });
    const limitRun = makeRun(child, "limit-run", "limit-provider", 130, null, {
      usageLimitContinuationOfRunId: taskRun.id,
    });
    const reader = makeReader(
      new Map([
        [
          root,
          { runs: [parentRun], subagents: [makeTask(root, "limit-task", parentRun.id, child)] },
        ],
        [
          child,
          {
            runs: [taskRun, limitRun],
            providerThreads: [makeProviderThread("limit-provider", "limit-session")],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "limit-session": [{ startMs: 100, endMs: null }] }, { threads: 2 });
  }),
);

it.effect("ends a task run at a manual run that starts in the same millisecond", () =>
  Effect.gen(function* () {
    const root = threadId("tie-root");
    const child = threadId("tie-child");
    const task = taskId("tie-task");
    const parentRun = makeRun(root, "tie-parent", null, 10, 20);
    const manualRun = makeRun(child, "tie-manual-run", "tie-provider", 100, null, { ordinal: 2 });
    const taskRun = makeRun(child, "tie-task-run", "tie-provider", 100, 100, {
      delegatedTaskId: task,
      ordinal: 1,
    });
    const reader = makeReader(
      new Map([
        [root, { runs: [parentRun], subagents: [makeTask(root, "tie-task", parentRun.id, child)] }],
        [
          child,
          {
            runs: [manualRun, taskRun],
            providerThreads: [makeProviderThread("tie-provider", "tie-session")],
          },
        ],
      ]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "tie-session": [{ startMs: 100, endMs: 100 }] }, { threads: 2 });
  }),
);
