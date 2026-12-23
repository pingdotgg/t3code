const operationsByDraftKey = new Map<string, Set<AbortController>>();
const followedDraftKeys = new WeakMap<AbortSignal, string>();

function addOperation(draftKey: string, controller: AbortController): void {
  const operations = operationsByDraftKey.get(draftKey) ?? new Set();
  operations.add(controller);
  operationsByDraftKey.set(draftKey, operations);
}

export function hasComposerDraftOperations(draftKey: string): boolean {
  return operationsByDraftKey.has(draftKey);
}

/**
 * Async work that writes into one draft (a context import, a picker) starts here. Discarding the
 * draft, or moving the composer off it, aborts the work so nothing lands in a draft the user left.
 * Work that `followsDraft` moves with the draft's content; `followedDraftKey` says where to write.
 */
export function startComposerDraftOperation(
  draftKey: string,
  options?: { readonly followsDraft?: boolean },
): {
  readonly signal: AbortSignal;
  readonly finish: () => void;
} {
  const controller = new AbortController();
  addOperation(draftKey, controller);
  if (options?.followsDraft) followedDraftKeys.set(controller.signal, draftKey);
  return {
    signal: controller.signal,
    finish: () => {
      const key = followedDraftKeys.get(controller.signal) ?? draftKey;
      const operations = operationsByDraftKey.get(key);
      if (operations?.delete(controller) && operations.size === 0) {
        operationsByDraftKey.delete(key);
      }
    },
  };
}

export function followedDraftKey(signal: AbortSignal): string | undefined {
  return followedDraftKeys.get(signal);
}

/** Work that does not follow its draft stays on `from`, for the caller to abort. */
export function moveComposerDraftOperations(from: string, to: string): void {
  const operations = operationsByDraftKey.get(from);
  if (!operations) return;
  for (const controller of operations) {
    if (!followedDraftKeys.has(controller.signal)) continue;
    operations.delete(controller);
    followedDraftKeys.set(controller.signal, to);
    addOperation(to, controller);
  }
  if (operations.size === 0) operationsByDraftKey.delete(from);
}

export function abortComposerDraftOperations(draftKey: string): void {
  const operations = operationsByDraftKey.get(draftKey);
  if (!operations) return;
  operationsByDraftKey.delete(draftKey);
  for (const controller of operations) controller.abort();
}

export function abortComposerDraftOperationsWhere(matches: (draftKey: string) => boolean): void {
  // Deleting the current entry while iterating a Map is safe.
  for (const draftKey of operationsByDraftKey.keys()) {
    if (matches(draftKey)) abortComposerDraftOperations(draftKey);
  }
}
