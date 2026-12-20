import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation as BaseEnvironmentPresentation } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { buildProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { useLocale, useMessages } from "gt-react-native";
import {
  createContext,
  useContext,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";

import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  projectEnvironmentPresentation,
  type EnvironmentPresentation,
} from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { useProjects } from "../../state/entities";
import { useMobileProjectGroupingSettings } from "../../state/project-grouping";
import { toggleSettingsEnvironment } from "./settings-environment-filter.logic";

export type SettingsTarget = EnvironmentPresentation & {
  readonly serverConfig: NonNullable<EnvironmentPresentation["serverConfig"]>;
};

// Several mounted Settings components read the scope at once (the list, its header, a page and
// its editor), so share the derived lists across them for the same inputs.
const targetsCache = new WeakMap<object, readonly SettingsTarget[]>();
const groupsCache = new WeakMap<
  object,
  Map<string, Map<string, ReturnType<typeof buildProjectGroups>>>
>();

function connectedSettingsTargets(
  presentations: ReadonlyMap<EnvironmentId, BaseEnvironmentPresentation>,
) {
  let targets = targetsCache.get(presentations);
  if (!targets) {
    targets = [...presentations].flatMap(([environmentId, presentation]) =>
      presentation.connection.phase === "connected" && presentation.serverConfig !== null
        ? [
            {
              ...projectEnvironmentPresentation(environmentId, presentation),
              serverConfig: presentation.serverConfig,
            },
          ]
        : [],
    );
    targetsCache.set(presentations, targets);
  }
  return targets;
}

/** Every connected environment with its config, for pages that list them all. */
export function useConnectedSettingsTargets(): readonly SettingsTarget[] {
  return connectedSettingsTargets(useAtomValue(environmentPresentations.presentationsAtom));
}

function settingsProjectGroups(
  projects: Parameters<typeof buildProjectGroups>[0]["projects"],
  groupingMode: Parameters<typeof buildProjectGroups>[0]["settings"]["sidebarProjectGroupingMode"],
  resolve: MessageResolver,
  locale: string,
) {
  let byLocale = groupsCache.get(projects);
  if (!byLocale) groupsCache.set(projects, (byLocale = new Map()));
  let byMode = byLocale.get(locale);
  if (!byMode) byLocale.set(locale, (byMode = new Map()));
  let groups = byMode.get(groupingMode);
  if (!groups) {
    groups = [
      ...buildProjectGroups(
        {
          projects,
          settings: {
            sidebarProjectGroupingMode: groupingMode,
            sidebarProjectGroupingOverrides: {},
          },
        },
        resolve,
      ),
    ].sort((left, right) => left.label.localeCompare(right.label, locale));
    byMode.set(groupingMode, groups);
  }
  return groups;
}

interface SettingsEnvironmentSelection {
  readonly selectedIds: ReadonlySet<EnvironmentId> | null;
  readonly selectedProjectKey: string | null;
  readonly setSelectedIds: Dispatch<SetStateAction<ReadonlySet<EnvironmentId> | null>>;
  readonly selectProject: (projectKey: string | null) => void;
  /** The selection as of now, for async work that outlives the render it started in. */
  readonly getSelectedProjectKey: () => string | null;
}

const SettingsEnvironmentSelectionContext = createContext<SettingsEnvironmentSelection | null>(
  null,
);

/**
 * Holds the Settings scope selection across Settings pages, which are separate root routes.
 * It stays mounted for the whole app, so it keeps only the selection; the environment and
 * project data is derived in the hook, by the Settings pages that are mounted. The selection
 * resets when Settings closes.
 */
export function SettingsEnvironmentFilterProvider(props: {
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<EnvironmentId> | null>(null);
  const [selectedProjectKey, setSelectedProjectKey] = useState<string | null>(null);
  // Written only by selectProject, so it can keep a key that the close reset below cleared.
  // Its one reader, a project removal that finishes after Settings closed, then clears an
  // already empty selection, which is harmless.
  const currentProjectKey = useRef<string | null>(null);
  if (!props.open && (selectedIds !== null || selectedProjectKey !== null)) {
    setSelectedIds(null);
    setSelectedProjectKey(null);
  }
  const selectProject = (projectKey: string | null) => {
    currentProjectKey.current = projectKey;
    setSelectedProjectKey(projectKey);
  };
  const getSelectedProjectKey = () => currentProjectKey.current;
  const value = {
    selectedIds,
    selectedProjectKey,
    setSelectedIds,
    selectProject,
    getSelectedProjectKey,
  };
  return (
    <SettingsEnvironmentSelectionContext value={value}>
      {props.children}
    </SettingsEnvironmentSelectionContext>
  );
}

export function useSettingsEnvironmentFilter() {
  const selection = useContext(SettingsEnvironmentSelectionContext);
  if (selection === null) throw new Error("Settings environment filter provider is missing.");
  const { selectedIds, selectedProjectKey, setSelectedIds, selectProject, getSelectedProjectKey } =
    selection;
  const projects = useProjects();
  const groupingSettings = useMobileProjectGroupingSettings();
  const groupingMode = groupingSettings.sidebarProjectGroupingMode;
  const messages = useMessages();
  const locale = useLocale();
  const projectGroups = settingsProjectGroups(projects, groupingMode, messages, locale);
  // The picker rows and the selected environments are read apart, so a config push from an
  // environment outside the selection leaves the selected targets, and their pages, as they were.
  const availableTargets = useAtomValue(environmentPresentations.configuredIdentitiesAtom);
  const selectedTargets = connectedSettingsTargets(
    useAtomValue(
      environmentPresentations.selectedPresentationsAtom(
        availableTargets
          .map((entry) => entry.environmentId)
          .filter((environmentId) => selectedIds === null || selectedIds.has(environmentId)),
      ),
    ),
  );
  const selectableProjectGroups = useMemo(
    () =>
      projectGroups.filter((group) =>
        group.members.some((member) =>
          selectedTargets.some((target) => target.environmentId === member.project.environmentId),
        ),
      ),
    [projectGroups, selectedTargets],
  );
  return useMemo(
    () => ({
      availableTargets,
      selectedTargets,
      selectedIds,
      projectGroups,
      selectableProjectGroups,
      selectedProjectKey,
      selectProject,
      getSelectedProjectKey,
      selectAll: () => setSelectedIds(null),
      toggleEnvironment: (environmentId: EnvironmentId) =>
        setSelectedIds((current) =>
          toggleSettingsEnvironment(
            current,
            availableTargets,
            environmentId,
            Array.from(
              appAtomRegistry.get(environmentPresentations.presentationsAtom).keys(),
              (id) => ({ environmentId: id }),
            ),
          ),
        ),
    }),
    [
      availableTargets,
      selectedTargets,
      selectedIds,
      projectGroups,
      selectableProjectGroups,
      selectedProjectKey,
      setSelectedIds,
      selectProject,
      getSelectedProjectKey,
    ],
  );
}
