import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  TurnItemId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  delegatedDeliveryFailedBeforePrompt,
  delegatedDeliveryStartRetry,
  isAwaitedWork,
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  pendingStoppedDelegatedTasks,
  pendingStoppedPullRequestWatches,
  previousTurnInterruptedOnFailure,
  restartContinuationNote,
  stoppedDelegatedTasksNote,
  mergeRestartCancelledBackgroundWork,
  stoppedPullRequestWatchesNote,
} from "./RestartBackgroundNote.ts";

const claudeThread = ProviderThreadId.make("provider-thread:claude");
const codexThread = ProviderThreadId.make("provider-thread:codex");
const lost = [{ kind: "subagent" as const, label: "Background subagent test" }];

function run(
  ordinal: number,
  providerThreadId: ProviderThreadId,
  extra: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run {
  return {
    id: RunId.make(`run:${ordinal}`),
    ordinal,
    providerThreadId,
    userMessageId: MessageId.make(`message:${ordinal}`),
    activeAttemptId: RunAttemptId.make(`attempt:${ordinal}`),
    status: "completed",
    ...extra,
  } as OrchestrationV2Run;
}

const turnFor = (source: OrchestrationV2Run) => ({
  runAttemptId: source.activeAttemptId,
  providerThreadId: source.providerThreadId!,
  status: "completed" as const,
});

it("keeps the note for the provider thread that lost the work across a provider switch", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const onCodex = run(2, codexThread);
  const backOnClaude = run(3, claudeThread);
  const pending = (target: OrchestrationV2Run, runs: ReadonlyArray<OrchestrationV2Run>) =>
    pendingRestartCancelledBackgroundWork({
      runs,
      providerTurns: runs.filter((source) => source.id !== target.id).map(turnFor),
      compactionMessageIds: () => new Set(),
      run: target,
      attempts: [{ id: target.activeAttemptId!, runId: target.id }],
    });

  assert.deepEqual(pending(onCodex, [root, onCodex]), []);
  assert.deepEqual(pending(backOnClaude, [root, onCodex, backOnClaude]), lost);
  const later = run(4, claudeThread);
  assert.deepEqual(pending(later, [root, onCodex, backOnClaude, later]), []);
});

it("delivers a resumed queued run's note even after a higher-ordinal run", () => {
  const ranFirst = run(3, claudeThread, {
    completedAt: DateTime.makeUnsafe("2026-10-03T10:00:00.000Z"),
  });
  const resumed = run(2, claudeThread, {
    completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00.000Z"),
    restartCancelledBackgroundWork: lost,
  });
  const next = run(4, claudeThread);
  const runs = [resumed, ranFirst, next];
  assert.deepEqual(
    pendingRestartCancelledBackgroundWork({
      runs,
      providerTurns: [resumed, ranFirst].map(turnFor),
      compactionMessageIds: () => new Set(),
      run: next,
      attempts: [{ id: next.activeAttemptId!, runId: next.id }],
    }),
    lost,
  );
});

