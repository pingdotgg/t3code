const operationsByDraftKey = new Map<string, Set<AbortController>>();
const reservedAttachmentSlotsByDraftKey = new Map<string, number>();

export function reservedComposerAttachmentSlots(draftKey: string): number {
  return reservedAttachmentSlotsByDraftKey.get(draftKey) ?? 0;
}

/**
 * Reserves `count` attachment slots on `draftKey` until the returned release callback runs,
 * preventing concurrent pickers/imports from claiming slots needed by an in-flight rewind.
 */
export function reserveComposerAttachmentSlots(draftKey: string, count: number): () => void {
  if (count <= 0) return () => {};
  reservedAttachmentSlotsByDraftKey.set(
    draftKey,
    (reservedAttachmentSlotsByDraftKey.get(draftKey) ?? 0) + count,
  );
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (reservedAttachmentSlotsByDraftKey.get(draftKey) ?? 0) - count;
    if (remaining <= 0) reservedAttachmentSlotsByDraftKey.delete(draftKey);
    else reservedAttachmentSlotsByDraftKey.set(draftKey, remaining);
  };
}

export function hasComposerDraftOperations(draftKey: string): boolean {
  return operationsByDraftKey.has(draftKey);
}

/**
 * Async work that writes into one draft (a context import, a picker) starts
 * here. Whoever discards that draft or moves the composer off it aborts the
 * work, so a late result never lands in a draft the user has left.
 */
export function startComposerDraftOperation(draftKey: string): {
  readonly signal: AbortSignal;
  readonly finish: () => void;
} {
  const controller = new AbortController();
  const operations = operationsByDraftKey.get(draftKey) ?? new Set();
  operations.add(controller);
  operationsByDraftKey.set(draftKey, operations);
  return {
    signal: controller.signal,
    finish: () => {
      operations.delete(controller);
      if (operations.size === 0 && operationsByDraftKey.get(draftKey) === operations) {
        operationsByDraftKey.delete(draftKey);
      }
    },
  };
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
