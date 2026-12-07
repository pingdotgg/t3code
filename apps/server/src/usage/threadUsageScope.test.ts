import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ContextTransfer,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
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
  readonly attempts?: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly providerThreads?: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly subagents?: ReadonlyArray<OrchestrationV2Subagent>;
  readonly contextTransfers?: ReadonlyArray<OrchestrationV2ContextTransfer>;
  readonly messages?: ReadonlyArray<OrchestrationV2ConversationMessage>;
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
    ordinal: 1,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: session === null ? null : providerThreadId(session),
    userMessageId: messageId(`${id}-user`),
    requestedAt: at(start ?? 0),
    startedAt: start === null ? null : at(start),
    completedAt: end === null ? null : at(end),
    ...extra,
  }) as OrchestrationV2Run;

const makeAttempt = (
  run: OrchestrationV2Run,
  providerThread: string,
  attemptOrdinal: number,
  start: number,
  nativeThreadId?: string,
): OrchestrationV2RunAttempt => ({
  id: RunAttemptId.make(`${run.id}:attempt:${attemptOrdinal}`),
  runId: run.id,
  attemptOrdinal,
  rootNodeId: taskId(`${run.id}:root`),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerThreadId: providerThreadId(providerThread),
  providerTurnId: null,
  reason: attemptOrdinal === 1 ? "initial" : "provider_recovery",
  status: "completed",
  startedAt: at(start),
  completedAt: at(start + 10),
  ...(nativeThreadId === undefined ? {} : { nativeThreadId }),
});

const makeProviderThread = (
  id: string,
  nativeId: string,
  appThreadId: ThreadId | null = null,
): OrchestrationV2ProviderThread =>
  ({
    id: providerThreadId(id),
    providerInstanceId: ProviderInstanceId.make("codex"),
    appThreadId,
    nativeThreadRef: { driver: "codex", nativeId, strength: "strong" },
  }) as OrchestrationV2ProviderThread;