// regression: #19750 wake threads whose subagents' background work a restart cut
it("names a lost subagent by the id the agent resumes it with", () => {
  const ownShell = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    description: "sleep 150",
    parentTaskId: "agent-1",
  });
  assert.deepEqual(ownShell, {
    kind: "subagent",
    label: "sleep 150 (subagent agent-1)",
    id: "agent-1",
  });
  assert.isTrue(isAwaitedWork(ownShell));
  const long = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    description: "d".repeat(400),
    parentTaskId: "agent-1",
  }).label;
  assert.lengthOf(long, 160);
  assert.isTrue(long.endsWith("(subagent agent-1)"));
  const longId = cancelledRosterTaskWork({
    kind: "command",
    taskId: "shell-1",
    parentTaskId: "a".repeat(400),
  }).label;
  assert.lengthOf(longId, 160);
  assert.isTrue(
    cancelledRosterTaskWork({
      kind: "command",
      taskId: "shell-1",
      description: `${"d".repeat(158)}🚀 deploy`,
    }).label.isWellFormed(),
  );
  assert.isFalse(isAwaitedWork(cancelledRosterTaskWork({ kind: "command", taskId: "shell-2" })));
  assert.isTrue(
    isAwaitedWork(cancelledRosterTaskWork({ kind: "command", taskId: "tests", awaited: true })),
  );
  assert.isFalse(isAwaitedWork(cancelledRosterTaskWork({ kind: "monitor", taskId: "watchdog" })));
  assert.isTrue(
    isAwaitedWork(cancelledRosterTaskWork({ kind: "monitor", taskId: "ci", awaited: true })),
  );
  const codexCommand = { id: "item-2", type: "command_execution", input: "sleep 180" };
  assert.isFalse(isAwaitedWork(cancelledTurnItemWork(codexCommand as never)!));
  assert.isTrue(
    isAwaitedWork(cancelledTurnItemWork({ ...codexCommand, completionWake: "always" } as never)!),
  );
  assert.equal(
    cancelledTurnItemWork({
      id: "item-1",
      type: "subagent",
      origin: "provider_native",
      title: "Review",
      nativeItemRef: { driver: "claudeAgent", nativeId: "agent-1", strength: "strong" },
    } as never)?.label,
    "Review (id agent-1; resume it with SendMessage to 'agent-1')",
  );
  assert.equal(
    cancelledTurnItemWork(
      {
        id: "item-2",
        type: "subagent",
        origin: "provider_native",
        title: "Audit",
        nativeItemRef: { driver: "codex", nativeId: "call_1:agent", strength: "strong" },
      } as never,
      "agent-thread",
    )?.label,
    "Audit (id agent-thread)",
  );
  assert.equal(
    cancelledTurnItemWork({
      id: "item-3",
      type: "subagent",
      origin: "provider_native",
      title: "Lost",
      nativeItemRef: { driver: "claudeAgent", nativeId: null, strength: "strong" },
    } as never)?.label,
    "Lost",
  );
});

it("keeps separate cancelled tasks that share a kind and label", () => {
  const first = { kind: "shell" as const, label: "sleep 20", id: "item-1" };
  const second = { kind: "shell" as const, label: "sleep 20", id: "item-2" };
  const merged = mergeRestartCancelledBackgroundWork([first], [second, first]);
  assert.deepEqual(merged, [first, second]);
  const legacy = { kind: "shell" as const, label: "sleep 20" };
  assert.lengthOf(mergeRestartCancelledBackgroundWork([legacy], [legacy]), 1);
});

it("does not repeat the note when a steer restarts the run on a new attempt", () => {
  const root = run(1, claudeThread, { restartCancelledBackgroundWork: lost });
  const steered = run(2, claudeThread, {
    activeAttemptId: RunAttemptId.make("attempt:2b"),
  });
  const firstAttempt = RunAttemptId.make("attempt:2a");
  const pending = (runAttemptIds: ReadonlyArray<RunAttemptId>, delivered: boolean) =>
    pendingRestartCancelledBackgroundWork({
      runs: [root, steered],
      providerTurns: [
        turnFor(root),
        ...(delivered
          ? [
              {
                runAttemptId: firstAttempt,
                providerThreadId: claudeThread,
                status: "completed" as const,
              },
            ]
          : []),
      ],
      compactionMessageIds: () => new Set(),
      run: steered,
      attempts: runAttemptIds.map((id) => ({ id, runId: steered.id })),
    });

  assert.deepEqual(pending([firstAttempt, RunAttemptId.make("attempt:2b")], true), []);
  assert.deepEqual(pending([firstAttempt, RunAttemptId.make("attempt:2b")], false), lost);
});

it("lists each native child once across unfinished restarts, including pre-upgrade runs", () => {
  const shell = { kind: "shell" as const, id: "resume:codex:child-a", label: "build" };
  const runs: OrchestrationV2Run[] = [];
  for (let ordinal = 1; ordinal <= 6; ordinal++) {
    const children = ["child-a", "child-b", "child-c"].map((resumeId) => {
      if (ordinal <= 2) {
        return {
          kind: "subagent" as const,
          id: `turn-item:provider:codex:native-item:call_${ordinal}%3A${resumeId}`,
          label: `Audit (id ${resumeId})`,
        };
      }
      return cancelledTurnItemWork(
        {
          type: "subagent",
          origin: "provider_native",
          driver: ProviderDriverKind.make("codex"),
          id: TurnItemId.make(`item:${ordinal}:${resumeId}`),
          title: "Resume audit",
        } as OrchestrationV2TurnItem,
        resumeId,
      )!;
    });
    runs.push(
      run(ordinal, codexThread, {
        status: "cancelled",
        restartContinuationOfRunId: runs.at(-1)?.id,
        restartCancelledBackgroundWork: ordinal === 6 ? [...children, shell] : children,
      }),
    );
  }
  const { work } = restartContinuationNote(runs.at(-1)!, runs, [], []);
  assert.deepEqual(work, [...runs[0]!.restartCancelledBackgroundWork!, shell]);
});

