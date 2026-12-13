import {
  isProviderDriverKind,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ServerProvider,
  type UsageProviderKind,
} from "@t3tools/contracts";

export interface ProviderOrderEnvironmentSource {
  readonly providerInstanceOrder?: readonly ProviderInstanceId[] | undefined;
  readonly providers?: ReadonlyArray<Pick<ServerProvider, "instanceId" | "driver">> | undefined;
  readonly providerInstances?:
    | Readonly<Record<string, Pick<ProviderInstanceConfig, "driver">>>
    | undefined;
}

/** Deduplicate provider instance IDs preserving first occurrence and dropping blank entries. */
export function normalizeProviderInstanceOrder(
  order: readonly ProviderInstanceId[] | undefined,
): readonly ProviderInstanceId[] {
  if (!order || order.length === 0) return [];
  const seen = new Set<ProviderInstanceId>();
  const normalized: ProviderInstanceId[] = [];
  for (const id of order) {
    if (id.trim().length === 0 || seen.has(id)) continue;
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

/** Sort items by `order` first, then keep unranked items in their original relative order. */
export function sortByProviderInstanceOrder<T extends { readonly instanceId: ProviderInstanceId }>(
  items: readonly T[],
  order: readonly ProviderInstanceId[] | undefined,
): readonly T[] {
  const normalizedOrder = normalizeProviderInstanceOrder(order);
  if (normalizedOrder.length === 0 || items.length <= 1) return [...items];

  const rankById = new Map<ProviderInstanceId, number>();
  for (const [index, id] of normalizedOrder.entries()) {
    rankById.set(id, index);
  }

  const ranked: Array<{ readonly item: T; readonly rank: number; readonly index: number }> = [];
  const unranked: T[] = [];
  for (const [index, item] of items.entries()) {
    const rank = rankById.get(item.instanceId);
    if (rank === undefined) {
      unranked.push(item);
    } else {
      ranked.push({ item, rank, index });
    }
  }
  ranked.sort((left, right) => left.rank - right.rank || left.index - right.index);
  return [...ranked.map((entry) => entry.item), ...unranked];
}

/**
 * Reorder a dragged item within `visibleInstanceIds` while keeping hidden or
 * disabled entries in `currentOrder` at their relative positions.
 */
export function reorderProviderInstanceOrder(
  currentOrder: readonly ProviderInstanceId[] | undefined,
  visibleInstanceIds: readonly ProviderInstanceId[],
  fromIndex: number,
  toIndex: number,
): readonly ProviderInstanceId[] {
  if (
    !Number.isInteger(fromIndex) ||
    !Number.isInteger(toIndex) ||
    fromIndex === toIndex ||
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= visibleInstanceIds.length ||
    toIndex >= visibleInstanceIds.length
  ) {
    return normalizeProviderInstanceOrder(currentOrder);
  }

  const movedId = visibleInstanceIds[fromIndex]!;
  const targetId = visibleInstanceIds[toIndex]!;
  if (movedId.trim().length === 0 || targetId.trim().length === 0 || movedId === targetId) {
    return normalizeProviderInstanceOrder(currentOrder);
  }

  const base = [
    ...normalizeProviderInstanceOrder([...(currentOrder ?? []), ...visibleInstanceIds]),
  ];
  const movedPos = base.indexOf(movedId);
  if (movedPos !== -1) {
    base.splice(movedPos, 1);
  }
  const targetPos = base.indexOf(targetId);
  if (targetPos === -1) {
    return normalizeProviderInstanceOrder(currentOrder);
  }
  base.splice(fromIndex > toIndex ? targetPos : targetPos + 1, 0, movedId);
  return normalizeProviderInstanceOrder(base);
}

/** Derive unique provider driver order across environment sources, followed by fallback drivers. */
export function deriveProviderDriverOrder(
  sources: readonly ProviderOrderEnvironmentSource[],
  fallbackDrivers: readonly ProviderDriverKind[] = [],
): readonly ProviderDriverKind[] {
  const seen = new Set<ProviderDriverKind>();
  const ordered: ProviderDriverKind[] = [];
  const addDriver = (driver: ProviderDriverKind | undefined) => {
    if (driver === undefined || seen.has(driver)) return;
    seen.add(driver);
    ordered.push(driver);
  };

  for (const source of sources) {
    const driverByInstanceId = new Map<string, ProviderDriverKind>();
    for (const [id, instance] of Object.entries(source.providerInstances ?? {})) {
      driverByInstanceId.set(id, instance.driver);
    }
    for (const provider of source.providers ?? []) {
      driverByInstanceId.set(provider.instanceId, provider.driver);
    }

    for (const id of normalizeProviderInstanceOrder(source.providerInstanceOrder)) {
      addDriver(driverByInstanceId.get(id) ?? (isProviderDriverKind(id) ? id : undefined));
    }
    for (const provider of source.providers ?? []) {
      addDriver(provider.driver);
    }
    for (const [, instance] of Object.entries(source.providerInstances ?? {})) {
      addDriver(instance.driver);
    }
  }

  for (const driver of fallbackDrivers) {
    addDriver(driver);
  }
  return ordered;
}

/** Derive unique usage provider order from environment provider ordering and fallback entries. */
export function deriveUsageProviderOrder(
  sources: readonly ProviderOrderEnvironmentSource[],
  fallbackOrder: readonly UsageProviderKind[],
): readonly UsageProviderKind[] {
  const usageByDriver = new Map<string, UsageProviderKind>(
    fallbackOrder.map((provider) => [provider, provider]),
  );
  usageByDriver.set("claudeAgent", "claude");

  const seen = new Set<UsageProviderKind>();
  const ordered: UsageProviderKind[] = [];
  const addUsageProvider = (provider: UsageProviderKind | undefined) => {
    if (provider === undefined || seen.has(provider)) return;
    seen.add(provider);
    ordered.push(provider);
  };

  for (const driver of deriveProviderDriverOrder(sources)) {
    addUsageProvider(usageByDriver.get(driver));
  }
  for (const provider of fallbackOrder) {
    addUsageProvider(provider);
  }
  return ordered;
}