const makeWakeMessage = (
  thread: ThreadId,
  wakeRun: OrchestrationV2Run,
  parentRunId: RunId,
): OrchestrationV2ConversationMessage => ({
  id: wakeRun.userMessageId,
  threadId: thread,
  runId: wakeRun.id,
  nodeId: null,
  createdBy: "system",
  creationSource: "server",
  role: "user",
  text: "Continue after delegated work completed",
  attachments: [],
  streaming: false,
  createdAt: wakeRun.requestedAt,
  updatedAt: wakeRun.requestedAt,
  delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
});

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
  sourceRun?: RunId,
): OrchestrationV2ContextTransfer =>
  ({
    type: "subagent_spawn",
    sourceThreadId: source,
    sourcePoint: { threadId: source, ...(sourceRun === undefined ? {} : { runId: sourceRun }) },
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
      readonly runId?: RunId | null;
    }>
  > = new Map(),
  listCalls: Map<ThreadId, number> = new Map(),
  messageReadCalls: Map<ThreadId, number> = new Map(),
): ThreadUsageScopeReader => ({
  getThreadRecords: <K extends ProjectionRecordField>(
    thread: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: {
      readonly messageRunIds?: ReadonlyArray<RunId>;
      readonly messageDelegatedCompletionParentRunIds?: ReadonlyArray<RunId>;
    },
  ) => {
    if (fields.some((field) => field === "messages")) {
      messageReadCalls.set(thread, (messageReadCalls.get(thread) ?? 0) + 1);
    }
    const fixture = fixtures.get(thread) ?? {};
    const records = {
      runs: fixture.runs ?? [],
      attempts: fixture.attempts ?? [],
      providerThreads: fixture.providerThreads ?? [],
      subagents: fixture.subagents ?? [],
      contextTransfers: fields.some((field) => field === "contextTransfers")
        ? [...fixtures.values()].flatMap((entry) =>
            (entry.contextTransfers ?? []).filter(
              (transfer) =>
                transfer.sourceThreadId === thread || transfer.targetThreadId === thread,
            ),
          )
        : [],
      messages: (fixture.messages ?? []).filter(
        (message) =>
          (filter?.messageRunIds === undefined ||
            (message.runId !== null && filter.messageRunIds.includes(message.runId))) &&
          (filter?.messageDelegatedCompletionParentRunIds === undefined ||
            (message.delegatedCompletion !== undefined &&
              filter.messageDelegatedCompletionParentRunIds.includes(
                message.delegatedCompletion.parentRunId,
              ))),
      ),
    };
    return Effect.succeed({
      thread: { createdAt: at(fixture.createdAt ?? 0) },
      ...Object.fromEntries(fields.map((field) => [field, records[field as keyof typeof records]])),
    } as unknown as ProjectionRecords<K>) as Effect.Effect<
      ProjectionRecords<K>,
      ProjectionStoreV2Error
    >;
  },
  listMessagesSentBy: (senderThreadId) => {
    listCalls.set(senderThreadId, (listCalls.get(senderThreadId) ?? 0) + 1);
    return Effect.succeed(
      (sent.get(senderThreadId) ?? []).map((message) => ({
        ...message,
        runId: message.runId ?? null,
      })),
    );
  },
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
  expect(
    Object.fromEntries(scope.sessionsByInstance.get(ProviderInstanceId.make("codex")) ?? []),
  ).toEqual(windows);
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

it.effect("includes causal completion wakes and their delegated work, but not manual runs", () =>
  Effect.gen(function* () {
    const root = threadId("completion-root");
    const child = threadId("completion-child");
    const grandchild = threadId("completion-grandchild");
    const parentRun = makeRun(root, "completion-parent", "completion-root-provider", 10, 20);
    const delegatedRun = makeRun(
      child,
      "completion-delegated",
      "completion-child-provider",
      100,
      150,
      {
        delegatedTaskId: taskId("completion-task"),
      },
    );
    const wakeRun = makeRun(child, "completion-wake", "completion-child-provider", 200, 250);
    const wakeContinuation = makeRun(
      child,
      "completion-wake-continuation",
      "completion-child-provider",
      260,
      280,
      { restartContinuationOfRunId: wakeRun.id },
    );
    const manualRun = makeRun(child, "completion-manual", "completion-child-provider", 300, 350);
    const nestedRun = makeRun(
      grandchild,
      "completion-nested",
      "completion-grandchild-provider",
      400,
      450,
      {
        delegatedTaskId: taskId("completion-nested-task"),
      },
    );
    const wakeMessage = makeWakeMessage(child, wakeRun, delegatedRun.id);
    const messageReadCalls = new Map<ThreadId, number>();
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [parentRun],
            providerThreads: [
              makeProviderThread("completion-root-provider", "completion-root-session"),
            ],
            subagents: [makeTask(root, "completion-task", parentRun.id, child)],
          },
        ],
        [
          child,
          {
            runs: [delegatedRun, wakeRun, wakeContinuation, manualRun],
            providerThreads: [
              makeProviderThread("completion-child-provider", "completion-child-session"),
            ],
            messages: [wakeMessage],
            subagents: [makeTask(child, "completion-nested-task", wakeRun.id, grandchild)],
          },
        ],
        [
          grandchild,
          {
            runs: [nestedRun],
            providerThreads: [
              makeProviderThread("completion-grandchild-provider", "completion-grandchild-session"),
            ],
          },
        ],
      ]),
      new Map(),
      new Map(),
      messageReadCalls,
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      {
        "completion-root-session": [{ startMs: 0, endMs: null }],
        "completion-child-session": [{ startMs: 100, endMs: 300 }],
        "completion-grandchild-session": [{ startMs: 400, endMs: null }],
      },
      { threads: 3 },
    );
    expect(scope.completedRunIds).toEqual(
      [parentRun.id, delegatedRun.id, wakeRun.id, wakeContinuation.id, nestedRun.id].sort(),
    );
    expect(messageReadCalls.has(root)).toBe(false);
  }),
);