it("counts a prompted mid-turn or chained continuation as delivering the note", () => {
  const cut = run(1, claudeThread, { status: "cancelled", restartCancelledBackgroundWork: lost });
  const cutTurn = { ...turnFor(cut), status: "cancelled" as const };
  const continuation = run(2, claudeThread, { restartContinuationOfRunId: cut.id });
  assert.isTrue(isRestartNoteContinuation(continuation, [cut, continuation], [cutTurn], []));
  assert.isFalse(
    isRestartNoteContinuation(
      continuation,
      [{ ...cut, restartCancelledBackgroundWork: [] }, continuation],
      [cutTurn],
      [],
    ),
  );
  const later = run(3, claudeThread);
  const pending = (delivered: boolean) =>
    pendingRestartCancelledBackgroundWork({
      runs: [cut, continuation, later],
      providerTurns: [cutTurn, ...(delivered ? [turnFor(continuation)] : [])],
      compactionMessageIds: () => new Set(),
      run: later,
      attempts: [{ id: later.activeAttemptId!, runId: later.id }],
    });
  assert.deepEqual(pending(true), []);
  assert.deepEqual(pending(false), lost);

  const unstarted = { ...continuation, status: "cancelled" as const };
  const chained = run(3, claudeThread, { restartContinuationOfRunId: unstarted.id });
  assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], [cutTurn], []), {
    work: lost,
    settled: false,
  });
  assert.isTrue(isRestartNoteContinuation(chained, [cut, unstarted, chained], [cutTurn], []));
  for (const status of ["running", "cancelled"] as const) {
    const turns = [cutTurn, { ...turnFor(unstarted), status }];
    assert.deepEqual(restartContinuationNote(unstarted, [cut, unstarted], turns, []), {
      work: lost,
      settled: false,
    });
    assert.deepEqual(
      pendingRestartCancelledBackgroundWork({
        runs: [cut, unstarted, later],
        providerTurns: turns,
        compactionMessageIds: () => new Set(),
        run: later,
        attempts: [{ id: later.activeAttemptId!, runId: later.id }],
      }),
      lost,
    );
  }

  const steered = { ...unstarted, activeAttemptId: RunAttemptId.make("attempt:replacement") };
  const attempts = [{ id: unstarted.activeAttemptId!, runId: steered.id }];
  const turns = [
    cutTurn,
    turnFor(unstarted),
    { ...turnFor(steered), status: "cancelled" as const },
  ];
  assert.deepEqual(restartContinuationNote(steered, [cut, steered], turns, attempts).work, []);
  assert.isFalse(isRestartNoteContinuation(chained, [cut, steered, chained], turns, attempts));
  assert.deepEqual(
    pendingRestartCancelledBackgroundWork({
      runs: [cut, steered, later],
      providerTurns: turns,
      compactionMessageIds: () => new Set(),
      run: later,
      attempts,
    }),
    [],
  );
});

