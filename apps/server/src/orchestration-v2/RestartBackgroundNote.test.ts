import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";

import {
  cancelledTurnItemWork,
  delegatedDeliveryFailedBeforePrompt,
  delegatedDeliveryStartRetry,
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  pendingStoppedDelegatedTasks,
  pendingStoppedPullRequestWatches,
  previousTurnInterruptedOnFailure,
  restartContinuationNote,
  stoppedDelegatedTasksNote,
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
    rootNodeId: NodeId.make(`node:root:${ordinal}`),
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

// regression: #69004 provider output can consume a note before the turn completes.
it("uses root provider activity as delivery without losing unconsumed restart notes", () => {
  const root = run(1, codexThread, { status: "cancelled", restartCancelledBackgroundWork: lost });
  const fresh = [{ kind: "shell" as const, label: "sleep 600" }];
  const resumed = run(2, codexThread, {
    status: "cancelled",
    restartContinuationOfRunId: root.id,
    restartCancelledBackgroundWork: fresh,
  });
  const later = run(3, codexThread);
  const resumedTurn = {
    ...turnFor(resumed),
    id: ProviderTurnId.make("turn:resumed"),
    nodeId: resumed.rootNodeId!,
    status: "cancelled" as const,
  };
  const activity = {
    type: "command_execution",
    providerTurnId: resumedTurn.id,
    nodeId: NodeId.make("node:command"),
    runId: resumed.id,
    startedAt: DateTime.makeUnsafe("2026-12-01T00:00:00Z"),
    status: "completed",
  } as OrchestrationV2TurnItem;
  const attempts = [
    { id: resumed.activeAttemptId!, runId: resumed.id, rootNodeId: resumed.rootNodeId! },
  ];
  const controls = [
    { name: "root command", item: activity, turn: resumedTurn, delivered: true },
    {
      name: "child provider turn",
      item: activity,
      turn: { ...resumedTurn, nodeId: NodeId.make("node:child") },
      delivered: false,
    },
    {
      name: "other turn",
      item: { ...activity, providerTurnId: ProviderTurnId.make("turn:old") },
      turn: resumedTurn,
      delivered: false,
    },
    {
      name: "unstarted item",
      item: { ...activity, startedAt: null },
      turn: resumedTurn,
      delivered: false,
    },
    {
      name: "server notice",
      item: { ...activity, type: "system_notice" },
      turn: resumedTurn,
      delivered: false,
    },
    {
      name: "empty output",
      item: { ...activity, type: "assistant_message", text: " " },
      turn: resumedTurn,
      delivered: false,
    },
    {
      name: "async output",
      item: {
        ...activity,
        type: "assistant_message",
        text: "background result",
        delivery: "async",
      },
      turn: resumedTurn,
      delivered: false,
    },
    {
      name: "assistant output",
      item: { ...activity, type: "assistant_message", text: "I stopped the server." },
      turn: resumedTurn,
      delivered: true,
    },
    {
      name: "dropped prompt",
      item: activity,
      turn: { ...resumedTurn, promptDropped: true as const },
      delivered: false,
    },
    {
      name: "deferred context",
      item: activity,
      turn: { ...resumedTurn, contextDeferred: true as const },
      delivered: false,
    },
    {
      name: "completed dropped prompt",
      item: activity,
      turn: { ...resumedTurn, status: "completed" as const, promptDropped: true as const },
      delivered: false,
    },
    {
      name: "completed deferred context",
      item: activity,
      turn: { ...resumedTurn, status: "completed" as const, contextDeferred: true as const },
      delivered: false,
    },
  ];
  for (const { name, item, turn, delivered } of controls) {
    const turns = [{ ...turnFor(root), status: "cancelled" as const }, turn];
    const items = [item as OrchestrationV2TurnItem];
    assert.deepEqual(
      restartContinuationNote(resumed, [root, resumed], turns, attempts, items).work,
      delivered ? fresh : [...lost, ...fresh],
      name,
    );
    assert.deepEqual(
      pendingRestartCancelledBackgroundWork({
        runs: [root, resumed, later],
        providerTurns: turns,
        attempts,
        turnItems: items,
        run: later,
        compactionMessageIds: () => new Set(),
      }),
      delivered ? fresh : [...lost, ...fresh],
      name,
    );
  }
  // A replacement attempt does not undo delivery by the earlier interrupted attempt.
  const steered = {
    ...resumed,
    activeAttemptId: RunAttemptId.make("attempt:replacement"),
    rootNodeId: NodeId.make("node:replacement"),
  };
  assert.deepEqual(
    restartContinuationNote(steered, [root, steered], [resumedTurn], attempts, [activity]).work,
    fresh,
  );
  // Compactions do not deliver the earlier note on a later ordinary prompt.
  assert.deepEqual(
    pendingRestartCancelledBackgroundWork({
      runs: [root, resumed, later],
      providerTurns: [resumedTurn],
      attempts,
      turnItems: [activity],
      run: later,
      compactionMessageIds: () => new Set([resumed.userMessageId]),
    }),
    [...lost, ...fresh],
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
  // Rolling back the turn that delivered the note must not suppress re-delivery.
  assert.deepEqual(
    pending([spawning, run(3, claudeThread, { requestedAt: at(2), status: "rolled_back" })]),
    [stopped],
  );
  // Rolling back the stopped turn itself must not inject a stale note.
  assert.deepEqual(pending([{ ...spawning, status: "rolled_back" }]), []);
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