it.effect("reports active delegated threads, provider instances, and the settled timestamp", () =>
  Effect.gen(function* () {
    const root = threadId("scope-metadata-root");
    const child = threadId("scope-metadata-child");
    const parentRun = makeRun(root, "scope-metadata-parent", null, 10, 50, {
      providerInstanceId: ProviderInstanceId.make("root-provider"),
    });
    const childRun = makeRun(child, "scope-metadata-child-run", null, 100, null, {
      delegatedTaskId: taskId("scope-metadata-task"),
      providerInstanceId: ProviderInstanceId.make("child-provider"),
    });
    const fixtures = new Map([
      [
        root,
        {
          runs: [parentRun],
          subagents: [makeTask(root, "scope-metadata-task", parentRun.id, child)],
        },
      ],
      [child, { runs: [childRun] }],
    ] satisfies ReadonlyArray<readonly [ThreadId, Fixture]>);

    const activeScope = yield* resolveThreadUsageScope(makeReader(fixtures), root);
    expect(activeScope.activeThreadIds).toEqual([child]);
    expect(activeScope.settledAtMs).toBeNull();
    expect(activeScope.activityMs).toBe(100);
    expect(activeScope.instancesByThread).toEqual(
      new Map([
        [root, new Set([ProviderInstanceId.make("root-provider")])],
        [child, new Set([ProviderInstanceId.make("child-provider")])],
      ]),
    );

    const completedChildRun = { ...childRun, completedAt: at(300) };
    const completedFixtures = new Map(fixtures);
    completedFixtures.set(child, { runs: [completedChildRun] });
    const completedScope = yield* resolveThreadUsageScope(makeReader(completedFixtures), root);
    expect(completedScope.activeThreadIds).toEqual([]);
    expect(completedScope.settledAtMs).toBe(300);
    expect(completedScope.activityMs).toBe(300);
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

it.effect(
  "uses each started child attempt's native session and bounds it by the next run in that session",
  () =>
    Effect.gen(function* () {
      const root = threadId("child-recovery-root");
      const child = threadId("child-recovery");
      const parentRun = makeRun(root, "child-recovery-parent", null, 10, 20);
      const taskRun = makeRun(child, "child-recovery-run", "reused-provider", 100, 180, {
        delegatedTaskId: taskId("child-recovery-task"),
      });
      const manualRun = makeRun(child, "child-recovery-manual", "other-provider", 200, 220);
      const reader = makeReader(
        new Map([
          [
            root,
            {
              runs: [parentRun],
              subagents: [makeTask(root, "child-recovery-task", parentRun.id, child)],
            },
          ],
          [
            child,
            {
              runs: [taskRun, manualRun],
              attempts: [
                makeAttempt(taskRun, "reused-provider", 1, 110, "A"),
                makeAttempt(taskRun, "reused-provider", 2, 160),
              ],
              providerThreads: [
                makeProviderThread("reused-provider", "B"),
                makeProviderThread("other-provider", "B"),
              ],
            },
          ],
        ]),
      );

      const scope = yield* resolveThreadUsageScope(reader, root);
      expectScope(
        scope,
        {
          A: [{ startMs: 110, endMs: null }],
          B: [{ startMs: 160, endMs: 200 }],
        },
        { threads: 2 },
      );
    }),
);

it.effect("keeps identical native session IDs scoped to their provider instances", () =>
  Effect.gen(function* () {
    const root = threadId("instance-scope-root");
    const child = threadId("instance-scope-child");
    const parentRun = makeRun(root, "instance-scope-parent", null, 10, 20);
    const firstTaskId = taskId("instance-scope-task-first");
    const secondTaskId = taskId("instance-scope-task-second");
    const firstRun = makeRun(
      child,
      "instance-scope-run-first",
      "instance-scope-provider-first",
      100,
      180,
      {
        delegatedTaskId: firstTaskId,
      },
    );
    const secondRun = makeRun(
      child,
      "instance-scope-run-second",
      "instance-scope-provider-second",
      200,
      280,
      {
        delegatedTaskId: secondTaskId,
        providerInstanceId: ProviderInstanceId.make("alternate-codex"),
      },
    );
    const scope = yield* resolveThreadUsageScope(
      makeReader(
        new Map([
          [
            root,
            {
              runs: [parentRun],
              subagents: [
                makeTask(root, "instance-scope-task-first", parentRun.id, child, {
                  id: firstTaskId,
                }),
                makeTask(root, "instance-scope-task-second", parentRun.id, child, {
                  id: secondTaskId,
                }),
              ],
            },
          ],
          [
            child,
            {
              runs: [firstRun, secondRun],
              providerThreads: [
                makeProviderThread("instance-scope-provider-first", "same-native-id"),
                {
                  ...makeProviderThread("instance-scope-provider-second", "same-native-id"),
                  providerInstanceId: ProviderInstanceId.make("alternate-codex"),
                },
              ],
            },
          ],
        ]),
      ),
      root,
    );

    expect(
      scope.sessionsByInstance.get(ProviderInstanceId.make("codex"))?.get("same-native-id"),
    ).toEqual([{ startMs: 100, endMs: null }]);
    expect(
      scope.sessionsByInstance
        .get(ProviderInstanceId.make("alternate-codex"))
        ?.get("same-native-id"),
    ).toEqual([{ startMs: 200, endMs: null }]);
    expect(scope.instancesByThread.get(child)).toEqual(
      new Set([ProviderInstanceId.make("codex"), ProviderInstanceId.make("alternate-codex")]),
    );
  }),
);

it.effect("resolves session aliases before calculating delegated run boundaries", () =>
  Effect.gen(function* () {
    const root = threadId("alias-boundary-root");
    const child = threadId("alias-boundary-child");
    const parentRun = makeRun(root, "alias-boundary-parent", null, 10, 20);
    const selectedRun = makeRun(child, "alias-boundary-selected", "alias-provider", 100, 150, {
      delegatedTaskId: taskId("alias-boundary-task"),
    });
    const manualRun = makeRun(child, "alias-boundary-manual", "canonical-provider", 200, 250);
    const scope = yield* resolveThreadUsageScope(
      makeReader(
        new Map([
          [
            root,
            {
              runs: [parentRun],
              subagents: [makeTask(root, "alias-boundary-task", parentRun.id, child)],
            },
          ],
          [
            child,
            {
              runs: [selectedRun, manualRun],
              providerThreads: [
                makeProviderThread("alias-provider", "/pi/alias/session.json"),
                makeProviderThread("canonical-provider", "/pi/real/session.json"),
              ],
            },
          ],
        ]),
      ),
      root,
      (_instanceId, sessionId) => Effect.succeed(sessionId.replace("/pi/alias/", "/pi/real/")),
    );

    expect(
      scope.sessionsByInstance.get(ProviderInstanceId.make("codex"))?.get("/pi/real/session.json"),
    ).toEqual([{ startMs: 100, endMs: 200 }]);
  }),
);

it.effect("includes the root's prior and current native sessions from thread creation", () =>
  Effect.gen(function* () {
    const root = threadId("root-recovery");
    const run = makeRun(root, "root-recovery-run", "root-recovery-provider", 100, 180);
    const reader = makeReader(
      new Map([
        [
          root,
          {
            createdAt: 20,
            runs: [run],
            attempts: [makeAttempt(run, "root-recovery-provider", 1, 110, "A")],
            providerThreads: [makeProviderThread("root-recovery-provider", "B", root)],
          },
        ],
      ]),
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(
      scope,
      {
        A: [{ startMs: 20, endMs: null }],
        B: [{ startMs: 20, endMs: null }],
      },
      { threads: 1 },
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

it.effect("attributes a restarted managed target through the persisted message run id", () =>
  Effect.gen(function* () {
    const root = threadId("restart-send-root");
    const target = threadId("restart-send-target");
    const sentMessage = messageId("restart-send-message");
    const parentRun = makeRun(root, "restart-send-parent", null, 10, 20);
    const restartedRun = makeRun(target, "restart-send-run", "restart-send-provider", 22, null, {
      userMessageId: messageId("replacement-user-message"),
    });
    const reader = makeReader(
      new Map([
        [root, { runs: [parentRun] }],
        [
          target,
          {
            runs: [restartedRun],
            providerThreads: [makeProviderThread("restart-send-provider", "restart-send-session")],
          },
        ],
      ]),
      new Map([
        [
          root,
          [{ threadId: target, messageId: sentMessage, createdAt: at(19), runId: restartedRun.id }],
        ],
      ]),
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "restart-send-session": [{ startMs: 22, endMs: null }] }, { threads: 2 });
  }),
);

it.effect("loads sent messages once when a thread has many managed sends", () =>
  Effect.gen(function* () {
    const root = threadId("many-sends-root");
    const child = threadId("many-sends-child");
    const target = threadId("many-sends-target");
    const firstTask = taskId("many-sends-first-task");
    const secondTask = taskId("many-sends-second-task");
    const firstParentRun = makeRun(root, "many-sends-first-parent", null, 10, 20);
    const secondParentRun = makeRun(root, "many-sends-second-parent", null, 25, 35, { ordinal: 2 });
    const firstChildRun = makeRun(child, "many-sends-first-child", null, 30, 40, {
      ordinal: 1,
      delegatedTaskId: firstTask,
    });
    const secondChildRun = makeRun(child, "many-sends-second-child", null, 50, 60, {
      ordinal: 2,
      delegatedTaskId: secondTask,
    });
    const messages = Array.from({ length: 50 }, (_, index) => ({
      threadId: target,
      messageId: messageId(`many-sends-message-${index}`),
      createdAt: at(index < 25 ? 35 : 55),
    }));
    const targetRuns = messages.map((message, index) =>
      makeRun(
        target,
        `many-sends-run-${index}`,
        index < 25 ? "many-sends-target-provider-1" : "many-sends-target-provider-2",
        70 + index,
        null,
        { userMessageId: message.messageId },
      ),
    );
    const calls = new Map<ThreadId, number>();
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [firstParentRun, secondParentRun],
            subagents: [
              makeTask(root, "many-sends-first-task", firstParentRun.id, child),
              makeTask(root, "many-sends-second-task", secondParentRun.id, child),
            ],
          },
        ],
        [child, { runs: [firstChildRun, secondChildRun] }],
        [
          target,
          {
            runs: targetRuns,
            providerThreads: [
              makeProviderThread("many-sends-target-provider-1", "many-sends-target-session-1"),
              makeProviderThread("many-sends-target-provider-2", "many-sends-target-session-2"),
            ],
          },
        ],
      ]),
      new Map([[child, messages]]),
      calls,
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expect(calls.get(child)).toBe(1);
    expectScope(
      scope,
      {
        "many-sends-target-session-1": [{ startMs: 70, endMs: null }],
        "many-sends-target-session-2": [{ startMs: 95, endMs: null }],
      },
      { threads: 3 },
    );
  }),
);

it.effect("reloads a cached target once when a later send references a newly committed run", () =>
  Effect.gen(function* () {
    const root = threadId("stale-target-root");
    const sender = threadId("stale-target-sender");
    const target = threadId("stale-target-thread");
    const targetTask = taskId("stale-target-task");
    const senderTask = taskId("stale-target-sender-task");
    const parentRun = makeRun(root, "stale-target-parent", null, 10, 20);
    const initialTargetRun = makeRun(
      target,
      "stale-target-initial",
      "stale-target-provider-1",
      30,
      40,
      { ordinal: 1, delegatedTaskId: targetTask },
    );
    const senderRun = makeRun(sender, "stale-target-sender-run", null, 50, 60, {
      delegatedTaskId: senderTask,
    });
    const lateTargetRun = makeRun(
      target,
      "stale-target-late",
      "stale-target-provider-2",
      70,
      null,
      { ordinal: 2, userMessageId: messageId("stale-target-replacement-message") },
    );
    const baseFixtures = new Map<ThreadId, Fixture>([
      [
        root,
        {
          runs: [parentRun],
          subagents: [
            makeTask(root, "stale-target-task", parentRun.id, target),
            makeTask(root, "stale-target-sender-task", parentRun.id, sender),
          ],
        },
      ],
      [sender, { runs: [senderRun] }],
      [
        target,
        {
          runs: [initialTargetRun],
          providerThreads: [
            makeProviderThread("stale-target-provider-1", "stale-target-session-1"),
            makeProviderThread("stale-target-provider-2", "stale-target-session-2"),
          ],
        },
      ],
    ]);
    const baseReader = makeReader(
      baseFixtures,
      new Map([
        [
          sender,
          [
            {
              threadId: target,
              messageId: messageId("stale-target-late-message"),
              createdAt: at(55),
              runId: lateTargetRun.id,
            },
            {
              threadId: target,
              messageId: messageId("stale-target-missing-message"),
              createdAt: at(56),
              runId: runId("stale-target-still-missing"),
            },
          ],
        ],
      ]),
    );
    let targetReads = 0;
    const reader: ThreadUsageScopeReader = {
      ...baseReader,
      getThreadRecords: (thread, fields, filter) => {
        if (thread === target && fields.some((field) => field === "runs")) {
          targetReads += 1;
          if (targetReads === 2) {
            baseFixtures.set(target, {
              ...baseFixtures.get(target),
              runs: [initialTargetRun, lateTargetRun],
            });
          }
        }
        return baseReader.getThreadRecords(thread, fields, filter);
      },
    };

    const scope = yield* resolveThreadUsageScope(reader, root);
    expect(targetReads).toBe(2);
    expectScope(
      scope,
      {
        "stale-target-session-1": [{ startMs: 30, endMs: null }],
        "stale-target-session-2": [{ startMs: 70, endMs: null }],
      },
      { threads: 3 },
    );
  }),
);

it.effect("includes a reloaded root run in settlement, instances, and completed runs", () =>
  Effect.gen(function* () {
    const root = threadId("reloaded-root");
    const child = threadId("reloaded-root-child");
    const task = taskId("reloaded-root-task");
    const initialRootRun = makeRun(root, "reloaded-root-initial", "reloaded-root-initial", 10, 20, {
      ordinal: 1,
    });
    const childRun = makeRun(child, "reloaded-root-child-run", null, 30, 40, {
      delegatedTaskId: task,
    });
    const runningRootRun = makeRun(
      root,
      "reloaded-root-late",
      "reloaded-root-late-provider",
      50,
      null,
      {
        ordinal: 2,
        providerInstanceId: ProviderInstanceId.make("claude"),
        userMessageId: messageId("reloaded-root-replacement-message"),
      },
    );
    const runScope = (lateRootRun: OrchestrationV2Run) =>
      Effect.gen(function* () {
        const fixtures = new Map<ThreadId, Fixture>([
          [
            root,
            {
              createdAt: 0,
              runs: [initialRootRun],
              providerThreads: [
                makeProviderThread("reloaded-root-initial", "reloaded-root-initial-session", root),
                {
                  ...makeProviderThread(
                    "reloaded-root-late-provider",
                    "reloaded-root-late-session",
                    root,
                  ),
                  providerInstanceId: ProviderInstanceId.make("claude"),
                },
              ],
              subagents: [makeTask(root, "reloaded-root-task", initialRootRun.id, child)],
            },
          ],
          [child, { runs: [childRun] }],
        ]);
        const baseReader = makeReader(
          fixtures,
          new Map([
            [
              child,
              [
                {
                  threadId: root,
                  messageId: messageId("reloaded-root-send"),
                  createdAt: at(35),
                  runId: lateRootRun.id,
                },
              ],
            ],
          ]),
        );
        let rootReads = 0;
        const reader: ThreadUsageScopeReader = {
          ...baseReader,
          getThreadRecords: (thread, fields, filter) => {
            if (thread === root && fields.some((field) => field === "runs")) {
              rootReads += 1;
              if (rootReads === 2) {
                fixtures.set(root, {
                  ...fixtures.get(root),
                  runs: [initialRootRun, lateRootRun],
                });
              }
            }
            return baseReader.getThreadRecords(thread, fields, filter);
          },
        };
        const scope = yield* resolveThreadUsageScope(reader, root);
        expect(rootReads).toBe(2);
        return scope;
      });

    const activeScope = yield* runScope(runningRootRun);
    expect(activeScope.settledAtMs).toBeNull();
    expect(activeScope.activityMs).toBe(50);
    expect(activeScope.instancesByThread.get(root)).toEqual(
      new Set([ProviderInstanceId.make("codex"), ProviderInstanceId.make("claude")]),
    );

    const completedRootRun = { ...runningRootRun, completedAt: at(80) };
    const completedScope = yield* runScope(completedRootRun);
    expect(completedScope.settledAtMs).toBe(80);
    expect(completedScope.activityMs).toBe(80);
    expect(completedScope.completedRunIds).toContain(completedRootRun.id);
    expect(completedScope.instancesByThread.get(root)).toEqual(
      new Set([ProviderInstanceId.make("codex"), ProviderInstanceId.make("claude")]),
    );
  }),
);

it.effect("excludes an already-active manual run steered or restarted by a managed send", () =>
  Effect.gen(function* () {
    const root = threadId("steer-manual-root");
    const activeSteerTarget = threadId("steer-manual-active-target");
    const restartSteerTarget = threadId("steer-manual-restart-target");
    const activeSteerMessage = messageId("steer-manual-active-message");
    const restartSteerMessage = messageId("steer-manual-restart-message");
    const parentRun = makeRun(root, "steer-manual-parent", null, 10, 40);
    const activeManualRun = makeRun(
      activeSteerTarget,
      "steer-manual-active-run",
      "steer-manual-active-provider",
      15,
      35,
      { userMessageId: messageId("manual-user-message") },
    );
    const restartedManualRun = makeRun(
      restartSteerTarget,
      "steer-manual-restart-run",
      "steer-manual-restart-provider",
      15,
      35,
      { userMessageId: restartSteerMessage },
    );
    const reader = makeReader(
      new Map([
        [root, { runs: [parentRun] }],
        [
          activeSteerTarget,
          {
            runs: [activeManualRun],
            providerThreads: [
              makeProviderThread("steer-manual-active-provider", "steer-manual-active-session"),
            ],
          },
        ],
        [
          restartSteerTarget,
          {
            runs: [restartedManualRun],
            providerThreads: [
              makeProviderThread("steer-manual-restart-provider", "steer-manual-restart-session"),
            ],
          },
        ],
      ]),
      new Map([
        [
          root,
          [
            {
              threadId: activeSteerTarget,
              messageId: activeSteerMessage,
              createdAt: at(25),
              runId: activeManualRun.id,
            },
            {
              threadId: restartSteerTarget,
              messageId: restartSteerMessage,
              createdAt: at(25),
              runId: restartedManualRun.id,
            },
          ],
        ],
      ]),
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, {}, { threads: 1 });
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

it.effect("includes a delegated child's send after its run completes", () =>
  Effect.gen(function* () {
    const root = threadId("post-completion-root");
    const child = threadId("post-completion-child");
    const target = threadId("post-completion-target");
    const sentMessage = messageId("post-completion-send");
    const parentRun = makeRun(root, "post-completion-parent", null, 10, 20);
    const taskRun = makeRun(child, "post-completion-task-run", null, 100, 150, {
      delegatedTaskId: taskId("post-completion-task"),
    });
    const targetRun = makeRun(target, "post-completion-target-run", "target-provider", 170, null, {
      userMessageId: sentMessage,
    });
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [parentRun],
            subagents: [makeTask(root, "post-completion-task", parentRun.id, child)],
          },
        ],
        [child, { runs: [taskRun] }],
        [
          target,
          {
            runs: [targetRun],
            providerThreads: [makeProviderThread("target-provider", "target-session")],
          },
        ],
      ]),
      new Map([[child, [{ threadId: target, messageId: sentMessage, createdAt: at(160) }]]]),
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "target-session": [{ startMs: 170, endMs: null }] }, { threads: 3 });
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
        environmentId: EnvironmentId.make("environment:remote"),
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

it.effect("does not infer a legacy run already linked to another parent run", () =>
  Effect.gen(function* () {
    const root = threadId("legacy-exclusion-root");
    const child = threadId("legacy-exclusion-child");
    const grandchild = threadId("legacy-exclusion-grandchild");
    const rootRun = makeRun(root, "legacy-exclusion-root-run", null, 10, 20);
    const inScopeChildRun = makeRun(child, "legacy-exclusion-in-scope-run", null, 30, 40, {
      delegatedTaskId: taskId("legacy-exclusion-parent-task"),
    });
    const otherChildRun = makeRun(child, "legacy-exclusion-other-run", null, 50, 60);
    const transferredRun = makeRun(
      grandchild,
      "legacy-exclusion-transferred-run",
      "excluded-provider",
      70,
    );
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [rootRun],
            subagents: [makeTask(root, "legacy-exclusion-parent-task", rootRun.id, child)],
          },
        ],
        [
          child,
          {
            runs: [inScopeChildRun, otherChildRun],
            subagents: [makeTask(child, "legacy-exclusion-task", inScopeChildRun.id, grandchild)],
            contextTransfers: [
              makeTransfer(child, grandchild, transferredRun.id, otherChildRun.id),
            ],
          },
        ],
        [
          grandchild,
          {
            runs: [transferredRun],
            providerThreads: [makeProviderThread("excluded-provider", "excluded-session")],
          },
        ],
      ]),
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, {}, { threads: 2 });
    expect(scope.inferredTasks).toBe(0);
  }),
);