// regression: #34401 Stop interrupted a parent's delegated tasks without telling its agent
it("tells the next completed turn about delegated tasks its Stop interrupted, once", () => {
  const at = (minute: number) => DateTime.makeUnsafe(`2026-10-03T10:0${minute}:00.000Z`);
  const spawning = run(1, claudeThread, {
    requestedAt: at(0),
    delegatedCompletion: { disposition: "stopped", nextGeneration: 1, delivery: null },
  });
  const task = (id: string, extra: Partial<OrchestrationV2Subagent> = {}) =>
    ({
      id: NodeId.make(id),
      runId: spawning.id,
      origin: "app_owned",
      prompt: `Run ${id}.`,
      title: null,
      status: "interrupted",
      completionDelivery: { state: "disposed", observedByRunId: null },
      completedAt: at(1),
      ...extra,
    }) as OrchestrationV2Subagent;
  const stopped = task("stopped", { title: "Build A" });
  const subagents = [
    stopped,
    task("cancelled", { cancelledRunId: RunId.make("run:child") }),
    task("finished", { status: "completed" }),
    task("delivered", { completionDelivery: { state: "delivered", observedByRunId: null } }),
  ];
  const pending = (runs: ReadonlyArray<OrchestrationV2Run>, providerThreadId = claudeThread) =>
    pendingStoppedDelegatedTasks({
      providerThreadId,
      runs,
      providerTurns: runs.map(turnFor),
      attempts: runs.map((source) => ({ id: source.activeAttemptId!, runId: source.id })),
      subagents,
      compactionMessageIds: new Set(),
    });

  assert.deepEqual(pending([spawning]), [stopped]);
  // A /clear turn starts a fresh provider thread that never saw the stopped tasks.
  assert.deepEqual(pending([spawning], codexThread), []);
  assert.equal(stoppedDelegatedTasksNote([stopped]).split("\n")[1], "- Build A (task stopped)");
  // Requested while the task was still settling, so its turn start could not see it.
  const racing = run(2, claudeThread, { requestedAt: at(0), startedAt: at(2) });
  assert.deepEqual(pending([spawning, racing]), [stopped]);
  assert.deepEqual(pending([spawning, racing, run(3, claudeThread, { requestedAt: at(2) })]), []);
  // A fresh-context turn on another provider thread never carried the note.
  assert.deepEqual(pending([spawning, run(3, codexThread, { requestedAt: at(2) })]), [stopped]);
});

it("tells the next completed turn about pull request watches Stop ended, once", () => {
  const at = (minute: number) => DateTime.makeUnsafe(`2026-10-03T10:0${minute}:00.000Z`);
  const iso = (minute: number) => DateTime.formatIso(at(minute));
  const watch = (extra: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
    startedAt: iso(0),
    headSha: "abc123",
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: iso(0),
    remarkIds: [],
    conflicting: false,
    wakes: 0,
    ...extra,
  });
  const pr = (
    number: number,
    extra: Partial<ThreadPullRequestLink> = {},
  ): ThreadPullRequestLink => ({
    host: "github.com",
    repository: "acme/app",
    number,
    url: `https://github.com/acme/app/pull/${number}`,
    source: "created",
    linkedAt: iso(0),
    snapshot: null,
    stack: null,
    ...extra,
  });
  const stopped = pr(147, { endedWatch: watch({ stoppedAt: iso(1) }) });
  const pullRequests = [
    stopped,
    pr(148, { endedWatch: watch() }),
    pr(149, { watch: watch(), endedWatch: watch({ stoppedAt: iso(1) }) }),
    pr(150, {
      endedWatch: watch({ stoppedAt: iso(1) }),
      snapshot: {
        state: "merged",
        title: "Merged",
        headBranch: "feat/a",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: iso(1),
      },
    }),
    pr(151, { source: "stack-dismissed", endedWatch: watch({ stoppedAt: iso(1) }) }),
  ];
  const initial = run(1, claudeThread, { requestedAt: at(0) });
  const pending = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    providerThreadId = claudeThread,
    compactionMessageIds: ReadonlySet<string> = new Set(),
  ) =>
    pendingStoppedPullRequestWatches({
      providerThreadId,
      runs,
      providerTurns: runs.map(turnFor),
      attempts: runs.map((source) => ({ id: source.activeAttemptId!, runId: source.id })),
      pullRequests,
      compactionMessageIds,
    });

  assert.deepEqual(pending([initial]), [stopped]);
  assert.equal(
    stoppedPullRequestWatchesNote([stopped]).split("\n")[1],
    "- #147 (https://github.com/acme/app/pull/147)",
  );
  // A /clear turn starts a fresh provider thread after Stop and never saw the old watch.
  assert.deepEqual(
    pending([initial, run(2, codexThread, { requestedAt: at(2) })], codexThread),
    [],
  );
  // A compaction turn after Stop does not count as telling the agent.
  const compact = run(2, claudeThread, { requestedAt: at(2) });
  assert.deepEqual(pending([initial, compact], claudeThread, new Set([compact.userMessageId])), [
    stopped,
  ]);
  assert.deepEqual(pending([initial, run(2, claudeThread, { requestedAt: at(2) })]), []);
  // Rolling back the only pre-stop run leaves no conversation that knew about the watch.
  assert.deepEqual(pending([{ ...initial, status: "rolled_back" }]), []);
});

