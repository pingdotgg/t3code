import { useAtomValue } from "@effect/atom-react";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { useClientSettings } from "./useSettings";
import { useEnvironments, usePrimaryEnvironmentId } from "../state/environments";
import { useProjects, useAllEnvironmentProjectSnapshotsReady } from "../state/entities";
import { environmentProjects } from "../state/projects";
import { useUiStateStore } from "../uiStateStore";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScopeKeys,
  resolveSidebarScopeProjectKeys,
} from "../sidebarProjectGrouping";

const selectGrouping = (settings: ClientSettings) => ({
  sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
  sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
});

export function useSidebarProjectScope() {
  const projects = useProjects();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const clientSettings = useClientSettings(selectGrouping);
  const persistedProjectScopeKeys = useUiStateStore((store) => store.sidebarProjectScopeKeys);
  const allProjectSnapshotsReady = useAllEnvironmentProjectSnapshotsReady();
  const allProjectConfigsReady = useAtomValue(environmentProjects.projectConfigsReadyAtom);
  const scopeGroups = buildSidebarProjectSnapshots({
    projects,
    settings: clientSettings,
    primaryEnvironmentId,
    groupScratchProjects: true,
    resolveEnvironmentLabel: () => null,
  });
  const archivedProjectKeys = new Set(
    scopeGroups.filter((group) => group.archived).map((group) => group.projectKey),
  );
  const projectScopeKeys = resolveSidebarProjectScopeKeys({
    groups: scopeGroups,
    environmentIds: environments.map((environment) => environment.environmentId),
    keys: persistedProjectScopeKeys,
    settings: clientSettings,
    canClearMissingScope: allProjectSnapshotsReady && allProjectConfigsReady,
  }).filter((key) => !archivedProjectKeys.has(key));
  const scopedProjectKeys = resolveSidebarScopeProjectKeys({
    groups: scopeGroups,
    keys: projectScopeKeys,
  });
  const scopedProjectRefs =
    scopedProjectKeys === null
      ? null
      : scopeGroups
          .flatMap((group) => group.memberProjectRefs)
          .filter((ref) => scopedProjectKeys.has(`${ref.environmentId}:${ref.projectId}`));
  return { projectScopeKeys, scopedProjectKeys, scopedProjectRefs };
}
