import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  isAwaitedWork,
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  pendingStoppedDelegatedTasks,
  restartContinuationNote,
  stoppedDelegatedTasksNote,
  mergeRestartCancelledBackgroundWork,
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
  const pending = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    providerThreadId = claudeThread,
    slashMessageIds: ReadonlySet<string> = new Set(),
    droppedRunId?: RunId,
    promptMessageIds?: ReadonlyMap<RunId, MessageId>,
  ) =>
    pendingStoppedDelegatedTasks({
      providerThreadId,
      runs,
      providerTurns: runs.map((source) =>
        source.id === droppedRunId ? { ...turnFor(source), promptDropped: true } : turnFor(source),
      ),
      attempts: runs.map((source) => ({
        id: source.activeAttemptId!,
        runId: source.id,
        attemptOrdinal: 1,
        reason: "initial",
        promptMessageId: promptMessageIds?.get(source.id),
      })),
      subagents,
      compactionMessageIds: slashMessageIds,
    });

  assert.deepEqual(pending([spawning]), [stopped]);
  // A /clear turn starts a fresh provider thread that never saw the stopped tasks.
  assert.deepEqual(pending([spawning], codexThread), []);
  assert.equal(stoppedDelegatedTasksNote([stopped]).split("\n")[1], "- Build A (task stopped)");
  // Requested while the task was still settling, so its turn start could not see it.
  const racing = run(2, claudeThread, { requestedAt: at(0), startedAt: at(2) });
  assert.deepEqual(pending([spawning, racing]), [stopped]);
  assert.deepEqual(pending([spawning, racing, run(3, claudeThread, { requestedAt: at(2) })]), []);
  const rolledBack = run(3, claudeThread, { requestedAt: at(2), status: "rolled_back" });
  assert.deepEqual(pending([spawning, racing, rolledBack]), [stopped]);
  const slash = run(4, claudeThread, { requestedAt: at(2) });
  const resumedSlash = run(5, claudeThread, {
    requestedAt: at(3),
    manualContinuationOfRunId: slash.id,
  });
  assert.deepEqual(
    pending(
      [spawning, slash, resumedSlash],
      claudeThread,
      new Set([slash.userMessageId]),
      slash.id,
    ),
    [stopped],
  );
  assert.deepEqual(
    pending(
      [spawning, slash, resumedSlash],
      claudeThread,
      new Set([slash.userMessageId]),
      undefined,
      new Map([[resumedSlash.id, slash.userMessageId]]),
    ),
    [stopped],
    "the persisted prompt decides whether the note was sent",
  );
  assert.deepEqual(
    pending(
      [spawning, slash, resumedSlash],
      claudeThread,
      new Set([slash.userMessageId]),
      slash.id,
      new Map([[resumedSlash.id, resumedSlash.userMessageId]]),
    ),
    [],
    "a persisted ordinary prompt counts even when the original command was dropped",
  );
  // A fresh-context turn on another provider thread never carried the note.
  assert.deepEqual(pending([spawning, run(3, codexThread, { requestedAt: at(2) })]), [stopped]);
});

// regression: #45603 turn start scanned every attempt for every run after a Stop
it("reads each attempt once when looking for stopped delegated tasks", () => {
  const runs = Array.from({ length: 200 }, (_, index) =>
    run(index + 1, claudeThread, {
      requestedAt: DateTime.makeUnsafe(1_700_000_000_000 + index),
      ...(index === 0
        ? { delegatedCompletion: { disposition: "stopped", nextGeneration: 1, delivery: null } }
        : {}),
    }),
  );
  let runIdReads = 0;
  const attempts = runs.map((source) => ({
    id: source.activeAttemptId!,
    attemptOrdinal: 1,
    reason: "initial" as const,
    get runId() {
      runIdReads += 1;
      return source.id;
    },
  }));
  pendingStoppedDelegatedTasks({
    providerThreadId: claudeThread,
    runs,
    providerTurns: runs.map(turnFor),
    attempts,
    subagents: [
      {
        id: NodeId.make("stopped"),
        runId: runs[0]!.id,
        origin: "app_owned",
        status: "interrupted",
        completionDelivery: { state: "disposed", observedByRunId: null },
        completedAt: DateTime.makeUnsafe(1_700_000_000_000),
      } as OrchestrationV2Subagent,
    ],
    compactionMessageIds: new Set(),
  });
  assert.isAtMost(runIdReads, attempts.length);
});