it("tells the next turn only after a failed run whose turn T3 interrupted", () => {
  const at = (seconds: number) => DateTime.makeUnsafe(seconds * 1000);
  const started = (ordinal: number, extra: Partial<OrchestrationV2Run> = {}) =>
    run(ordinal, claudeThread, {
      startedAt: at(ordinal),
      completedAt: at(ordinal + 0.5),
      ...extra,
    });
  const turn = (source: OrchestrationV2Run, status: "interrupted" | "failed") => ({
    runAttemptId: source.activeAttemptId!,
    ordinal: source.ordinal,
    status,
  });
  const failed = started(1, { status: "failed" });
  const next = run(2, claudeThread, { status: "starting", startedAt: at(2), completedAt: null });
  const told = (runs: ReadonlyArray<OrchestrationV2Run>, status: "interrupted" | "failed") =>
    previousTurnInterruptedOnFailure({
      run: runs.at(-1)!,
      runs,
      providerTurns: runs.filter((source) => source.id === failed.id).map((s) => turn(s, status)),
    });

  assert.isTrue(told([failed, next], "interrupted"));
  // The provider failed the turn itself, so nothing was presented as the user's.
  assert.isFalse(told([failed, next], "failed"));
  // A user Stop interrupts the run, not fails it.
  assert.isFalse(
    previousTurnInterruptedOnFailure({
      run: next,
      runs: [started(1, { status: "interrupted" }), next],
      providerTurns: [turn(failed, "interrupted")],
    }),
  );
  const later = run(3, claudeThread, { status: "starting", startedAt: at(3), completedAt: null });
  assert.isFalse(told([failed, started(2), later], "interrupted"));
});