it.effect("matches a legacy spawn transfer to the task's source run", () =>
  Effect.gen(function* () {
    const root = threadId("transfer-source-root");
    const parent = threadId("transfer-source-parent");
    const child = threadId("transfer-source-child");
    const rootRun = makeRun(root, "transfer-source-root-run", null, 10, 20);
    const delegatedRun = makeRun(parent, "transfer-source-delegated-run", null, 50, 60, {
      delegatedTaskId: taskId("transfer-source-root-task"),
    });
    const manualRun = makeRun(parent, "transfer-source-manual-run", null, 70, 80);
    const firstChildRun = makeRun(child, "transfer-source-first-child", "child-provider", 100);
    const secondChildRun = makeRun(child, "transfer-source-second-child", "child-provider", 200);
    const reader = makeReader(
      new Map([
        [
          root,
          {
            runs: [rootRun],
            subagents: [makeTask(root, "transfer-source-root-task", rootRun.id, parent)],
          },
        ],
        [
          parent,
          {
            runs: [delegatedRun, manualRun],
            subagents: [
              makeTask(parent, "transfer-source-delegated-task", delegatedRun.id, child),
              makeTask(parent, "transfer-source-manual-task", manualRun.id, child),
            ],
            contextTransfers: [
              makeTransfer(parent, child, firstChildRun.id, delegatedRun.id),
              makeTransfer(parent, child, secondChildRun.id, manualRun.id),
              makeTransfer(parent, child, secondChildRun.id),
            ],
          },
        ],
        [
          child,
          {
            runs: [firstChildRun, secondChildRun],
            providerThreads: [makeProviderThread("child-provider", "child-session")],
          },
        ],
      ]),
    );

    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "child-session": [{ startMs: 100, endMs: 200 }] }, { threads: 3 });
  }),
);

