import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentConnectionPhase,
  EnvironmentServerConfig,
} from "@t3tools/client-runtime/connection";
import { buildProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { isSettingsConfigPending } from "@t3tools/client-runtime/state/shared-settings";
import { hasToolsSettings } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useMemo } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import type { NavigationFilter } from "../../ui/NavigationBar.tsx";
import { ChoiceRow } from "./controls.tsx";
import { toggleSettingsEnvironment } from "./scopedServerSettings.ts";

export interface SettingsTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: { readonly phase: EnvironmentConnectionPhase };
  readonly serverConfig: EnvironmentServerConfig;
}

/** Connected environments whose server config has arrived, the ones server settings can show. */
export const settingsTargetsAtom = Atom.make((get): ReadonlyArray<SettingsTarget> => {
  const targets: SettingsTarget[] = [];
  for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
    if (presentation.connection.phase !== "connected" || presentation.serverConfig === null) {
      continue;
    }
    targets.push({
      environmentId,
      label: presentation.entry.target.label,
      connection: presentation.connection,
      serverConfig: presentation.serverConfig,
    });
  }
  return targets;
}).pipe(Atom.withLabel("nitro:settings-targets"));

export const settingsConfigPendingAtom = Atom.make((get): boolean =>
  isSettingsConfigPending(get(environmentPresentations.presentationsAtom).values()),
).pipe(Atom.withLabel("nitro:settings-config-pending"));

/** `null` means every connected environment is selected (multi-environment scope). */
const selectedEnvironmentIdsAtom = Atom.make<ReadonlySet<EnvironmentId> | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:settings-environment-ids"),
);

/** `null` means environment-wide settings; a project group key scopes server settings to that project. */
const selectedSettingsProjectKeyAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:settings-project-key"),
);

const chosenEnvironmentAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:settings-environment"),
);

export function selectSettingsProject(projectKey: string | null): void {
  appAtomRegistry.set(selectedSettingsProjectKeyAtom, projectKey);
}

export function selectAllSettingsEnvironments(): void {
  appAtomRegistry.set(selectedEnvironmentIdsAtom, null);
}

export function toggleSettingsScopeEnvironment(
  environmentId: EnvironmentId,
  availableTargets: ReadonlyArray<SettingsTarget>,
): void {
  const current = appAtomRegistry.get(selectedEnvironmentIdsAtom);
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const next = toggleSettingsEnvironment(
    current,
    availableTargets,
    environmentId,
    Array.from(presentations.values(), (presentation) => presentation.entry.target),
  );
  appAtomRegistry.set(selectedEnvironmentIdsAtom, next);
  appAtomRegistry.set(chosenEnvironmentAtom, environmentId);
}

