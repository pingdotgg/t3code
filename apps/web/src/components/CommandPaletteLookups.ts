import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";

import { extractSandboxNameFromCatalogEntry } from "@t3tools/client-runtime/state/sandbox-logic";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";

import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
import { useClientSettings } from "../hooks/useSettings";
import {
  getProjectOrderKey,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { useProjects } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { environmentPresentations } from "../state/presentation";
import { projectIconFallbacksByKeyAtom } from "../state/projects";
import { sortLogicalProjectsByRanks, useProjectSortRanks } from "../hooks/useSidebarProjectGroups";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { orderItemsByPreferredIds } from "./Sidebar.logic";

interface EnvironmentLocationSource {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly sandboxName: string | null;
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
        other.sandboxName === source.sandboxName &&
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
        sandboxName: extractSandboxNameFromCatalogEntry(presentation.entry),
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
  const sources = useAtomValue(environmentLocationSourcesAtom);
  const sandboxNameScript = useClientSettings((settings) => settings.sandboxNameScript);
  const environmentLabelById = new Map(
    sources.map((source) => [source.environmentId, source.label] as const),
  );
  const projectEnvironmentLocationById = new Map(
    sources.map((source) => {
      const displayLabel =
        source.sandboxName === null
          ? source.label
          : displaySandboxName(source.sandboxName, sandboxNameScript);
      return [
        source.environmentId,
        {
          kind: source.isLocal ? "local" : "remote",
          label: source.isPrimary
            ? gt({ context: "machine location" })`Local`
            : source.isLocal
              ? gt`${{ label: source.label }} (Local)`
              : source.label,
          displayLabel: source.isPrimary
            ? gt({ context: "machine location" })`Local`
            : source.isLocal
              ? gt`${{ label: displayLabel }} (Local)`
              : displayLabel,
          machine: source.machine,
        },
      ] as const;
    }),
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
  sidebarProjectGroupLinks: settings.sidebarProjectGroupLinks,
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
    sidebarProjectGroupLinks: clientSettings.sidebarProjectGroupLinks,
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
