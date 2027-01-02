import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentConnectionPhase,
  EnvironmentServerConfig,
} from "@t3tools/client-runtime/connection";
import { hasSecretProviders } from "@t3tools/client-runtime/secret-providers";
import { selectedProjectIds } from "@t3tools/client-runtime/provider-instance-settings";
import { buildProjectGroups } from "@t3tools/client-runtime/state/project-grouping";
import { toggleSettingsEnvironment } from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  isSettingsConfigPending,
  isSettingsScopeConfigPending,
} from "@t3tools/client-runtime/state/shared-settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { msg, part, plural } from "gt-i18n";
import { useMemo, type ComponentProps } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { useEnvironmentSymbol } from "../../state/environmentSymbol.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { NavigationBar, type NavigationFilter } from "../../ui/NavigationBar.tsx";
import { useWithPendingSettings } from "./settingsWrites.ts";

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

export function selectSettingsProject(projectKey: string | null): void {
  appAtomRegistry.set(selectedSettingsProjectKeyAtom, projectKey);
}

export function selectAllSettingsEnvironments(): void {
  appAtomRegistry.set(selectedEnvironmentIdsAtom, null);
}

export function selectOnlySettingsEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.set(selectedEnvironmentIdsAtom, new Set([environmentId]));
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

  const selectedTargets = useWithPendingSettings(
    useMemo(
      () =>
        availableTargets.filter(
          (entry) => selectedIds === null || selectedIds.has(entry.environmentId),
        ),
      [availableTargets, selectedIds],
    ),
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

  const scopeConfigPending = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) =>
      isSettingsScopeConfigPending(presentations, {
        selectedIds,
        selectedProjectKey,
        projectGroups,
      }),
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

/**
 * The Settings header filter menu: chooses which connected environments and optional project scope
 * server-backed pages edit. A page without project settings passes `projects: false`, which leaves
 * a picked project alone and doesn't show it.
 */
export function useSettingsEnvironmentMenu({
  projects = true,
}: { readonly projects?: boolean } = {}): {
  readonly filters: {
    readonly items: ReadonlyArray<NavigationFilter>;
    readonly onSelect: (id: string) => void;
  } | null;
  /** What the filter is narrowed to, for the header's second line; null for everything. */
  readonly scope: string | null;
  readonly noServerTargets: boolean;
  readonly hasAgentFeedback: boolean;
  readonly hasSecrets: boolean;
} {
  const m = useMessages();
  const {
    availableTargets,
    selectedIds,
    selectedTargets,
    projectGroups,
    selectableProjectGroups,
    selectedProjectKey,
    selectAll,
    toggleEnvironment,
    selectProject,
  } = useSettingsScopeFilter();

  const symbolOf = useEnvironmentSymbol();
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
        systemImage: symbolOf(entry.environmentId),
        group: envGroup,
        on: selectedIds === null || selectedIds.has(entry.environmentId),
      });
    }
  }

  // A project that is gone still needs a way back to all of them.
  if (projects && (selectableProjectGroups.length > 0 || selectedProjectKey !== null)) {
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

  const project = projects
    ? projectGroups.find((group) => group.key === selectedProjectKey)
    : undefined;
  // With every connected environment picked, one that is offline still isn't "all".
  const narrowed = selectedIds !== null && selectedTargets.length < availableTargets.length;
  const scope = [
    ...(!narrowed
      ? []
      : selectedTargets.length === 1
        ? [selectedTargets[0]!.label]
        : [
            m(
              msg`${plural(
                { count: selectedTargets.length },
                {
                  one: part`${{ count: selectedTargets.length }} environment`,
                  other: part`${{ count: selectedTargets.length }} environments`,
                },
              )}`,
            ),
          ]),
    ...(project === undefined ? [] : [project.label]),
  ].join(" · ");

  return {
    scope: scope === "" ? null : scope,
    noServerTargets: selectedTargets.length === 0,
    hasSecrets: selectedTargets.some(
      ({ environmentId, serverConfig }) =>
        hasSecretProviders(serverConfig) &&
        selectedProjectIds(selectableProjectGroups, selectedProjectKey, environmentId)?.length !==
          0,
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

/** The header of a settings page the filter narrows: its button, and what it is narrowed to. */
export function SettingsFilterBar(props: {
  readonly title: string;
  readonly projects?: boolean;
  readonly confirm?: ComponentProps<typeof NavigationBar>["confirm"];
}) {
  const { filters, scope } = useSettingsEnvironmentMenu(props);
  return (
    <NavigationBar
      itemStyle="standard"
      title={{ text: props.title, ...(scope === null ? {} : { subtitle: scope }) }}
      {...(filters === null ? {} : { filters })}
      {...(props.confirm === undefined ? {} : { confirm: props.confirm })}
    />
  );
}
