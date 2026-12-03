import {
  draftRouteIdentity,
  type NewTaskDraftRouteParams,
} from "../../features/threads/thread-route-state";

let pendingClassicDraftIdentity: string | null = null;

export function stagePendingClassicDraft(draft: NewTaskDraftRouteParams): void {
  pendingClassicDraftIdentity = draftRouteIdentity(draft);
}

/**
 * Consumes a one-shot Classic-thread handoff from a standalone project picker
 * (`NewTaskProject` opened without an active draft route). Always clears the
 * pending marker on the next navigation state change so cancelled flows cannot leak.
 */
export function applyPendingClassicDraft<T extends { readonly classicThread: boolean }>(
  kept: ReadonlyArray<readonly [string, T]>,
  liveFlowKeys: ReadonlySet<string>,
  initialState: T,
): Record<string, T> | null {
  const pending = pendingClassicDraftIdentity;
  if (pending === null) return null;
  pendingClassicDraftIdentity = null;
  const suffix = `:${pending}`;
  for (const flowKey of liveFlowKeys) {
    if (flowKey.endsWith(suffix)) {
      const next: Record<string, T> = Object.fromEntries(kept);
      next[flowKey] = { ...(next[flowKey] ?? initialState), classicThread: true };
      return next;
    }
  }
  return null;
}
