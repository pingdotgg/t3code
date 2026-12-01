interface ComposerDraftOperation {
  readonly controller: AbortController;
  readonly movable: boolean;
  draftKey: string;
}

const operationsByDraftKey = new Map<string, Set<ComposerDraftOperation>>();

/**
 * Async work that writes into one draft (a context import, a picker) starts
 * here. Whoever discards that draft or moves the composer off it aborts the
 * work, so a late result never lands in a draft the user has left. A `movable`
 * operation reads `draftKey()` when it lands, so it can follow its content elsewhere.
 */
export function startComposerDraftOperation(
  draftKey: string,
  options?: { readonly movable?: boolean },
): {
  readonly signal: AbortSignal;
  readonly draftKey: () => string;
  readonly finish: () => void;
} {
  const operation: ComposerDraftOperation = {
    controller: new AbortController(),
    movable: options?.movable === true,
    draftKey,
  };
  track(operation);
  return {
    signal: operation.controller.signal,
    draftKey: () => operation.draftKey,
    finish: () => {
      const operations = operationsByDraftKey.get(operation.draftKey);
      if (!operations?.delete(operation)) return;
      if (operations.size === 0) operationsByDraftKey.delete(operation.draftKey);
    },
  };
}

function track(operation: ComposerDraftOperation): void {
  const operations = operationsByDraftKey.get(operation.draftKey) ?? new Set();
  operations.add(operation);
  operationsByDraftKey.set(operation.draftKey, operations);
}

export function hasMovableComposerDraftOperations(draftKey: string): boolean {
  for (const operation of operationsByDraftKey.get(draftKey) ?? []) {
    if (operation.movable) return true;
  }
  return false;
}

/** Sends the draft's movable operations to `targetKey`; the rest stay to be aborted with it. */
export function moveComposerDraftOperations(sourceKey: string, targetKey: string): void {
  const operations = operationsByDraftKey.get(sourceKey);
  if (!operations) return;
  for (const operation of operations) {
    if (!operation.movable) continue;
    operations.delete(operation);
    operation.draftKey = targetKey;
    track(operation);
  }
  if (operations.size === 0) operationsByDraftKey.delete(sourceKey);
}

export function abortComposerDraftOperations(draftKey: string): void {
  const operations = operationsByDraftKey.get(draftKey);
  if (!operations) return;
  operationsByDraftKey.delete(draftKey);
  for (const operation of operations) operation.controller.abort();
}

export function abortComposerDraftOperationsWhere(matches: (draftKey: string) => boolean): void {
  // Deleting the current entry while iterating a Map is safe.
  for (const draftKey of operationsByDraftKey.keys()) {
    if (matches(draftKey)) abortComposerDraftOperations(draftKey);
  }
}