/** Multi-environment + project-group scope filter for Settings and Server Settings, matching RN. */
export function useSettingsScopeFilter() {
  const availableTargets = useAtomValue(settingsTargetsAtom);
  const selectedIds = useAtomValue(selectedEnvironmentIdsAtom);
  const selectedProjectKey = useAtomValue(selectedSettingsProjectKeyAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const groupingMode = useAtomValue(preferencesAtom, (p) => p.projectGroupingMode);
  const m = useMessages();
  const locale = useLocale();

  const selectedTargets = useMemo(
    () =>
      availableTargets.filter(
        (entry) => selectedIds === null || selectedIds.has(entry.environmentId),
      ),
    [availableTargets, selectedIds],
  );

  const projectGroups = useMemo(
    () =>
      [
        ...buildProjectGroups(
          {
            projects,
            settings: {
              sidebarProjectGroupingMode: groupingMode,
              sidebarProjectGroupingOverrides: {},
            },
          },
          m,
        ),
      ].sort((left, right) => left.label.localeCompare(right.label, locale)),
    [projects, groupingMode, m, locale],
  );

  // A selected project waits only for its own environments, whatever state the others are in.
  const projectMembers = projectGroups.find((group) => group.key === selectedProjectKey)?.members;
  const scopeConfigPending = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) =>
      isSettingsConfigPending(
        Array.from(presentations).flatMap(([environmentId, presentation]) =>
          (selectedIds === null || selectedIds.has(environmentId)) &&
          (selectedProjectKey === null ||
            projectMembers?.some((member) => member.project.environmentId === environmentId))
            ? [presentation]
            : [],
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

  return {
    availableTargets,
    selectedTargets,
    scopeConfigPending,
    selectedIds,
    projectGroups,
    selectableProjectGroups,
    selectedProjectKey,
    selectProject: selectSettingsProject,
    selectAll: selectAllSettingsEnvironments,
    toggleEnvironment: (environmentId: EnvironmentId) =>
      toggleSettingsScopeEnvironment(environmentId, availableTargets),
  };
}

/** The environment single-target pages edit: the one picked last, else the first connected. */
export function useSettingsTarget(): {
  readonly targets: ReadonlyArray<SettingsTarget>;
  readonly target: SettingsTarget | null;
} {
  const targets = useAtomValue(settingsTargetsAtom);
  const chosen = useAtomValue(chosenEnvironmentAtom);
  const target = targets.find((entry) => entry.environmentId === chosen) ?? targets[0] ?? null;
  return { targets, target };
}

/**
 * The Settings header filter menu: chooses which connected environments and optional project scope
 * server-backed pages edit.
 */
export function useSettingsEnvironmentMenu(): {
  readonly filters: {
    readonly items: ReadonlyArray<NavigationFilter>;
    readonly onSelect: (id: string) => void;
  } | null;
  readonly noServerTargets: boolean;
  readonly hasAgentFeedback: boolean;
  readonly hasToolsSettings: boolean;
} {
  const m = useMessages();
  const {
    availableTargets,
    selectedIds,
    selectedTargets,
    selectableProjectGroups,
    selectedProjectKey,
    selectAll,
    toggleEnvironment,
    selectProject,
  } = useSettingsScopeFilter();

  const envGroup = m(msg({ context: "filter menu heading" })`Environment`);
  const projectGroup = m(msg({ context: "filter menu heading" })`Project`);
  const items: NavigationFilter[] = [];

  // A selection whose environments are all gone keeps the menu so the user can pick a remaining one.
  if (
    availableTargets.length >= 2 ||
    (availableTargets.length > 0 && selectedTargets.length === 0)
  ) {
    items.push({
      id: "env:all",
      title: m(msg("All environments")),
      group: envGroup,
      on: selectedIds === null,
    });
    for (const entry of availableTargets) {
      items.push({
        id: `env:${entry.environmentId}`,
        title: entry.label,
        group: envGroup,
        on: selectedIds === null || selectedIds.has(entry.environmentId),
      });
    }
  }

  if (selectableProjectGroups.length > 0) {
    items.push({
      id: "project:all",
      title: m(msg("All projects")),
      group: projectGroup,
      on: selectedProjectKey === null,
    });
    for (const group of selectableProjectGroups) {
      items.push({
        id: `project:${group.key}`,
        title: group.label,
        group: projectGroup,
        on: selectedProjectKey === group.key,
      });
    }
  }

  return {
    noServerTargets: selectedTargets.length === 0,
    // As on web, Tools shows once an environment has MCP servers or the Labs gateway on.
    hasToolsSettings: selectedTargets.some((target) =>
      hasToolsSettings(target.serverConfig.settings),
    ),
    hasAgentFeedback:
      selectedProjectKey === null &&
      selectedTargets.some((target) => target.serverConfig.environment.capabilities.agentFeedback),
    filters:
      items.length === 0
        ? null
        : {
            items,
            onSelect: (id) => {
              if (id === "env:all") {
                selectAll();
                return;
              }
              if (id.startsWith("env:")) {
                const envId = id.slice(4) as EnvironmentId;
                toggleEnvironment(envId);
                return;
              }
              if (id === "project:all") {
                selectProject(null);
                return;
              }
              if (id.startsWith("project:")) {
                const key = id.slice(8);
                selectProject(selectedProjectKey === key ? null : key);
              }
            },
          },
  };
}

/** Lists the connected environments when there is more than one to pick from. */
export function EnvironmentPicker(props: {
  readonly targets: ReadonlyArray<SettingsTarget>;
  readonly selected: SettingsTarget | null;
}) {
  const m = useMessages();
  if (props.targets.length < 2) return null;
  return (
    <GroupedSection title={m(msg("Environment"))}>
      {props.targets.map((target) => (
        <ChoiceRow
          key={target.environmentId}
          title={target.label}
          selected={target.environmentId === props.selected?.environmentId}
          onPress={() => appAtomRegistry.set(chosenEnvironmentAtom, target.environmentId)}
        />
      ))}
    </GroupedSection>
  );
}
