import type { EnvironmentId } from "@t3tools/contracts";

import { useDevicePluginPreference, usePluginPreferences } from "./usePluginPreference";

export function usePluginOrdering(environmentId: EnvironmentId) {
  const extension = usePluginPreferences(environmentId, "providerOrdering")[0];
  const [stored, setStored] = useDevicePluginPreference(
    `provider-order:${environmentId}:${extension?.manifest.id ?? ""}`,
  );
  let order: readonly string[] = [];
  try {
    const decoded: unknown = JSON.parse(stored || "[]");
    if (Array.isArray(decoded)) {
      order = decoded.filter((value): value is string => typeof value === "string");
    }
  } catch {
    // A stale or malformed preference leaves the list in its original order.
  }

  return {
    label: extension?.value.label,
    sorted<A extends { instanceId: string }>(rows: readonly A[]) {
      if (!extension || order.length === 0) return rows;
      const indices = new Map(order.map((id, index) => [id, index]));
      return rows.toSorted(
        (a, b) => (indices.get(a.instanceId) ?? Infinity) - (indices.get(b.instanceId) ?? Infinity),
      );
    },
    move(ids: readonly string[], index: number, offset: -1 | 1) {
      const target = index + offset;
      if (!extension || target < 0 || target >= ids.length) return;
      const next = [...ids];
      [next[index], next[target]] = [next[target]!, next[index]!];
      setStored(JSON.stringify(next));
    },
  };
}
