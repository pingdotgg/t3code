/**
 * Moves one listed provider within the full order. Providers the list does not show keep
 * their slots, so a disabled provider is back where it was once it is enabled again.
 */
export function moveProviderOrder(
  order: ReadonlyArray<string>,
  listedIds: ReadonlyArray<string>,
  fromIndex: number,
  toIndex: number,
): Array<string> {
  const inList = (index: number) => index >= 0 && index < listedIds.length;
  if (!inList(fromIndex) || !inList(toIndex)) return [...order];
  const moved = [...listedIds];
  moved.splice(toIndex, 0, ...moved.splice(fromIndex, 1));
  const listed = new Set(listedIds);
  let next = 0;
  return order.map((id) => (listed.has(id) ? moved[next++]! : id));
}

/** A reorder shown ahead of the server. `saved` turns true once its own save has succeeded. */
export interface PendingProviderOrder {
  readonly order: ReadonlyArray<string>;
  readonly saved: boolean;
}

/**
 * The order to show in place of the saved one, or null once the save has succeeded and the
 * saved order is the one it wrote. An equal saved order proves nothing before that: undoing a
 * move writes the order the server still has, and the first move's echo would show as the latest.
 */
export function heldProviderOrder(
  pending: PendingProviderOrder | null,
  savedOrder: ReadonlyArray<string>,
): ReadonlyArray<string> | null {
  if (pending === null) return null;
  const landed =
    pending.saved &&
    pending.order.length === savedOrder.length &&
    pending.order.every((id, index) => id === savedOrder[index]);
  return landed ? null : pending.order;
}

/** The pending order after `mine` finished saving. A newer move owns it by then and is kept. */
export function settleProviderOrder(
  current: PendingProviderOrder | null,
  mine: PendingProviderOrder,
  succeeded: boolean,
): PendingProviderOrder | null {
  if (current !== mine) return current;
  return succeeded ? { ...mine, saved: true } : null;
}