it.effect("infers a legacy child task run from an untagged spawn transfer", () =>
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
    expectScope(
      scope,
      { "transfer-session": [{ startMs: 100, endMs: null }] },
      { threads: 2, inferredTasks: 1 },
    );
  }),
);

it.effect(
  "does not infer an untagged spawn transfer when the target run is tagged to another parent run",
  () =>
    Effect.gen(function* () {
      const root = threadId("untagged-other-parent-root");
      const parent = threadId("untagged-other-parent-parent");
      const child = threadId("untagged-other-parent-child");
      const rootRun = makeRun(root, "untagged-other-parent-root-run", null, 10, 20);
      const inScopeParentRun = makeRun(parent, "untagged-other-parent-in-scope", null, 30, 40, {
        delegatedTaskId: taskId("untagged-other-parent-root-task"),
      });
      const otherParentRun = makeRun(parent, "untagged-other-parent-other", null, 50, 60);
      const targetRun = makeRun(
        child,
        "untagged-other-parent-target",
        "untagged-other-provider",
        100,
      );
      const reader = makeReader(
        new Map([
          [
            root,
            {
              runs: [rootRun],
              subagents: [makeTask(root, "untagged-other-parent-root-task", rootRun.id, parent)],
            },
          ],
          [
            parent,
            {
              runs: [inScopeParentRun, otherParentRun],
              subagents: [
                makeTask(parent, "untagged-other-parent-task", inScopeParentRun.id, child),
              ],
              contextTransfers: [
                makeTransfer(parent, child, targetRun.id),
                makeTransfer(parent, child, targetRun.id, otherParentRun.id),
              ],
            },
          ],
          [
            child,
            {
              runs: [targetRun],
              providerThreads: [
                makeProviderThread("untagged-other-provider", "untagged-other-session"),
              ],
            },
          ],
        ]),
      );

      const scope = yield* resolveThreadUsageScope(reader, root);
      expectScope(scope, {}, { threads: 2 });
      expect(scope.inferredTasks).toBe(0);
    }),
);

