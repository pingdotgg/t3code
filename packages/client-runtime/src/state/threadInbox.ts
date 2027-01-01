// oxlint-disable effecttsgo/global-timers -- Shelf placement timers run in web and native clients, outside an Effect runtime.
import { threadRuntimeIsActive, type EnvironmentThreadShell } from "./models.ts";
import {
  activeOrderKeyAt,
  sortActiveThreadsByOrderKey,
  type ActiveOrder,
  toSortableTimestamp,
} from "./threadSort.ts";
import { effectiveSnoozed } from "./threadSettled.ts";

type WorkingThreadInput = Pick<
  EnvironmentThreadShell,
  | "hasActionableProposedPlan"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "interactionMode"
  | "latestRun"
  | "runtime"
  | "remoteWorking"
>;

export function isThreadWorking(thread: WorkingThreadInput): boolean {
  if ((thread.pendingGuestMessageCount ?? 0) > 0) return false;
  return isThreadRunWorking(thread);
}

/** Like `isThreadWorking`, but a pending guest request does not pause the run itself. */
export function isThreadRunWorking(thread: WorkingThreadInput): boolean {
  if (thread.hasPendingApprovals || thread.hasPendingUserInput) return false;
  if (thread.pendingSubagentRequest != null) return false;
  if (thread.remoteWorking) return true;
  if (!threadRuntimeIsActive(thread.runtime) && thread.runtime?.status !== "idle") return false;
  const run = thread.latestRun;
  const runSettled =
    run !== null &&
    run.status !== "preparing" &&
    run.status !== "queued" &&
    run.status !== "starting" &&
    run.status !== "running" &&
    run.status !== "waiting" &&
    thread.runtime?.activeRunId !== run.runId;
  return !(thread.interactionMode === "plan" && thread.hasActionableProposedPlan && runSettled);
}

/**
 * A thread its own client is launching reads as preparing until its first run lands.
 * The server commits the thread before its run, so the list would otherwise place it twice.
 */
export function asLaunchingThread<T extends EnvironmentThreadShell>(thread: T): T {
  if (thread.latestRun !== null || thread.runtime !== null) return thread;
  return {
    ...thread,
    runtime: {
      status: "preparing",
      activeRunId: null,
      providerInstanceId: thread.providerInstanceId,
      providerName: null,
      lastError: null,
      updatedAt: thread.updatedAt,
    },
  };
}

type InboxThreadInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "unsettledAt" | "latestRun"
> &
  Partial<
    Pick<EnvironmentThreadShell, "activeOrderKey" | "activeOrderAt" | "archivedAt" | "group">
  >;

const ORDER_CLOCK_SKEW_MS = 60_000;

// Shells are immutable, so an unchanged row keeps its key while others stream updates.
const inboxKeys = new WeakMap<InboxThreadInput, { at: number | undefined; key: string }>();

/** When a thread returned, or the sort key of the place it is held in. */
export type InboxPlace = number | string;

function inboxThreadSortKey(thread: InboxThreadInput, observedReturnAt?: InboxPlace): string {
  if (typeof observedReturnAt === "string") return observedReturnAt;
  const cached = inboxKeys.get(thread);
  if (cached !== undefined && cached.at === observedReturnAt) return cached.key;
  const key = computeInboxThreadSortKey(thread, observedReturnAt);
  inboxKeys.set(thread, { at: observedReturnAt, key });
  return key;
}