it("computes per-task bounded backoff for delegated completion wakes that fail before prompt delivery", () => {
  const parent = run(1, codexThread);
  const taskA = NodeId.make("node:delegated-task:a");
  const taskB = NodeId.make("node:delegated-task:b");
  const taskC = NodeId.make("node:delegated-task:c");
  const deliveryRun = (ordinal: number, status: "failed" | "interrupted" = "failed") =>
    run(ordinal, codexThread, {
      status,
      rootNodeId: null,
      startedAt: DateTime.makeUnsafe(ordinal * 1_000),
      completedAt: DateTime.makeUnsafe(ordinal * 1_000),
    });
  const deliveryMessage = (
    ordinal: number,
    generation: number,
    taskIds: ReadonlyArray<NodeId>,
  ) => ({
    id: MessageId.make(`message:${ordinal}`),
    delegatedCompletion: { parentRunId: parent.id, generation, taskIds },
  });
  const errorItem = (
    runId: RunId,
    failureClass: "provider_error" | "usage_limit" | "permission_error" | "validation_error",
  ) =>
    ({
      id: TurnItemId.make(`item:err:${runId}`),
      runId,
      nodeId: null,
      ordinal: 1,
      status: "failed",
      updatedAt: DateTime.makeUnsafe(1_000),
      type: "error",
      failure: { class: failureClass, message: failureClass },
    }) as unknown as OrchestrationV2TurnItem;

  const attempt1 = deliveryRun(2);
  const attempt2 = deliveryRun(3);
  const attempt3 = deliveryRun(4);
  const messages = [
    deliveryMessage(2, 1, [taskA]),
    deliveryMessage(3, 2, [taskA]),
    deliveryMessage(4, 3, [taskA]),
  ];

  // Prompt never accepted -> 5s, 30s, then stop.
  assert.isTrue(delegatedDeliveryFailedBeforePrompt(attempt1, []));
  assert.deepEqual(
    delegatedDeliveryStartRetry(attempt1, parent.id, [taskA], {
      runs: [parent, attempt1],
      messages,
      providerTurns: [],
      turnItems: [errorItem(attempt1.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskA]), delayMs: 5_000 },
  );
  assert.deepEqual(
    delegatedDeliveryStartRetry(attempt2, parent.id, [taskA], {
      runs: [parent, attempt1, attempt2],
      messages,
      providerTurns: [{ runAttemptId: attempt2.activeAttemptId, promptDropped: true }],
      turnItems: [errorItem(attempt2.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskA]), delayMs: 30_000 },
  );
  assert.isUndefined(
    delegatedDeliveryStartRetry(attempt3, parent.id, [taskA], {
      runs: [parent, attempt1, attempt2, attempt3],
      messages,
      providerTurns: [],
      turnItems: [errorItem(attempt3.id, "provider_error")],
    }),
  );

  // Interrupted turns only retry when the provider explicitly reported promptDropped.
  const interruptedRun = deliveryRun(2, "interrupted");
  assert.isFalse(delegatedDeliveryFailedBeforePrompt(interruptedRun, []));
  assert.isFalse(
    delegatedDeliveryFailedBeforePrompt(interruptedRun, [
      { runAttemptId: interruptedRun.activeAttemptId },
    ]),
  );
  assert.isTrue(
    delegatedDeliveryFailedBeforePrompt(interruptedRun, [
      { runAttemptId: interruptedRun.activeAttemptId, promptDropped: true },
    ]),
  );
  assert.deepEqual(
    delegatedDeliveryStartRetry(interruptedRun, parent.id, [taskA], {
      runs: [parent, interruptedRun],
      messages,
      providerTurns: [{ runAttemptId: interruptedRun.activeAttemptId, promptDropped: true }],
      turnItems: [],
    }),
    { retryTaskIds: new Set([taskA]), delayMs: 5_000 },
  );

  // Delivered provider turn must not retry.
  assert.isFalse(
    delegatedDeliveryFailedBeforePrompt(attempt1, [{ runAttemptId: attempt1.activeAttemptId }]),
  );
  assert.isUndefined(
    delegatedDeliveryStartRetry(attempt1, parent.id, [taskA], {
      runs: [parent, attempt1],
      messages,
      providerTurns: [{ runAttemptId: attempt1.activeAttemptId }],
      turnItems: [],
    }),
  );

  // Non-retryable failure classes must not retry.
  for (const failureClass of ["usage_limit", "permission_error", "validation_error"] as const) {
    assert.isUndefined(
      delegatedDeliveryStartRetry(attempt1, parent.id, [taskA], {
        runs: [parent, attempt1],
        messages,
        providerTurns: [],
        turnItems: [errorItem(attempt1.id, failureClass)],
      }),
    );
  }

  // A sibling joining an exhausted task's batch keeps its own retry budget while the exhausted task stops.
  const sharedBatchAttempt = deliveryRun(4);
  assert.deepEqual(
    delegatedDeliveryStartRetry(sharedBatchAttempt, parent.id, [taskA, taskB], {
      runs: [parent, attempt1, attempt2, sharedBatchAttempt],
      messages: [
        deliveryMessage(2, 1, [taskA]),
        deliveryMessage(3, 2, [taskA]),
        deliveryMessage(4, 3, [taskA, taskB]),
      ],
      providerTurns: [],
      turnItems: [errorItem(sharedBatchAttempt.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskB]), delayMs: 5_000 },
  );

  // A batch mixing 1-failure and 2-failure tasks keeps both and uses the longer backoff.
  const mixedAttempt1 = deliveryRun(5);
  const mixedAttempt2 = deliveryRun(6);
  assert.deepEqual(
    delegatedDeliveryStartRetry(mixedAttempt2, parent.id, [taskB, taskC], {
      runs: [parent, mixedAttempt1, mixedAttempt2],
      messages: [deliveryMessage(5, 4, [taskC]), deliveryMessage(6, 5, [taskB, taskC])],
      providerTurns: [],
      turnItems: [errorItem(mixedAttempt2.id, "provider_error")],
    }),
    { retryTaskIds: new Set([taskB, taskC]), delayMs: 30_000 },
  );
});