it.effect(
  "does not infer an untagged spawn transfer when the target run is tagged to another parent thread",
  () =>
    Effect.gen(function* () {
      const root = threadId("untagged-foreign-parent-root");
      const parent = threadId("untagged-foreign-parent-parent");
      const foreignParent = threadId("untagged-foreign-parent-other");
      const child = threadId("untagged-foreign-parent-child");
      const rootRun = makeRun(root, "untagged-foreign-parent-root-run", null, 10, 20);
      const inScopeParentRun = makeRun(parent, "untagged-foreign-parent-in-scope", null, 30, 40, {
        delegatedTaskId: taskId("untagged-foreign-parent-root-task"),
      });
      const foreignParentRun = makeRun(
        foreignParent,
        "untagged-foreign-parent-other-run",
        null,
        50,
        60,
      );
      const targetRun = makeRun(
        child,
        "untagged-foreign-parent-target",
        "untagged-foreign-provider",
        100,
      );
      const reader = makeReader(
        new Map([
          [
            root,
            {
              runs: [rootRun],
              subagents: [makeTask(root, "untagged-foreign-parent-root-task", rootRun.id, parent)],
            },
          ],
          [
            parent,
            {
              runs: [inScopeParentRun],
              subagents: [
                makeTask(parent, "untagged-foreign-parent-task", inScopeParentRun.id, child),
              ],
              contextTransfers: [makeTransfer(parent, child, targetRun.id)],
            },
          ],
          [
            foreignParent,
            {
              runs: [foreignParentRun],
              contextTransfers: [
                makeTransfer(foreignParent, child, targetRun.id, foreignParentRun.id),
              ],
            },
          ],
          [
            child,
            {
              runs: [targetRun],
              providerThreads: [
                makeProviderThread("untagged-foreign-provider", "untagged-foreign-session"),
              ],
            },
          ],
        ]),
      );

      const scope = yield* resolveThreadUsageScope(reader, root);
      expectScope(scope, {}, { threads: 2 });
      expect(scope.inferredTasks).toBe(0);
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

it.effect("attributes a same-millisecond send and usage boundary to the later manual run", () =>
  Effect.gen(function* () {
    const root = threadId("tie-root");
    const child = threadId("tie-child");
    const target = threadId("tie-target");
    const targetMessage = messageId("tie-message");
    const task = taskId("tie-task");
    const parentRun = makeRun(root, "tie-parent", null, 10, 20);
    const manualRun = makeRun(child, "tie-manual-run", "tie-provider", 100, null, { ordinal: 2 });
    const taskRun = makeRun(child, "tie-task-run", "tie-provider", 100, 100, {
      delegatedTaskId: task,
      ordinal: 1,
    });
    const targetRun = makeRun(target, "tie-target-run", null, 110, null, {
      userMessageId: targetMessage,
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
        [target, { runs: [targetRun] }],
      ]),
      new Map([[child, [{ threadId: target, messageId: targetMessage, createdAt: at(100) }]]]),
    );
    const scope = yield* resolveThreadUsageScope(reader, root);
    expectScope(scope, { "tie-session": [{ startMs: 100, endMs: 100 }] }, { threads: 2 });
  }),
);
