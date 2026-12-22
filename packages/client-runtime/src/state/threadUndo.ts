import type { AsyncResult } from "effect/reactivity";

import { effectiveSnoozed, type ThreadSnoozeShell } from "./threadSettled.ts";

// Shared across hook instances so sidebar, header and menu actions invalidate each other.
const currentActions = new Map<string, symbol>();
const listeners = new Set<() => void>();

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

export type ThreadUndoStep =
  | { readonly action: "unsettle"; readonly restoreUnsettledAt?: string | null }
  | { readonly action: "unsnooze" }
  | { readonly action: "pin"; readonly orderKey?: string }
  | { readonly action: "reorderActive"; readonly orderKey: string }
  | { readonly action: "snooze"; readonly snoozedUntil: string };

export type ThreadUndoPlan = readonly [ThreadUndoStep, ...ThreadUndoStep[]];

type ThreadUndoSource = {
  readonly pinnedAt?: string | null;
  readonly pinOrderKey?: string | null;
  readonly activeOrderKey?: string | null;
  readonly unsettledAt?: string | null;
} & Partial<ThreadSnoozeShell>;

/** The snooze to put back, or null when the thread was awake, such as after an early wake. */
function restorableSnooze(
  thread: ThreadUndoSource | null | undefined,
  now: string,
): readonly [Extract<ThreadUndoStep, { readonly action: "snooze" }>] | null {
  if (thread?.snoozedUntil == null) return null;
  const shell = {
    ...thread,
    hasPendingApprovals: thread.hasPendingApprovals ?? false,
    hasPendingUserInput: thread.hasPendingUserInput ?? false,
  };
  return effectiveSnoozed(shell, { now })
    ? [{ action: "snooze", snoozedUntil: thread.snoozedUntil }]
    : null;
}

export function planThreadUndo(
  action: "settle" | "snooze" | "unpin",
  thread?: ThreadUndoSource | null,
  // @effect-diagnostics-next-line globalDate:off -- synchronous planner; tests inject the time
  now = new Date().toISOString(),
): ThreadUndoPlan {
  const snooze = restorableSnooze(thread, now);
  if (action === "snooze") return snooze ?? [{ action: "unsnooze" }];
  const pin: ThreadUndoStep = {
    action: "pin",
    ...(thread?.pinOrderKey != null ? { orderKey: thread.pinOrderKey } : {}),
  };
  // Pinning clears snooze on the server; restore it after restoring pin placement.
  if (action === "unpin") return [pin, ...(snooze ?? [])];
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
  return [unsettle, ...placement, ...(snooze ?? [])];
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
  const outcome = step === plan[0] ? "wake" : "skip";
  // @effect-diagnostics-next-line globalDate:off -- compares a wake time with the wall clock
  const expired = () => Date.parse(step.snoozedUntil) <= Date.now();
  if (expired()) return outcome;
  const result = await send();
  return result._tag === "Failure" && expired() ? outcome : result;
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
