import { useAtomValue } from "@effect/atom-react";
import { environmentDistinctAddress } from "@t3tools/client-runtime/connection";
import { useGT, plural, part } from "gt-react-native";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";

import type { AppBarMenu } from "../../../components/ui/AppBar.types";
import { ENVIRONMENT_MACHINE_SYMBOLS } from "../../../components/EnvironmentMachineSymbol";
import { environmentPresentations } from "../../../state/presentation";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

/**
 * The settings scope filter, as an `AppBar` menu. A page without project settings passes
 * `projects: false`, which leaves a picked project alone and doesn't show it. `shown: false` skips
 * looking for duplicate names while the menu is not on screen.
 */
export function useSettingsEnvironmentMenu({
  projects = true,
  shown = true,
}: { readonly projects?: boolean; readonly shown?: boolean } = {}): AppBarMenu {
  const gt = useGT();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const {
    availableTargets,
    selectedTargets,
    selectedIds,
    selectAll,
    toggleEnvironment,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject,
  } = useSettingsEnvironmentFilter();
  const environments = [
    {
      id: "all",
      title: gt`All connected environments`,
      selected: selectedIds === null,
      onPress: selectAll,
    },
    ...availableTargets.map((entry) => {
      const address = shown
        ? environmentDistinctAddress(presentations, entry.environmentId)
        : undefined;
      return {
        id: `environment:${entry.environmentId}`,
        title: entry.label,
        icon: ENVIRONMENT_MACHINE_SYMBOLS[resolveEnvironmentMachineKind(entry.serverConfig)],
        // The address already tells most apart; the ID is for ones without their own.
        subtitle: address === entry.environmentId ? address : (entry.displayUrl ?? undefined),
        selected: selectedIds === null || selectedIds.has(entry.environmentId),
        onPress: () => toggleEnvironment(entry.environmentId),
      };
    }),
  ];
  return {
    title: projects
      ? gt`Filter settings environments and projects`
      : gt`Filter settings environments`,
    icon:
      selectedIds === null && (!projects || selectedProjectKey === null)
        ? "line.3.horizontal.decrease"
        : "line.3.horizontal.decrease.circle.fill",
    items: !projects
      ? environments
      : [
          {
            id: "environments",
            title:
              selectedIds === null
                ? gt`All environments`
                : gt`${plural(
                    { count: selectedTargets.length },
                    {
                      one: part`${{ count: selectedTargets.length }} environment`,
                      other: part`${{ count: selectedTargets.length }} environments`,
                    },
                  )}`,
            items: environments,
          },
          {
            id: "projects",
            title:
              selectableProjectGroups.find((group) => group.key === selectedProjectKey)?.label ??
              (selectedProjectKey === null ? gt`All projects` : gt`Unavailable project`),
            items: [
              {
                id: "project:all",
                title: gt`All projects`,
                selected: selectedProjectKey === null,
                onPress: () => selectProject(null),
              },
              ...selectableProjectGroups.map((group) => ({
                id: `project:${group.key}`,
                title: group.archived ? gt`${{ project: group.label }} · Archived` : group.label,
                selected: selectedProjectKey === group.key,
                onPress: () => selectProject(group.key),
              })),
            ],
          },
        ],
  };
}
