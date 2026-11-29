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
  | { readonly action: "settle"; readonly settledAt?: string }
  | { readonly action: "pin"; readonly orderKey?: string }
  | { readonly action: "reorderActive"; readonly orderKey: string }
  | { readonly action: "snooze"; readonly snoozedUntil: string };

export type ThreadUndoPlan = readonly [ThreadUndoStep, ...ThreadUndoStep[]];

export function planThreadUndo(
  action: "settle" | "snooze" | "unpin",
  thread?: {
    readonly pinnedAt?: string | null;
    readonly pinOrderKey?: string | null;
    readonly activeOrderKey?: string | null;
    readonly unsettledAt?: string | null;
    readonly snoozedUntil?: string | null;
    readonly settledOverride?: "settled" | "active" | null;
    readonly settledAt?: string | null;
  } | null,
): ThreadUndoPlan {
  if (action === "snooze") {
    // Snoozing un-settles a settled thread on the server, so Undo settles it again.
    return thread?.settledOverride === "settled"
      ? [
          { action: "unsnooze" },
          {
            action: "settle",
            ...(thread.settledAt != null ? { settledAt: thread.settledAt } : {}),
          },
        ]
      : [{ action: "unsnooze" }];
  }
  const pin: ThreadUndoStep = {
    action: "pin",
    ...(thread?.pinOrderKey != null ? { orderKey: thread.pinOrderKey } : {}),
  };
  // Pinning clears snooze on the server; restore it after restoring pin placement.
  const snooze =
    thread?.snoozedUntil != null
      ? [{ action: "snooze" as const, snoozedUntil: thread.snoozedUntil }]
      : [];
  if (action === "unpin") return [pin, ...snooze];
  // Settling clears a manual active position; pinned threads are placed by their pin instead.
  const placement: ThreadUndoStep[] =
    thread?.pinnedAt != null
      ? [pin]
      : thread?.activeOrderKey != null
        ? [{ action: "reorderActive", orderKey: thread.activeOrderKey }]
        : [];
  const unsettle: ThreadUndoStep =
    thread == null
      ? { action: "unsettle" }
      : { action: "unsettle", restoreUnsettledAt: thread.unsettledAt ?? null };
  return [unsettle, ...placement, ...snooze];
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

export async function executeThreadUndo<Result>(
  plan: ThreadUndoPlan,
  execute: (step: ThreadUndoStep) => Promise<Result>,
  succeeded: (result: Result) => boolean,
): Promise<Result> {
  let result = await execute(plan[0]);
  for (const step of plan.slice(1)) {
    if (!succeeded(result)) return result;
    // A snooze can expire before Undo runs, and the server rejects an expired restore.
    // @effect-diagnostics-next-line globalDate:off
    if (step.action === "snooze" && Date.parse(step.snoozedUntil) <= Date.now()) continue;
    result = await execute(step);
  }
  return result;
}
