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

export interface ProviderOrderSave {
  /** Full provider order sent to the server, preserving hidden/disabled provider slots. */
  readonly order: ReadonlyArray<ProviderInstanceId>;
  /** Key matching `providerOrderKey(settings.providerOrder)` once this save lands. */
  readonly key: string;
  /** The server accepted it; only its config stream echo is outstanding. */
  readonly replied?: true;
  /** Another writer changed the order while this save was in flight. */
  readonly raced?: true;
}

export function providerOrderKey(order: ReadonlyArray<string>): string {
  return order.join("\0");
}

/**
 * Reconcile queued local saves when `settings.providerOrder` changes on the config stream.
 * A matching echo settles its save and every earlier one while keeping newer saves active;
 * an unrelated remote change drops replied saves and marks in-flight saves raced.
 */
export function pendingProviderOrderSaves(
  saves: ReadonlyArray<ProviderOrderSave>,
  storedKey: string,
): ReadonlyArray<ProviderOrderSave> {
  const echoed = saves.findLastIndex((entry) => entry.key === storedKey);
  if (echoed >= 0) return saves.slice(echoed + 1);
  return saves.flatMap((entry) => (entry.replied ? [] : [{ ...entry, raced: true as const }]));
}

/** Drop a failed or raced save; keep an accepted save until its config stream echo arrives. */
export function settleProviderOrderSave(
  saves: ReadonlyArray<ProviderOrderSave>,
  sent: ProviderOrderSave,
  saved: boolean,
): ReadonlyArray<ProviderOrderSave> {
  return saves.flatMap((entry) =>
    entry.order !== sent.order
      ? [entry]
      : saved && !entry.raced
        ? [{ ...entry, replied: true as const }]
        : [],
  );
}
