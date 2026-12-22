import { useAtomValue } from "@effect/atom-react";
import {
  type ClientSettings,
  type EnvironmentId,
  type EnvironmentMachineKind,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";

import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useClientSettings } from "../hooks/useSettings";
import { environmentDisplayLabel } from "@t3tools/client-runtime/connection";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
import { usePrimaryEnvironmentId, useReplacedEnvironments } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { projectIconFallbacksByKeyAtom } from "../state/projects";
import { sortLogicalProjectsByRanks, useProjectSortRanks } from "../hooks/useSidebarProjectGroups";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { orderItemsByPreferredIds } from "./Sidebar.logic";

interface EnvironmentLocationSource {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly isLocal: boolean;
  readonly machine: EnvironmentMachineKind;
}

function sameLocationSources(
  left: ReadonlyArray<EnvironmentLocationSource>,
  right: ReadonlyArray<EnvironmentLocationSource>,
): boolean {
  return (
    left.length === right.length &&
    left.every((source, index) => {
      const other = right[index];
      return (
        other !== undefined &&
        other.environmentId === source.environmentId &&
        other.label === source.label &&
        other.isPrimary === source.isPrimary &&
        other.isLocal === source.isLocal &&
        other.machine === source.machine
      );
    })
  );
}

// Only what the palette shows of each environment, so a settings or keybindings push does not
// rebuild every palette row.
const environmentLocationSourcesAtom = Atom.make((get) =>
  [...get(environmentPresentations.presentationsAtom)].map(
    ([environmentId, presentation]): EnvironmentLocationSource => {
      const isPrimary = presentation.entry.target._tag === "PrimaryConnectionTarget";
      return {
        environmentId,
        label: presentation.entry.target.label,
        isPrimary,
        isLocal: isPrimary || isDesktopLocalConnectionTarget(presentation.entry.target),
        machine: resolveEnvironmentMachineKind(presentation.serverConfig),
      };
    },
  ),
).pipe(
  Atom.withEquality(sameLocationSources),
  Atom.withLabel("command-palette:environment-locations"),
);

// Each helper reads its own source hook so the compiler caches the derived value on that
// source. Taking the source as an argument instead leaves the helper hook-free, and the
// compiler then treats it as a plain function and caches nothing.
export function useEnvironmentLookups() {
  const gt = useGT();
  const m = useMessages();
  const replaced = useReplacedEnvironments();
  const sources = useAtomValue(environmentLocationSourcesAtom).map((source) => ({
    ...source,
    label: environmentDisplayLabel(source.label, replaced.has(source.environmentId), m),
  }));
  const environmentLabelById = new Map(
    sources.map((source) => [source.environmentId, source.label] as const),
  );
  const projectEnvironmentLocationById = new Map(
    sources.map(
      (source) =>
        [
          source.environmentId,
          {
            kind: source.isLocal ? "local" : "remote",
            label: source.isPrimary
              ? gt({ context: "machine location" })`Local`
              : source.isLocal
                ? gt`${{ label: source.label }} (Local)`
                : source.label,
            machine: source.machine,
          },
        ] as const,
    ),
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
