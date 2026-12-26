import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Cause from "effect/Cause";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";

// Shared across hook instances so sidebar, header and menu actions invalidate each other.
const currentActions = new Map<string, symbol>();
const listeners = new Set<() => void>();
let actionSequence = 0;

/** Monotonic token captured when an undoable action starts so slower batches cannot replace newer notices. */
export function nextSequence(): number {
  actionSequence += 1;
  return actionSequence;
}

export function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  for (const listener of listeners) listener();
}

export function begin(kind: string, threadKey: string) {
  const key = JSON.stringify([kind, threadKey]);
  const token = Symbol();
  currentActions.set(key, token);
  notify();
  const isCurrent = () => currentActions.get(key) === token;
  return {
    isCurrent,
    finish: () => {
      if (isCurrent()) {
        currentActions.delete(key);
        notify();
      }
    },
  };
}

export function invalidate(kind: string, threadKey: string) {
  currentActions.delete(JSON.stringify([kind, threadKey]));
  notify();
}

type ShownThread = ThreadSnoozeShell & { readonly settledOverride: string | null };

/**
 * Call with the row as it is before the settle is sent. The server refuses to settle over
 * background work it waits on, so a row that has some does not count until the reply. Work
 * delegated to another thread looks the same here, though the server accepts it.
 */