function computeInboxThreadSortKey(thread: InboxThreadInput, observedReturnAt?: number): string {
  const returnedAt = Math.max(
    toSortableTimestamp(thread.createdAt) ?? 0,
    toSortableTimestamp(thread.unsettledAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0,
    toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0,
  );
  // The tracker drops an observed return when it sees a later move, so one still here is newer
  // than the move. Comparing it to the stamp would mix two clocks.
  return (
    (observedReturnAt === undefined ? arrangedInboxKey(thread, returnedAt) : null) ??
    activeOrderKeyAt(Math.max(returnedAt, observedReturnAt ?? 0))
  );
}

function arrangedInboxKey(thread: InboxThreadInput, returnedAt: number): string | null {
  const orderedAt = toSortableTimestamp(thread.activeOrderAt ?? undefined);
  // No stamp: saved before Working allowed moves, or by a server too old to stamp. Sort by return.
  if (thread.activeOrderKey == null || orderedAt === null || returnedAt > orderedAt) return null;
  // A midpoint above the first row can sort years into the future. A later return must beat it.
  // The margin keeps a drop above a fresh return in place when the two servers' clocks differ.
  const top = activeOrderKeyAt(orderedAt + ORDER_CLOCK_SKEW_MS);
  return thread.activeOrderKey < top ? top : thread.activeOrderKey;
}

/** Active order with the Working section on: a thread goes to the top when it returns. */
export function inboxActiveOrder<T extends InboxThreadInput>(
  observedReturnAt?: (thread: T) => InboxPlace | undefined,
): ActiveOrder<T> {
  return {
    key: (thread) => inboxThreadSortKey(thread, observedReturnAt?.(thread)),
    arrangedKey: arrangedInboxKey,
    originAt: inboxOriginAt,
  };
}

// The run a group's first thread last returned from before the group formed, by thread and
// formation time. One entry per group seen, so it stays small.
const originReturns = new Map<string, number>();

// The shell keeps only the latest run, so a run after the group formed hides the earlier return.
// This client then uses the return it saw before. A client that never saw it uses the formation
// time: the latest place the thread could have had, and exact when it opened the child mid-run.
function inboxOriginAt(thread: InboxThreadInput, formedAt: number): number {
  const requestedAt = toSortableTimestamp(thread.latestRun?.requestedAt ?? undefined) ?? 0;
  const completedAt = toSortableTimestamp(thread.latestRun?.completedAt ?? undefined) ?? 0;
  const key = `${thread.environmentId}:${thread.id}:${formedAt}`;
  if (requestedAt > formedAt || completedAt > formedAt) return originReturns.get(key) ?? formedAt;
  const returnedAt = requestedAt > completedAt ? requestedAt : completedAt;
  if (formedAt !== Number.POSITIVE_INFINITY) originReturns.set(key, returnedAt);
  return returnedAt;
}

export function sortInboxThreadsByReturn<T extends InboxThreadInput>(
  threads: readonly T[],
  observedReturnAt?: (thread: T) => InboxPlace | undefined,
  context?: readonly T[],
): T[] {
  return sortActiveThreadsByOrderKey(threads, inboxActiveOrder(observedReturnAt), context);
}

type WorkingSortInput = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "createdAt" | "latestRun" | "latestUserAuthoredMessageAt"
>;

export function sortWorkingThreadsBySend<T extends WorkingSortInput>(threads: readonly T[]): T[] {
  const timestamps = new Map(
    threads.map((thread) => [
      thread,
      Math.max(
        toSortableTimestamp(thread.createdAt) ?? 0,
        toSortableTimestamp(
          (thread.latestUserAuthoredMessageAt === undefined
            ? thread.latestRun?.requestedAt
            : thread.latestUserAuthoredMessageAt) ?? undefined,
        ) ?? 0,
      ),
    ]),
  );
  return sortNewestFirst(threads, timestamps);
}

function sortNewestFirst<T extends Pick<EnvironmentThreadShell, "id" | "environmentId">>(
  threads: readonly T[],
  timestamps: ReadonlyMap<T, number>,
): T[] {
  return [...threads].sort(
    (left, right) =>
      timestamps.get(right)! - timestamps.get(left)! ||
      left.id.localeCompare(right.id) ||
      left.environmentId.localeCompare(right.environmentId),
  );
}

type TrackedInboxThread = WorkingThreadInput &
  InboxThreadInput &
  Partial<
    Pick<
      EnvironmentThreadShell,
      | "archivedAt"
      | "deletedAt"
      | "pinnedAt"
      | "settledOverride"
      | "settledAt"
      | "snoozedAt"
      | "snoozedUntil"
      | "pendingGuestMessageCount"
      | "latestUserAuthoredMessageAt"
    >
  >;

type ThreadKeyInput = Pick<EnvironmentThreadShell, "environmentId" | "id">;

/**
 * How long a thread that stopped working keeps reading as working. An orchestrator
 * run can end moments before its continuation starts, so clients wait this long
 * before treating the thread as done.
 */
const WORKING_EXIT_GRACE_MS = 2_000;

/**
 * How long the open thread keeps its place in Active after it starts working, so a click
 * or tap already on its way to a neighbouring row when a message is sent still lands there.
 */
const WORKING_ENTRY_HOLD_MS = 2_000;
const DOUBLE_CLICK_MS = 500;

/**
 * A run that ended this long ago has no continuation about to start, so its thread gets no
 * grace. A client sees this for work that ended while it was closed or disconnected; the
 * margin is wide so a client clock that runs ahead of the server does not cancel the grace.
 */
const STALE_EXIT_MS = 60_000;

/**
 * Keep one at module scope so placement survives routes that unmount the list. Call
 * `observe` when the shells or the snapshot version change, or with null while the beta
 * is off. Its result stays fixed, so a list built from it can be cached.
 */
interface InboxTrackState {
  working: boolean;
  pending: { deadline: number; completedAt: number | null } | null;
  /** Set while the thread keeps the place it had before it started working. */
  hold: { deadline: number; sortKey: string; returnedAt: number | undefined } | null;
  thread: TrackedInboxThread;
  hasPlacement: boolean;
  archivedAt: string | null;
  deletedAt: string | null;
  pinnedAt: string | null;
  settledOverride: string | null;
  settledAt: string | null;
  snoozedAt: string | null;
  snoozedUntil: string | null;
  activeOrderKey: string | null;
  endedAtIso: string | null;
  endedAt: number | null;
  orderedAt: string | null;
  epoch: number;
}

function isParked(thread: TrackedInboxThread, now: string): boolean {
  return (
    thread.archivedAt != null ||
    thread.deletedAt != null ||
    thread.pinnedAt != null ||
    thread.settledOverride === "settled" ||
    effectiveSnoozed(thread, { now })
  );
}

export function createInboxReturnTracker() {
  const keyOf = (thread: ThreadKeyInput) => `${thread.environmentId}:${thread.id}`;
  const states = new Map<string, InboxTrackState>();
  const returns = new Map<string, number>();
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let version = 0;
  let observeEpoch = 0;
  let holdsPaused = false;
  let lastObservedWorking: ReadonlyMap<string, boolean> | null = null;
  let lastObservedReturns: ReadonlyMap<string, InboxPlace> | null = null;
  let lastObserved: {
    readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
    readonly returnedAt: (thread: ThreadKeyInput) => InboxPlace | undefined;
  } | null = null;
  const now = () => {
    // oxlint-disable-next-line effecttsgo/global-date -- The grace deadline is wall-clock time shared by web and native clients.
    return Date.now();
  };
  const schedule = (knownNext?: number) => {
    let next = knownNext;
    if (next === undefined) {
      next = Infinity;
      for (const state of states.values()) {
        if (state.pending !== null && state.pending.deadline < next) next = state.pending.deadline;
        if (!holdsPaused && state.hold !== null && state.hold.deadline < next) {
          next = state.hold.deadline;
        }
      }
    }
    if (next === Infinity) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        const at = now();
        for (const [key, state] of states) {
          if (state.pending !== null && state.pending.deadline <= at) {
            state.working = false;
            returns.set(key, state.pending.completedAt ?? at);
            state.pending = null;
          }
          if (!holdsPaused && state.hold !== null && state.hold.deadline <= at) {
            state.hold = null;
            state.working = isThreadWorking(state.thread);
          }
        }
        lastObserved = null;
        lastObservedWorking = null;
        lastObservedReturns = null;
        schedule();
        version++;
        for (const listener of listeners) listener();
      },
      Math.max(0, next - now()),
    );
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => version,
    /** Call on a press in the list: no row may move before the second click of a double click. */
    keepHolds() {
      const until = now() + DOUBLE_CLICK_MS;
      for (const { hold } of states.values()) {
        if (hold !== null && hold.deadline < until) hold.deadline = until;
      }
      schedule();
    },
    /**
     * `openThreadKey` is the thread on screen beside the list. `dragging` keeps its hold past
     * the deadline, so a drag ends in the section it started in.
     */
    observe(
      threads: readonly TrackedInboxThread[] | null,
      openThreadKey: string | null = null,
      dragging = false,
    ): {
      readonly isWorking: (thread: WorkingThreadInput & ThreadKeyInput) => boolean;
      readonly returnedAt: (thread: ThreadKeyInput) => InboxPlace | undefined;
    } {
      if (threads === null) {
        clearTimeout(timer);
        timer = undefined;
        states.clear();
        returns.clear();
        lastObserved = null;
        lastObservedWorking = null;
        lastObservedReturns = null;
        return { isWorking: isThreadWorking, returnedAt: () => undefined };
      }
      holdsPaused = dragging;
      observeEpoch += 1;
      const epoch = observeEpoch;
      const initialStateCount = states.size;
      let seenExisting = 0;
      let sawDuplicate = false;
      let workingChanged = false;
      let returnsChanged = false;
      let nextDeadline = Infinity;
      const at = now();
      let observedAt: string | undefined;
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        const key = keyOf(thread);
        const previous = states.get(key);
        if (previous !== undefined) {
          if (previous.epoch === epoch) sawDuplicate = true;
          else seenExisting += 1;
        }
        const actual = isThreadWorking(thread);
        const hasPlacement = actual || previous?.working === true;
        const archivedAt = hasPlacement ? (thread.archivedAt ?? null) : null;
        const deletedAt = hasPlacement ? (thread.deletedAt ?? null) : null;
        const pinnedAt = hasPlacement ? (thread.pinnedAt ?? null) : null;
        const settledOverride = hasPlacement ? (thread.settledOverride ?? null) : null;
        const settledAt = hasPlacement ? (thread.settledAt ?? null) : null;
        const snoozedAt = hasPlacement ? (thread.snoozedAt ?? null) : null;
        const snoozedUntil = hasPlacement ? (thread.snoozedUntil ?? null) : null;
        const activeOrderKey = hasPlacement ? (thread.activeOrderKey ?? null) : null;
        const completedAtIso = thread.latestRun?.completedAt ?? null;
        const endedAt =
          previous !== undefined && previous.endedAtIso === completedAtIso
            ? previous.endedAt
            : toSortableTimestamp(completedAtIso ?? undefined);
        let pending: { deadline: number; completedAt: number | null } | null = null;
        let completedAt: number | null = null;
        if (!actual && previous?.working) {
          // Use the same completion time before and after reload. The grace delays display only.
          // Background work can return without a new completion, so keep its observed return time.
          completedAt =
            endedAt !== previous.endedAt ? endedAt : (previous.pending?.completedAt ?? null);
          const actionable =
            thread.hasPendingApprovals ||
            thread.hasPendingUserInput ||
            thread.pendingSubagentRequest != null ||
            (thread.pendingGuestMessageCount ?? 0) > 0 ||
            (thread.interactionMode === "plan" && thread.hasActionableProposedPlan) ||
            thread.runtime?.lastError != null ||
            thread.latestRun?.status === "failed";
          const moved =
            !previous.hasPlacement ||
            previous.archivedAt !== archivedAt ||
            previous.deletedAt !== deletedAt ||
            previous.pinnedAt !== pinnedAt ||
            previous.settledOverride !== settledOverride ||
            previous.settledAt !== settledAt ||
            previous.snoozedAt !== snoozedAt ||
            previous.snoozedUntil !== snoozedUntil ||
            previous.activeOrderKey !== activeOrderKey;
          // oxlint-disable-next-line effecttsgo/global-date -- Snooze checks compare wall-clock ISO times.
          const excluded = isParked(thread, (observedAt ??= new Date(at).toISOString()));
          // A run end already seen while the thread kept working (background subagents) is not stale.
          const endedLongAgo =
            endedAt !== null && endedAt <= at - STALE_EXIT_MS && previous.endedAt !== endedAt;
          if (!actionable && !moved && !excluded && !endedLongAgo) {
            pending = {
              deadline: previous.pending?.deadline ?? at + WORKING_EXIT_GRACE_MS,
              completedAt,
            };
          }
        }
        const orderedAt = thread.activeOrderAt ?? null;
        let hold: InboxTrackState["hold"] = null;
        if (previous !== undefined && previous.orderedAt === orderedAt) {
          const running =
            previous.hold !== null && (dragging || previous.hold.deadline > at)
              ? previous.hold
              : null;
          const sentAgain =
            running !== null &&
            (thread.latestUserAuthoredMessageAt ?? "") >
              (previous.thread.latestUserAuthoredMessageAt ?? "");
          if (
            sentAgain ||
            (key === openThreadKey &&
              actual &&
              !previous.working &&
              !isThreadWorking(previous.thread) &&
              // oxlint-disable-next-line effecttsgo/global-date -- Snooze checks compare wall-clock ISO times.
              !isParked(previous.thread, (observedAt ??= new Date(at).toISOString())))
          ) {
            // A send during a hold starts it again from the same place, also one that steers the run.
            hold = {
              ...(previous.hold ?? {
                sortKey: inboxThreadSortKey(previous.thread, returns.get(key)),
                returnedAt: returns.get(key),
              }),
              deadline: at + WORKING_ENTRY_HOLD_MS,
            };
          } else {
            hold = running;
          }
        }
        const working = hold === null && (actual || (pending !== null && pending.deadline > at));
        // Work that ends during a hold returns too, though the thread never read as working.
        const endedInHold =
          previous !== undefined &&
          previous.hold !== null &&
          !actual &&
          isThreadWorking(previous.thread);
        if (endedInHold && endedAt !== previous.endedAt) completedAt = endedAt;
        if ((previous?.working && !working) || endedInHold) {
          const returnTime = completedAt ?? at;
          if (returns.get(key) !== returnTime) {
            returns.set(key, returnTime);
            returnsChanged = true;
          }
        }
        // A move seen after the return replaces it, whatever the client and server clocks say.
        if (previous !== undefined && previous.orderedAt !== orderedAt) {
          if (returns.delete(key)) returnsChanged = true;
        }
        if (previous?.hold?.sortKey !== hold?.sortKey) returnsChanged = true;
        if (hold !== null && !dragging && hold.deadline < nextDeadline) {
          nextDeadline = hold.deadline;
        }
        const nextPending = working ? pending : null;
        if (nextPending !== null && nextPending.deadline < nextDeadline) {
          nextDeadline = nextPending.deadline;
        }
        if (previous === undefined) {
          workingChanged = true;
          states.set(key, {
            working,
            pending: nextPending,
            hold,
            thread,
            hasPlacement,
            archivedAt,
            deletedAt,
            pinnedAt,
            settledOverride,
            settledAt,
            snoozedAt,
            snoozedUntil,
            activeOrderKey,
            endedAtIso: completedAtIso,
            endedAt,
            orderedAt,
            epoch,
          });
        } else {
          if (previous.working !== working) workingChanged = true;
          previous.working = working;
          previous.pending = nextPending;
          previous.hold = hold;
          previous.thread = thread;
          previous.hasPlacement = hasPlacement;
          previous.archivedAt = archivedAt;
          previous.deletedAt = deletedAt;
          previous.pinnedAt = pinnedAt;
          previous.settledOverride = settledOverride;
          previous.settledAt = settledAt;
          previous.snoozedAt = snoozedAt;
          previous.snoozedUntil = snoozedUntil;
          previous.activeOrderKey = activeOrderKey;
          previous.endedAtIso = completedAtIso;
          previous.endedAt = endedAt;
          previous.orderedAt = orderedAt;
          previous.epoch = epoch;
        }
      }
      if (seenExisting < initialStateCount) {
        for (const [key, state] of states) {
          if (state.epoch !== epoch) {
            states.delete(key);
            workingChanged = true;
            if (returns.delete(key) || state.hold !== null) returnsChanged = true;
          }
        }
      }
      schedule(sawDuplicate ? undefined : nextDeadline);
      if (lastObserved !== null && !workingChanged && !returnsChanged) {
        return lastObserved;
      }
      const observedWorking =
        lastObservedWorking !== null && !workingChanged
          ? lastObservedWorking
          : (() => {
              const map = new Map<string, boolean>();
              for (const [key, state] of states) map.set(key, state.working);
              return map;
            })();
      const observedReturns =
        lastObservedReturns !== null && !returnsChanged
          ? lastObservedReturns
          : (() => {
              const map = new Map<string, InboxPlace>(returns);
              for (const [key, state] of states) {
                if (state.hold !== null) map.set(key, state.hold.sortKey);
              }
              return map;
            })();
      lastObservedWorking = observedWorking;
      lastObservedReturns = observedReturns;
      lastObserved = {
        isWorking: (thread) => observedWorking.get(keyOf(thread)) ?? isThreadWorking(thread),
        returnedAt: (thread) => observedReturns.get(keyOf(thread)),
      };
      return lastObserved;
    },
    isWorking: (thread: WorkingThreadInput & ThreadKeyInput) =>
      states.get(keyOf(thread))?.working ?? isThreadWorking(thread),
    /** Leaves the hold out: Arrange threads lists rows where they belong, and would only catch up mid-drag. */
    returnedAt: (thread: ThreadKeyInput) => {
      const key = keyOf(thread);
      const hold = states.get(key)?.hold;
      return hold ? hold.returnedAt : returns.get(key);
    },
  };
}
