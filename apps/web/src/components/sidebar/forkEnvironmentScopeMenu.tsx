import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { MonitorIcon } from "lucide-react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import type { useSidebarEnvironmentScope } from "./useSidebarEnvironmentScope";

export type SidebarEnvironmentScope = ReturnType<typeof useSidebarEnvironmentScope>;
export type SidebarEnvironmentScopeItem = SidebarEnvironmentScope["items"][number];

export function environmentScopeItemsByKey(
  scope: SidebarEnvironmentScope | undefined,
): ReadonlyMap<string, SidebarEnvironmentScopeItem> {
  return new Map((scope?.items ?? []).map((item) => [item.value, item] as const));
}

export function forkScopeFilterLabel(
  scope: SidebarEnvironmentScope,
  hasEnvironments: boolean,
  scopedProjectGroups: readonly { readonly displayName: string }[],
) {
  const filterLabel = hasEnvironments
    ? "Filter threads by environment or project"
    : "Filter threads by project";
  const filters = [scope.label, ...scopedProjectGroups.map((project) => project.displayName)]
    .filter(Boolean)
    .join(", ");
  return { filterLabel, filters };
}

export function EnvironmentScopeIcon({
  environmentId,
  environmentMachineById,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
}) {
  return environmentId === null ? (
    <MonitorIcon className="size-4" />
  ) : (
    <EnvironmentMachineIcon
      kind={environmentMachineById.get(environmentId) ?? "server"}
      className="size-4"
    />
  );
}

export function useCloseOnSidebarCollapse(
  onSidebarCollapse: ((listener: () => void) => () => void) | undefined,
  close: () => void,
) {
  return useStableCallback((node: HTMLDivElement | null) =>
    node && onSidebarCollapse ? onSidebarCollapse(close) : undefined,
  );
}
