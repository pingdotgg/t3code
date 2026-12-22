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
