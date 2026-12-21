import type { ProviderInstanceId } from "@t3tools/contracts";

/**
 * Move one visible provider id while preserving the absolute slots of any hidden
 * or disabled providers present in `allIds`.
 */
export function moveProviderOrder(
  allIds: ReadonlyArray<ProviderInstanceId>,
  visibleIds: ReadonlyArray<ProviderInstanceId>,
  fromIndex: number,
  toIndex: number,
): Array<ProviderInstanceId> {
  if (
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visibleIds.length ||
    toIndex >= visibleIds.length
  ) {
    return [...new Set([...allIds, ...visibleIds])];
  }

  const reorderedVisible = [...visibleIds];
  const [moved] = reorderedVisible.splice(fromIndex, 1);
  if (moved === undefined) {
    return [...new Set([...allIds, ...visibleIds])];
  }
  reorderedVisible.splice(toIndex, 0, moved);

  const visibleSet = new Set(visibleIds);
  const combined = [...new Set([...allIds, ...visibleIds])];
  let visibleCursor = 0;
  return combined.map((id) => (visibleSet.has(id) ? reorderedVisible[visibleCursor++]! : id));
}

/**
 * Show an optimistic reorder until saved provider ids match it or the set of
 * visible providers changes.
 */
export function pendingProviderOrder(
  pending: ReadonlyArray<string> | null,
  savedIds: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  if (pending === null || pending.length !== savedIds.length) return null;
  const saved = new Set(savedIds);
  if (!pending.every((id) => saved.has(id))) return null;
  return pending.some((id, index) => id !== savedIds[index]) ? pending : null;
}
