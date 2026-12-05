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
  isRestartNoteContinuation,
  pendingRestartCancelledBackgroundWork,
  pendingStoppedDelegatedTasks,
  restartContinuationNote,
  stoppedDelegatedTasksNote,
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

it("preserves unrelated earlier lost background work when a restart-note continuation completes", () => {
  const earlierWork = [{ kind: "shell" as const, label: "pnpm dev" }];
  const cutWork = [{ kind: "subagent" as const, label: "Background subagent cut" }];
  const chainedWork = [{ kind: "subagent" as const, label: "Background subagent chained" }];
  const earlier = run(1, claudeThread, { restartCancelledBackgroundWork: earlierWork });
  const cut = run(2, claudeThread, {
    status: "cancelled",
    restartCancelledBackgroundWork: cutWork,
  });
  const cutTurn = { ...turnFor(cut), status: "cancelled" as const };
  const continuation = run(3, claudeThread, { restartContinuationOfRunId: cut.id });
  const later = run(5, claudeThread);
  const pending = (
    runs: ReadonlyArray<OrchestrationV2Run>,
    providerTurns: ReadonlyArray<{
      runAttemptId: OrchestrationV2Run["activeAttemptId"];
      providerThreadId: ProviderThreadId;
      status: "completed" | "cancelled";
    }>,
    target = later,
    compactionMessageIds: ReadonlySet<string> = new Set(),
  ) =>
    pendingRestartCancelledBackgroundWork({
      runs,
      providerTurns,
      compactionMessageIds: () => compactionMessageIds,
      run: target,
      attempts: runs.map((source) => ({ id: source.activeAttemptId!, runId: source.id })),
    });

  // A completed continuation delivers its own chain (cut) without suppressing earlier work.
  assert.deepEqual(
    pending(
      [earlier, cut, continuation, later],
      [turnFor(earlier), cutTurn, turnFor(continuation)],
    ),
    earlierWork,
  );
  // A completed slash-command run defers earlier work, so its continuation still preserves it.
  const completedCut = { ...cut, status: "completed" as const };
  assert.deepEqual(
    pending(
      [earlier, completedCut, continuation, later],
      [turnFor(earlier), turnFor(completedCut), turnFor(continuation)],
      later,
      new Set([completedCut.userMessageId]),
    ),
    earlierWork,
  );
  // A completed regular run already delivered earlier work; its continuation leaves nothing pending.
  assert.deepEqual(
    pending(
      [earlier, completedCut, continuation, later],
      [turnFor(earlier), turnFor(completedCut), turnFor(continuation)],
    ),
    [],
  );
  // Rolling back the continuation leaves both sources undelivered.
  assert.deepEqual(
    pending(
      [earlier, cut, { ...continuation, status: "rolled_back" }, later],
      [turnFor(earlier), cutTurn, turnFor(continuation)],
    ),
    [...earlierWork, ...cutWork],
  );
  // A chained continuation over an uncompleted continuation delivers both links, preserving earlier.
  const cancelledContinuation = {
    ...continuation,
    status: "cancelled" as const,
    restartCancelledBackgroundWork: chainedWork,
  };
  const chained = run(4, claudeThread, { restartContinuationOfRunId: cancelledContinuation.id });
  assert.deepEqual(
    pending(
      [earlier, cut, cancelledContinuation, chained, later],
      [
        turnFor(earlier),
        cutTurn,
        { ...turnFor(cancelledContinuation), status: "cancelled" as const },
        turnFor(chained),
      ],
    ),
    earlierWork,
  );
  // Two consecutive completed continuations each deliver their own link, preserving earlier.
  const completedWithWork = { ...continuation, restartCancelledBackgroundWork: chainedWork };
  assert.deepEqual(
    pending(
      [earlier, cut, completedWithWork, chained, later],
      [turnFor(earlier), cutTurn, turnFor(completedWithWork), turnFor(chained)],
    ),
    earlierWork,
  );
  // A completed non-note continuation (no lost work in its chain) also preserves earlier work.
  const cutWithoutWork = { ...cut, restartCancelledBackgroundWork: [] };
  assert.deepEqual(
    pending(
      [earlier, cutWithoutWork, continuation, later],
      [turnFor(earlier), cutTurn, turnFor(continuation)],
    ),
    earlierWork,
  );
  // A regular prompted turn still marks all earlier sources delivered.
  const afterLater = run(6, claudeThread);
  assert.deepEqual(
    pending(
      [earlier, cut, continuation, later, afterLater],
      [turnFor(earlier), cutTurn, turnFor(continuation), turnFor(later)],
      afterLater,
    ),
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
  // Rolling back the turn that delivered the note must not suppress re-delivery.
  assert.deepEqual(
    pending([spawning, run(3, claudeThread, { requestedAt: at(2), status: "rolled_back" })]),
    [stopped],
  );
  // Rolling back the stopped turn itself must not inject a stale note.
  assert.deepEqual(pending([{ ...spawning, status: "rolled_back" }]), []);
});
