import type {
  ThreadId,
  WorktreeSetupSnapshot,
  WorktreeSetupStage,
  WorktreeSetupStageId,
  WorktreeSetupStageStatus,
  WorktreeSetupSubscribeInput,
} from "@t3tools/contracts";
import {
  pendingWorktreeSetupStage,
  WORKTREE_SETUP_DETAIL_MAX_LENGTH,
  WORKTREE_SETUP_ERROR_MAX_LENGTH,
  WORKTREE_SETUP_STAGE_ORDER,
  WORKTREE_SETUP_TAIL_LINE_MAX_LENGTH,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export class WorkspaceRetryStopped extends Context.Reference<Effect.Effect<boolean>>(
  "t3/project/WorktreeSetupTracker/WorkspaceRetryStopped",
  { defaultValue: () => Effect.succeed(false) },
) {}

export class WorktreeSetupTracker extends Context.Service<
  WorktreeSetupTracker,
  {
    readonly begin: (input: {
      readonly threadId: ThreadId;
      readonly branch: string | null;
      readonly baseRef: string | null;
      readonly stages: ReadonlyArray<WorktreeSetupStageId>;
      readonly projectCheckStartedAt?: string;
      readonly fiber: Fiber.Fiber<unknown, unknown> | null;
    }) => Effect.Effect<void>;
    readonly update: (
      threadId: ThreadId,
      mutate: (snapshot: WorktreeSetupSnapshot) => WorktreeSetupSnapshot,
    ) => Effect.Effect<void>;
    readonly stage: (
      threadId: ThreadId,
      stageId: WorktreeSetupStageId,
      patch: Partial<Omit<WorktreeSetupStage, "id">>,
    ) => Effect.Effect<void>;
    readonly stageStatus: (
      threadId: ThreadId,
      stageId: WorktreeSetupStageId,
      status: WorktreeSetupStageStatus,
      detail?: string | null,
    ) => Effect.Effect<void>;
    readonly appendTail: (
      threadId: ThreadId,
      stageId: WorktreeSetupStageId,
      line: string,
    ) => Effect.Effect<void>;
    readonly finish: (
      threadId: ThreadId,
      phase: "done" | "failed" | "cancelled",
      error?: string | null,
    ) => Effect.Effect<WorktreeSetupSnapshot | null>;
    /** Call just before dispatch so late cancellation cannot roll back a started agent's thread. */
    readonly markUncancellable: (threadId: ThreadId) => Effect.Effect<void>;
    readonly cancel: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Holds a newly allocated workspace through blocking preparation and any rollback. */
    readonly holdWorkspace: (threadId: ThreadId) => Effect.Effect<Effect.Effect<void>>;
    readonly workspaceIsHeld: (threadId: ThreadId) => Effect.Effect<boolean>;
    readonly awaitWorkspaceRelease: (threadId: ThreadId) => Effect.Effect<void>;
    /** Why a launch with no run could not make its worktree; a new hold clears it. */
    readonly failWorkspace: (threadId: ThreadId, detail: string) => Effect.Effect<void>;
    readonly clearWorkspaceFailure: (threadId: ThreadId) => Effect.Effect<void>;
    readonly workspaceFailure: (threadId: ThreadId) => Effect.Effect<string | null>;
    readonly trackWorkspaceRetry: (
      threadId: ThreadId,
    ) => Effect.Effect<
      { readonly awaitStop: Effect.Effect<void>; readonly isStopped: Effect.Effect<boolean> },
      never,
      Scope.Scope
    >;
    readonly stopWorkspaceRetries: (threadId: ThreadId) => Effect.Effect<void>;
    readonly get: (threadId: ThreadId) => Effect.Effect<WorktreeSetupSnapshot | null>;
    readonly stream: (
      input: WorktreeSetupSubscribeInput,
    ) => Stream.Stream<WorktreeSetupSnapshot | null>;
  }
>()("t3/project/WorktreeSetupTracker") {}

const TAIL_LINE_LIMIT = 4;

const textGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MARK = /^\p{M}/u;
const MAX_GRAPHEME_UNITS = 32;

// Cuts at a grapheme boundary, segmenting only near the cut since output lines can be huge.
// Segmenter splits some dependent vowel signs (Myanmar ါ) off their letter, so a cut never
// lands before a mark. A cluster longer than MAX_GRAPHEME_UNITS falls back to a surrogate-safe cut.
export function cutGraphemes(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const probe = value.slice(0, maxLength + MAX_GRAPHEME_UNITS);
  let cut = 0;
  for (const { index, segment } of textGraphemes.segment(probe)) {
    const end = index + segment.length;
    if (end > maxLength) break;
    if (!MARK.test(probe.slice(end, end + 2))) cut = end;
  }
  if (maxLength - cut > MAX_GRAPHEME_UNITS) {
    return value.slice(0, splitsSurrogatePair(value, maxLength) ? maxLength - 1 : maxLength);
  }
  return value.slice(0, cut);
}

function clampText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${cutGraphemes(text, maxLength - 1)}…`;
}

const clampDetail = (detail: string | null): string | null =>
  detail === null ? null : clampText(detail, WORKTREE_SETUP_DETAIL_MAX_LENGTH);
const FINISHED_RETENTION = "30 seconds";

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

interface TrackedSetup {
  readonly snapshot: WorktreeSetupSnapshot;
  readonly fiber: Fiber.Fiber<unknown, unknown> | null;
}

export const make = Effect.gen(function* () {
  const setups = yield* Ref.make(new Map<ThreadId, TrackedSetup>());
  const workspaceHolds = new Map<
    ThreadId,
    { count: number; readonly released: Deferred.Deferred<void> }
  >();
  const workspaceRetries = new Map<ThreadId, Set<Deferred.Deferred<void>>>();
  const workspaceFailures = new Map<ThreadId, string>();
  const changes = yield* PubSub.unbounded<{
    readonly threadId: ThreadId;
    readonly snapshot: WorktreeSetupSnapshot | null;
  }>();
  const retentionFibers = new Map<ThreadId, Fiber.Fiber<void, never>>();
  // Keep sequences increasing across setups so existing subscribers accept the next setup's first snapshot.
  const lastSequenceByThread = new Map<ThreadId, number>();

  const publish = (threadId: ThreadId, snapshot: WorktreeSetupSnapshot | null) =>
    PubSub.publish(changes, { threadId, snapshot }).pipe(Effect.asVoid);

  const modify = (
    threadId: ThreadId,
    mutate: (tracked: TrackedSetup) => TrackedSetup,
  ): Effect.Effect<WorktreeSetupSnapshot | null> =>
    Ref.modify(setups, (current) => {
      const existing = current.get(threadId);
      if (!existing) return [null, current] as const;
      const nextTracked = mutate(existing);
      const nextSnapshot = {
        ...nextTracked.snapshot,
        sequence: existing.snapshot.sequence + 1,
      };
      lastSequenceByThread.set(threadId, nextSnapshot.sequence);
      const next = new Map(current);
      next.set(threadId, { ...nextTracked, snapshot: nextSnapshot });
      return [nextSnapshot, next] as const;
    }).pipe(Effect.tap((snapshot) => (snapshot ? publish(threadId, snapshot) : Effect.void)));

  const clearRetention = (threadId: ThreadId) => {
    const fiber = retentionFibers.get(threadId);
    retentionFibers.delete(threadId);
    return fiber ? Fiber.interrupt(fiber).pipe(Effect.ignore) : Effect.void;
  };

  const remove = (threadId: ThreadId) =>
    Ref.update(setups, (current) => {
      if (!current.has(threadId)) return current;
      const next = new Map(current);
      next.delete(threadId);
      return next;
    }).pipe(
      Effect.andThen(publish(threadId, null)),
      // After retention, subscribers see null and accept any sequence; the counter can reset.
      Effect.tap(() => Effect.sync(() => lastSequenceByThread.delete(threadId))),
    );

  const begin: WorktreeSetupTracker["Service"]["begin"] = Effect.fn("WorktreeSetupTracker.begin")(
    function* (input) {
      yield* clearRetention(input.threadId);
      const startedAt = yield* nowIso;
      const stages = WORKTREE_SETUP_STAGE_ORDER.filter((id) => input.stages.includes(id)).map(
        pendingWorktreeSetupStage,
      );
      if (input.projectCheckStartedAt) {
        stages.unshift({
          ...pendingWorktreeSetupStage("check-project"),
          status: "done",
          startedAt: input.projectCheckStartedAt,
          endedAt: startedAt,
        });
      }
      const snapshot: WorktreeSetupSnapshot = {
        threadId: input.threadId,
        phase: "running",
        startedAt: input.projectCheckStartedAt ?? startedAt,
        endedAt: null,
        branch: input.branch,
        baseRef: input.baseRef,
        worktreePath: null,
        setupScript: null,
        stages,
        error: null,
        sequence: (lastSequenceByThread.get(input.threadId) ?? -1) + 1,
        attemptId: SecureRandom.uuidV4Unsafe(),
      };
      lastSequenceByThread.set(input.threadId, snapshot.sequence);
      yield* Ref.update(setups, (current) => {
        const next = new Map(current);
        next.set(input.threadId, { snapshot, fiber: input.fiber });
        return next;
      });
      yield* publish(input.threadId, snapshot);
    },
  );

  const update: WorktreeSetupTracker["Service"]["update"] = (threadId, mutate) =>
    modify(threadId, (tracked) => ({ ...tracked, snapshot: mutate(tracked.snapshot) })).pipe(
      Effect.asVoid,
    );

  const stage: WorktreeSetupTracker["Service"]["stage"] = (threadId, stageId, patch) =>
    update(threadId, (snapshot) => ({
      ...snapshot,
      stages: snapshot.stages.map((entry) =>
        entry.id === stageId
          ? {
              ...entry,
              ...patch,
              ...(patch.detail === undefined ? {} : { detail: clampDetail(patch.detail ?? null) }),
            }
          : entry,
      ),
    }));

  const stageStatus: WorktreeSetupTracker["Service"]["stageStatus"] = (
    threadId,
    stageId,
    status,
    detail,
  ) =>
    nowIso.pipe(
      Effect.flatMap((at) =>
        update(threadId, (snapshot) => ({
          ...snapshot,
          stages: snapshot.stages.map((entry) => {
            if (entry.id !== stageId) return entry;
            const startedAt = entry.startedAt ?? (status === "pending" ? null : at);
            const endedAt =
              status === "running" || status === "pending" ? null : (entry.endedAt ?? at);
            return {
              ...entry,
              status,
              startedAt,
              endedAt,
              ...(detail === undefined ? {} : { detail: clampDetail(detail ?? null) }),
            };
          }),
        })),
      ),
    );

  const appendTail: WorktreeSetupTracker["Service"]["appendTail"] = (threadId, stageId, line) =>
    update(threadId, (snapshot) => ({
      ...snapshot,
      stages: snapshot.stages.map((entry) =>
        entry.id === stageId
          ? {
              ...entry,
              tail: [...entry.tail, clampText(line, WORKTREE_SETUP_TAIL_LINE_MAX_LENGTH)].slice(
                -TAIL_LINE_LIMIT,
              ),
            }
          : entry,
      ),
    }));

  const finish: WorktreeSetupTracker["Service"]["finish"] = Effect.fn(
    "WorktreeSetupTracker.finish",
  )(function* (threadId, phase, error) {
    const endedAt = yield* nowIso;
    const snapshot = yield* modify(threadId, (tracked) => ({
      fiber: null,
      snapshot: {
        ...tracked.snapshot,
        phase,
        endedAt,
        error:
          error === undefined || error === null
            ? null
            : clampText(error, WORKTREE_SETUP_ERROR_MAX_LENGTH),
        stages: tracked.snapshot.stages.map((entry) =>
          entry.status === "running"
            ? {
                ...entry,
                status: phase === "done" ? "done" : phase === "cancelled" ? "skipped" : "failed",
                endedAt,
              }
            : entry,
        ),
      },
    }));
    if (!snapshot) return null;
    yield* clearRetention(threadId);
    const fiber = yield* remove(threadId).pipe(
      Effect.delay(FINISHED_RETENTION),
      Effect.ensuring(
        Effect.sync(() => {
          if (retentionFibers.get(threadId) === fiber) retentionFibers.delete(threadId);
        }),
      ),
      Effect.forkDetach,
    );
    retentionFibers.set(threadId, fiber);
    return snapshot;
  });

  const markUncancellable: WorktreeSetupTracker["Service"]["markUncancellable"] = (threadId) =>
    Ref.update(setups, (current) => {
      const existing = current.get(threadId);
      if (!existing || existing.fiber === null) return current;
      const next = new Map(current);
      next.set(threadId, { ...existing, fiber: null });
      return next;
    });

  const cancel: WorktreeSetupTracker["Service"]["cancel"] = Effect.fn(
    "WorktreeSetupTracker.cancel",
  )(function* (threadId) {
    const current = yield* Ref.get(setups);
    const tracked = current.get(threadId);
    if (!tracked || tracked.snapshot.phase !== "running" || !tracked.fiber) {
      return false;
    }
    yield* Fiber.interrupt(tracked.fiber);
    return true;
  });

  const get: WorktreeSetupTracker["Service"]["get"] = (threadId) =>
    Ref.get(setups).pipe(Effect.map((current) => current.get(threadId)?.snapshot ?? null));

  const holdWorkspace = (threadId: ThreadId) =>
    Effect.sync(() => {
      workspaceFailures.delete(threadId);
      const hold = workspaceHolds.get(threadId) ?? {
        count: 0,
        released: Deferred.makeUnsafe<void>(),
      };
      hold.count += 1;
      workspaceHolds.set(threadId, hold);
      let released = false;
      return Effect.sync(() => {
        if (released) return;
        released = true;
        hold.count -= 1;
        if (hold.count > 0) return;
        workspaceHolds.delete(threadId);
        Deferred.doneUnsafe(hold.released, Effect.void);
      });
    });

  const workspaceIsHeld = (threadId: ThreadId) => Effect.sync(() => workspaceHolds.has(threadId));

  const awaitWorkspaceRelease = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const hold = workspaceHolds.get(threadId);
      return hold === undefined ? Effect.void : Deferred.await(hold.released);
    });

  const failWorkspace = (threadId: ThreadId, detail: string) =>
    Effect.sync(() => {
      workspaceFailures.set(threadId, detail);
    });

  const clearWorkspaceFailure = (threadId: ThreadId) =>
    Effect.sync(() => {
      workspaceFailures.delete(threadId);
    });

  const workspaceFailure = (threadId: ThreadId) =>
    Effect.sync(() => workspaceFailures.get(threadId) ?? null);

  const trackWorkspaceRetry = Effect.fn("WorktreeSetupTracker.trackWorkspaceRetry")(function* (
    threadId: ThreadId,
  ) {
    const stopped = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const stopped = Deferred.makeUnsafe<void>();
        let retries = workspaceRetries.get(threadId);
        if (retries === undefined) workspaceRetries.set(threadId, (retries = new Set()));
        retries.add(stopped);
        return stopped;
      }),
      (stopped) =>
        Effect.sync(() => {
          const retries = workspaceRetries.get(threadId);
          retries?.delete(stopped);
          if (retries?.size === 0) workspaceRetries.delete(threadId);
        }),
    );
    return {
      awaitStop: Deferred.await(stopped),
      isStopped: Deferred.isDone(stopped),
    };
  });

  const stopWorkspaceRetries = Effect.fn("WorktreeSetupTracker.stopWorkspaceRetries")(function* (
    threadId: ThreadId,
  ) {
    yield* Effect.sync(() => {
      for (const stopped of workspaceRetries.get(threadId) ?? []) {
        Deferred.doneUnsafe(stopped, Effect.void);
      }
    });
  });

  // One-slot sliding mailboxes bound slow WebSockets to the newest setup snapshot.
  const stream: WorktreeSetupTracker["Service"]["stream"] = ({ threadId, includeProjectCheck }) =>
    Stream.callback<WorktreeSetupSnapshot | null>(
      (mailbox) =>
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const initial = yield* get(threadId);
          // The initial snapshot already includes queued changes; drop them to avoid stale replay.
          let lastSequence = initial?.sequence ?? -1;
          Queue.offerUnsafe(mailbox, initial);
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.runForEach((change) =>
              Effect.sync(() => {
                if (change.threadId !== threadId) return;
                if (change.snapshot !== null && change.snapshot.sequence <= lastSequence) return;
                lastSequence = change.snapshot?.sequence ?? -1;
                Queue.offerUnsafe(mailbox, change.snapshot);
              }),
            ),
            Effect.forkScoped,
          );
        }),
      { bufferSize: 1, strategy: "sliding" },
    ).pipe(
      Stream.map((snapshot) =>
        !includeProjectCheck && snapshot?.stages[0]?.id === "check-project"
          ? { ...snapshot, stages: snapshot.stages.slice(1) }
          : snapshot,
      ),
    );

  return WorktreeSetupTracker.of({
    begin,
    update,
    stage,
    stageStatus,
    appendTail,
    finish,
    markUncancellable,
    cancel,
    holdWorkspace,
    workspaceIsHeld,
    awaitWorkspaceRelease,
    failWorkspace,
    clearWorkspaceFailure,
    workspaceFailure,
    trackWorkspaceRetry,
    stopWorkspaceRetries,
    get,
    stream,
  });
});

export const layer = Layer.effect(WorktreeSetupTracker, make);
