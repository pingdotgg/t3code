import { useAtomValue } from "@effect/atom-react";
import type { ClientSettings, EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";

import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useClientSettings } from "../hooks/useSettings";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
import { useEnvironmentMachines, usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { projectIconFallbacksByKeyAtom } from "../state/projects";
import { sortLogicalProjectsByRanks, useProjectSortRanks } from "../hooks/useSidebarProjectGroups";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { orderItemsByPreferredIds } from "./Sidebar.logic";

type EnvironmentTarget = {
  readonly label: string;
  readonly local: "primary" | "desktop" | null;
};

function sameEnvironmentTargets(
  left: ReadonlyMap<EnvironmentId, EnvironmentTarget>,
  right: ReadonlyMap<EnvironmentId, EnvironmentTarget>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [environmentId, target] of left) {
    const other = right.get(environmentId);
    if (other === undefined || other.label !== target.label || other.local !== target.local) {
      return false;
    }
  }
  return true;
}

// Only what the palette shows of each environment, so a server config push that leaves
// those alone does not rebuild every palette row.
const environmentTargetsAtom = Atom.make((get) => {
  const targets = new Map<EnvironmentId, EnvironmentTarget>();
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    const target = presentation.entry.target;
    targets.set(environmentId, {
      label: target.label,
      local:
        target._tag === "PrimaryConnectionTarget"
          ? "primary"
          : isDesktopLocalConnectionTarget(target)
            ? "desktop"
            : null,
    });
  }
  return targets;
}).pipe(
  Atom.withEquality(sameEnvironmentTargets),
  Atom.withLabel("command-palette:environment-targets"),
);

// Each helper reads its own source hook so the compiler caches the derived value on that
// source. Taking the source as an argument instead leaves the helper hook-free, and the
// compiler then treats it as a plain function and caches nothing.
export function useEnvironmentLookups() {
  const gt = useGT();
  const targets = useAtomValue(environmentTargetsAtom);
  const machineById = useEnvironmentMachines();
  const environmentLabelById = new Map(
    [...targets].map(([environmentId, target]) => [environmentId, target.label] as const),
  );
  const projectEnvironmentLocationById = new Map(
    [...targets].map(([environmentId, target]) => [
      environmentId,
      {
        kind: target.local === null ? "remote" : "local",
        label:
          target.local === "primary"
            ? gt({ context: "machine location" })`Local`
            : target.local === "desktop"
              ? gt`${{ label: target.label }} (Local)`
              : target.label,
        machine: machineById.get(environmentId) ?? "server",
      } as const,
    ]),
  );
  return { environmentLabelById, projectEnvironmentLocationById };
}

export function useProjectLookups() {
  const projects = useProjects();
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const projectIconFallbacksByKey = useAtomValue(projectIconFallbacksByKeyAtom(groupingSettings));
  const projectByKey = new Map(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  return { projectByKey, projectIconFallbacksByKey };
}

export const selectCommandPaletteClientSettings = (settings: ClientSettings) => ({
  sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
  sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
  sidebarProjectSortOrder: settings.sidebarProjectSortOrder,
  sidebarThreadSortOrder: settings.sidebarThreadSortOrder,
});

export function useSortedProjectGroups(environmentLabelById: ReadonlyMap<EnvironmentId, string>) {
  const resolve = useMessages();
  const projects = useProjects();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const clientSettings = useClientSettings(selectCommandPaletteClientSettings);
  const ranks = useProjectSortRanks(clientSettings.sidebarProjectSortOrder, "all");
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = {
    sidebarProjectGroupingMode: clientSettings.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: clientSettings.sidebarProjectGroupingOverrides,
  };
  const orderedProjects = orderItemsByPreferredIds({
    items: projects,
    preferredIds: projectOrder,
    getId: getProjectOrderKey,
    getPreferenceIds: (project) => [
      getProjectOrderKey(project),
      legacyProjectCwdPreferenceKey(project.workspaceRoot),
    ],
  });
  const unsortedProjectGroups = buildSidebarProjectSnapshots(
    {
      projects: clientSettings.sidebarProjectSortOrder === "manual" ? orderedProjects : projects,
      settings: projectGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) => environmentLabelById.get(environmentId) ?? null,
    },
    resolve,
  );
  return sortLogicalProjectsByRanks(unsortedProjectGroups, ranks);
}