export function showsSettle(
  before: { readonly settledOverride: string | null } | null | undefined,
) {
  const wasSettled = before?.settledOverride === "settled";
  return (
    thread: Pick<ShownThread, "settledOverride"> &
      Pick<OrchestrationV2ThreadShell, "pendingBackgroundTasks">,
  ): boolean =>
    !wasSettled &&
    thread.settledOverride === "settled" &&
    !backgroundWorkHoldsCompletion(
      (thread.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
    );
}

export const showsSnooze =
  (snoozedUntil: string) =>
  (thread: ShownThread): boolean =>
    thread.snoozedUntil === snoozedUntil &&
    // oxlint-disable-next-line effecttsgo/global-date -- compares a wake time with the wall clock
    effectiveSnoozed(thread, { now: new Date().toISOString() });

/**
 * Resolves as soon as the thread's row shows a change, which is usually before the server
 * replies; `false` when the change failed without showing.
 */
export async function onceShown<Thread>(input: {
  readonly subscribe: (listener: (thread: Thread | null) => void) => () => void;
  readonly isShown: (thread: Thread) => boolean;
  readonly succeeded: Promise<boolean>;
}): Promise<boolean> {
  let unsubscribe = () => {};
  const shown = new Promise<boolean>((resolve) => {
    unsubscribe = input.subscribe((thread) => {
      if (thread !== null && input.isShown(thread)) resolve(true);
    });
  });
  try {
    return await Promise.race([shown, input.succeeded]);
  } finally {
    unsubscribe();
  }
}

export type SentThreadAction = {
  readonly kind: "settle" | "snooze";
  readonly threadKey: string;
  readonly succeeded: Promise<boolean>;
};

/**
 * An Undo can be asked for before the server has answered the action it undoes. Resolves with
 * the answer: `false` when the action was refused or a newer one replaced it meanwhile.
 */
export async function canUndoOnceSaved(sent: SentThreadAction): Promise<boolean> {
  const claim = begin(sent.kind, sent.threadKey);
  const succeeded = await sent.succeeded;
  const current = claim.isCurrent();
  claim.finish();
  return succeeded && current;
}

/**
 * Offers one Undo when every row shows its change, and offers it again without the threads the
 * server then refused. Resolves with the entries that succeeded.
 */
export async function offerUndoOnceShown<
  Entry extends {
    readonly claim: ReturnType<typeof begin>;
    readonly sent: SentThreadAction;
    readonly shown: Promise<boolean>;
  },
>(entries: readonly Entry[], offer: (entries: readonly Entry[]) => void): Promise<Entry[]> {
  const shown = await Promise.all(entries.map((entry) => entry.shown));
  offer(entries.filter((_, index) => shown[index]));
  const results = await Promise.all(entries.map((entry) => entry.sent.succeeded));
  const succeeded = entries.filter((_, index) => results[index]);
  const refusedAfterShown = entries.some((_, index) => shown[index] && !results[index]);
  const current = succeeded.filter((entry) => entry.claim.isCurrent());
  entries.forEach((entry, index) => {
    if (!results[index]) entry.claim.finish();
  });
  if (refusedAfterShown) {
    // Replacing a notice ends its claims, so the new one needs its own.
    offer(
      current.map((entry) => ({ ...entry, claim: begin(entry.sent.kind, entry.sent.threadKey) })),
    );
  }
  return succeeded;
}

export type ThreadUndoStep =
  | { readonly action: "unsettle"; readonly restoreUnsettledAt?: string | null }
  | { readonly action: "unsnooze" }
  /** `orderKey: null` restores a pin saved without a manual order; omitted pins at the top. */
  | { readonly action: "pin"; readonly orderKey?: string | null }
  | { readonly action: "reorderActive"; readonly orderKey: string }
  | { readonly action: "snooze"; readonly snoozedUntil: string };

export type ThreadUndoPlan = readonly [ThreadUndoStep, ...ThreadUndoStep[]];

export type ThreadUndoSource = {
  readonly pinnedAt?: string | null;
  readonly pinOrderKey?: string | null;
  readonly activeOrderKey?: string | null;
  readonly unsettledAt?: string | null;
} & Partial<ThreadSnoozeShell>;

export function planThreadUndo(
  action: "settle" | "snooze" | "unpin",
  thread?: ThreadUndoSource | null,
  options?: { readonly now?: string },
): ThreadUndoPlan {
  // oxlint-disable-next-line effecttsgo/global-date -- synchronous planner; callers can inject `now` and the wall clock is only the default
  const now = options?.now ?? new Date().toISOString();
  const snoozedUntil =
    thread?.snoozedUntil != null &&
    effectiveSnoozed(
      {
        ...thread,
        hasPendingApprovals: thread.hasPendingApprovals ?? false,
        hasPendingUserInput: thread.hasPendingUserInput ?? false,
      },
      { now },
    )
      ? thread.snoozedUntil
      : null;
  if (action === "snooze") {
    if (snoozedUntil != null) {
      return [{ action: "snooze", snoozedUntil }];
    }
    return [{ action: "unsnooze" }];
  }
  const pin: ThreadUndoStep = {
    action: "pin",
    ...(thread != null ? { orderKey: thread.pinOrderKey ?? null } : {}),
  };
  // Pinning clears snooze on the server; restore it after restoring pin placement.
  const snooze = snoozedUntil != null ? [{ action: "snooze" as const, snoozedUntil }] : [];
  if (action === "unpin") return [pin, ...snooze];
  // Settling clears the pin and the manual active position; a pinned thread keeps both for unpin.
  // The server rejects active reorders while pinned, so the active order goes first.
  const active: ThreadUndoStep[] =
    thread?.activeOrderKey != null
      ? [{ action: "reorderActive", orderKey: thread.activeOrderKey }]
      : [];
  const placement = thread?.pinnedAt != null ? [...active, pin] : active;
  const unsettle: ThreadUndoStep =
    thread == null
      ? { action: "unsettle" }
      : { action: "unsettle", restoreUnsettledAt: thread.unsettledAt ?? null };
  return [unsettle, ...placement, ...snooze];
}

/** True when a snooze restore failed because its prior wake time already elapsed. */
export function isExpiredSnoozeRestoreFailure(error: unknown, snoozedUntil: string): boolean {
  // oxlint-disable-next-line effecttsgo/global-date -- synchronous predicate comparing a wake time with the wall clock
  if (Date.parse(snoozedUntil) <= Date.now()) return true;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "object" && error !== null && "cause" in error
        ? String((error as { readonly cause?: unknown }).cause)
        : String(error);
  return /is not in the future/i.test(message);
}

/**
 * True when a step cancelled a change that was still waiting to sync. The server never applied
 * it, so the rest of the plan has nothing to restore; see `restoresAfterDeviceCancel`.
 */
export function cancelledOnDevice(value: unknown): boolean {
  return typeof value === "object" && value !== null && "cancelledOnDevice" in value;
}

/**
 * Whether a step still runs after the change it undoes was cancelled on the device. Only a
 * snooze can: the cancelled settle replaced a snooze queued on the device, which went with it.
 * `current` is the thread as shown now; a snooze it still holds needs nothing.
 */
export function restoresAfterDeviceCancel(
  step: ThreadUndoStep,
  current: { readonly snoozedUntil?: string | null } | null | undefined,
): boolean {
  return step.action === "snooze" && current?.snoozedUntil !== step.snoozedUntil;
}

/**
 * Sends a plan's snooze step. The server refuses a wake time that has passed, and the thread is
 * then due: `"wake"` when the plan undoes a snooze, which left it asleep until a later time, and
 * `"skip"` for any other plan, whose action already cleared the snooze.
 */
export async function restoreSnooze<Result extends AsyncResult.AsyncResult<unknown, unknown>>(
  plan: ThreadUndoPlan,
  step: Extract<ThreadUndoStep, { readonly action: "snooze" }>,
  send: () => Promise<Result>,
): Promise<Result | "wake" | "skip"> {
  const expired = step === plan[0] ? "wake" : "skip";
  // oxlint-disable-next-line effecttsgo/global-date -- compares a wake time with the wall clock
  if (Date.parse(step.snoozedUntil) <= Date.now()) return expired;
  const result = await send();
  return result._tag === "Failure" &&
    isExpiredSnoozeRestoreFailure(Cause.squash(result.cause), step.snoozedUntil)
    ? expired
    : result;
}

export async function executeThreadUndo<Result>(
  plan: ThreadUndoPlan,
  execute: (step: ThreadUndoStep) => Promise<Result>,
  succeeded: (result: Result) => boolean,
): Promise<Result> {
  let result = await execute(plan[0]);
  for (const step of plan.slice(1)) {
    if (!succeeded(result)) return result;
    result = await execute(step);
  }
  return result;
}
