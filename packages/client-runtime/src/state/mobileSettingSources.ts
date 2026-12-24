import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProjectReadFileResult } from "@t3tools/contracts/project";
import { isManagedSettingPath, type ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { T3_PROJECT_FILE_NAME, type T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import {
  clearProjectSettingsOverrides,
  type ProjectSettingSources,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { fileDisplayName } from "@t3tools/shared/path";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Equal from "effect/Equal";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, type Msg, msg, part, plural } from "gt-i18n";

import type { ProjectGroup } from "./projectGrouping.ts";
import {
  formatSettingValue,
  type InheritanceLayer,
  isEnvironmentSettingCustomized,
  isProjectScopedSettingKey,
  listProjectOverrides,
  type ProjectOverrideEntry,
  settingInheritanceLayers,
} from "./settingInheritance.ts";

export type MobileSourcesPage = "threads" | "source-control" | "worktrees" | "maintenance";

interface PageSetting {
  readonly key: keyof ServerSettings;
  readonly title: string | Msg;
}

/** The settings of each server page of the mobile apps, in the order of the page. */
const PAGE_SETTINGS: Record<MobileSourcesPage, ReadonlyArray<PageSetting>> = {
  threads: [
    { key: "defaultThreadEnvMode", title: msg("Default workspace") },
    { key: "defaultRuntimeMode", title: msg("Default permissions") },
    { key: "responseStreamingMode", title: msg("Response streaming") },
    { key: "promptSuggestionsEnabled", title: msg("Suggest next prompt") },
    { key: "enableAgentBrowserAccess", title: msg("Agent browser access") },
    { key: "autoResumeLimitedThreads", title: msg("Resume after usage limits") },
    { key: "snoozeLimitedThreads", title: msg("Snooze until limits reset") },
    { key: "sidebarAutoSettleOnMerge", title: msg("Auto-settle merged threads") },
    { key: "sidebarAutoSettleAfterDays", title: msg("Auto-settle inactive threads") },
  ],
  "source-control": [
    { key: "removeAgentCreditsOnMerge", title: msg("Remove agent credits when merging") },
    { key: "defaultAutoPull", title: msg("Automatically pull") },
    { key: "ghqCloneLayout", title: msg("Clone into host folders") },
  ],
  worktrees: [
    { key: "newWorktreesStartFromOrigin", title: msg("Start from remote") },
    { key: "worktreeSubmodules", title: msg("Worktree submodules") },
    { key: "branchNamingMode", title: msg("Worktree branch naming") },
    { key: "branchNamePrefix", title: msg("Branch prefix") },
    { key: "branchNameInstructions", title: msg("Branch name instructions") },
  ],
  maintenance: [
    { key: "enableProviderUpdateChecks", title: msg("Check provider updates") },
    { key: "continueThreadsAfterServerUpdate", title: msg("Continue after restart") },
    { key: "keepAwakeWhileAgentsWork", title: msg("Keep awake while agents work") },
  ],
};

interface SourcesEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly serverConfig: {
    readonly settings: ServerSettings;
    readonly managedPolicy?: ManagedPolicySummary | undefined;
  };
}

/** What the settings page has selected: environments, or one project's checkouts on them. */
export interface SourcesTarget {
  readonly environment: SourcesEnvironment;
  readonly projectId: ProjectId | null;
  readonly settings: ServerSettings;
  readonly sources: ProjectSettingSources;
}

const sourcesTargetKey = ({
  environment,
  projectId,
}: Pick<SourcesTarget, "environment" | "projectId">) =>
  `${environment.environmentId}:${projectId ?? ""}`;

/** With a repository's t3.json, which the settings alone don't know. Missing while it loads. */
export const withProjectFiles = <Target extends SourcesTarget>(
  targets: ReadonlyArray<Target>,
  files: ReadonlyMap<string, T3ProjectFile | null>,
): ReadonlyArray<Target> =>
  targets.map((target) => {
    const file = files.get(sourcesTargetKey(target));
    return target.projectId === null || file === undefined
      ? target
      : {
          ...target,
          ...resolveProjectSettings(
            target.environment.serverConfig.settings,
            target.projectId,
            null,
            file,
          ),
        };
  });

export interface OverridingProject extends ProjectOverrideEntry {
  readonly label: string;
  /** Its environment and folder, where the selection needs them to tell it apart. */
  readonly place: string | null;
  readonly value: string;
}

export interface SettingSource {
  readonly key: keyof ServerSettings;
  readonly title: string;
  /** Null where the selection has different values. */
  readonly value: string | null;
  /** Where the value comes from, and how many projects have their own, in one line. */
  readonly note: string;
  /** Every place that can set it, or null where the selection doesn't agree on them. */
  readonly layers: ReadonlyArray<InheritanceLayer> | null;
  /** Each selected environment or checkout, for a selection that doesn't agree. */
  readonly places: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly value: string;
    readonly note: string;
  }>;
  readonly projects: ReadonlyArray<OverridingProject>;
  /** Whether the selection has a value of its own to drop. */
  readonly resettable: boolean;
  /** Why it can't be changed, from the organization's policy. */
  readonly locked: string | null;
}

/** The folder of each checkout that shares its environment with another one of its project. */
function sharedCheckoutFolders(
  projectGroups: ReadonlyArray<ProjectGroup>,
): ReadonlyMap<string, string> {
  return new Map(
    projectGroups.flatMap(({ members }) =>
      members.flatMap(({ project }) => {
        const name = fileDisplayName(project.workspaceRoot);
        const others = members.filter(
          (member) =>
            member.project.environmentId === project.environmentId &&
            member.project.id !== project.id,
        );
        return others.length === 0
          ? []
          : [
              [
                `${project.environmentId}:${project.id}`,
                others.some((member) => fileDisplayName(member.project.workspaceRoot) === name)
                  ? project.workspaceRoot
                  : name,
              ] as const,
            ];
      }),
    ),
  );
}

/** Whether a row cuts the value off, so that a tap should show all of it. */
export const isLongSettingValue = (value: string): boolean =>
  value.length > 20 || value.includes("\n");

/** Where each value on a settings page comes from. */
export function mobileSettingSources(
  page: MobileSourcesPage,
  targets: ReadonlyArray<SourcesTarget>,
  projectSelected: boolean,
  projectGroups: ReadonlyArray<ProjectGroup>,
  resolve: M,
): ReadonlyArray<SettingSource> {
  if (targets.length === 0) return [];
  const environments = [
    ...new Map(
      targets.map(({ environment }) => [environment.environmentId, environment] as const),
    ).values(),
  ];
  const projectLabels = new Map(
    projectGroups.flatMap(({ label, members }) =>
      members.map(({ project }) => [`${project.environmentId}:${project.id}`, label] as const),
    ),
  );
  const folders = sharedCheckoutFolders(projectGroups);
  return PAGE_SETTINGS[page].flatMap(({ key, title }): SettingSource[] => {
    if (projectSelected && !isProjectScopedSettingKey(key)) return [];
    const chains = targets.map((target) => {
      const layers = settingInheritanceLayers(
        { ...target, label: target.environment.label },
        target.environment.serverConfig.settings,
        key,
        resolve,
      );
      const winner = layers.find(({ effective }) => effective) ?? layers.at(-1)!;
      return { target, layers, winner };
    });
    const [first] = chains;
    const several = environments.length > 1;
    const agree = chains.every(({ layers }) =>
      Equal.equals(
        layers.map(({ key: layer, value }) => [layer, value]),
        first!.layers.map(({ key: layer, value }) => [layer, value]),
      ),
    );
    const sourceOf = (layer: InheritanceLayer) =>
      layer.key === "project"
        ? resolve(msg("This project"))
        : layer.key === "environment" && several
          ? resolve(msg("Environments"))
          : layer.label;
    const projects = projectSelected
      ? []
      : listProjectOverrides(environments, [key]).flatMap((entry): OverridingProject[] => {
          const label = projectLabels.get(`${entry.environmentId}:${entry.projectId}`);
          const environment = environments.find(
            ({ environmentId }) => environmentId === entry.environmentId,
          );
          if (label === undefined || environment === undefined || !isProjectScopedSettingKey(key)) {
            return [];
          }
          const own =
            environment.serverConfig.settings.projectSettingsOverrides[entry.projectId]?.[key];
          return [
            {
              ...entry,
              label,
              place:
                [
                  several ? environment.label : undefined,
                  folders.get(`${entry.environmentId}:${entry.projectId}`),
                ]
                  .filter(Boolean)
                  .join(" · ") || null,
              value: formatSettingValue(key, own, resolve),
            },
          ];
        });
    const sameValue = chains.every(({ winner }) => winner.value === first!.winner.value);
    const sameSource = chains.every(({ winner }) => winner.key === first!.winner.key);
    const policy = environments
      .map(({ serverConfig }) => serverConfig.managedPolicy)
      .find((candidate) => isManagedSettingPath(candidate, key));
    return [
      {
        key,
        title: resolve(title),
        value: sameValue ? first!.winner.value : null,
        note: [
          sameSource
            ? sourceOf(first!.winner)
            : resolve(
                several ? msg("Differs between environments") : msg("Differs between checkouts"),
              ),
          ...(projects.length === 0
            ? []
            : [
                resolve(
                  msg`${plural(
                    { count: projects.length },
                    {
                      one: part`${{ count: projects.length }} project differs`,
                      other: part`${{ count: projects.length }} projects differ`,
                    },
                  )}`,
                ),
              ]),
        ].join(" · "),
        layers: agree
          ? first!.layers.map((layer) =>
              layer.key === "environment" ? { ...layer, label: sourceOf(layer) } : layer,
            )
          : null,
        places: chains.map(({ target, winner }) => ({
          id: sourcesTargetKey(target),
          label: [target.environment.label, folders.get(sourcesTargetKey(target))]
            .filter(Boolean)
            .join(" · "),
          value: winner.value,
          note: winner.key === "environment" ? target.environment.label : sourceOf(winner),
        })),
        projects,
        resettable: projectSelected
          ? chains.some(({ winner }) => winner.key === "project")
          : environments.some(({ serverConfig }) =>
              isEnvironmentSettingCustomized(serverConfig.settings, key),
            ),
        locked:
          policy === undefined
            ? null
            : resolve(msg`Managed by ${{ organization: policy.organization }}.`),
      },
    ];
  });
}

/** How many settings of the page have a value of their own, for the row that opens the list. */
export function settingSourcesSummary(
  sources: ReadonlyArray<SettingSource>,
  projectSelected: boolean,
): string | Msg | undefined {
  const count = sources.filter(({ resettable, projects }) =>
    projectSelected ? resettable : projects.length > 0,
  ).length;
  if (count === 0) return undefined;
  return projectSelected
    ? msg`${plural({ count }, { other: part`${{ count }} set here` })}`
    : msg`${plural({ count }, { one: part`${{ count }} overridden`, other: part`${{ count }} overridden` })}`;
}

interface SettingsWrite {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

/** What an environment answered to a write, by the settings it still showed at that moment. */
const savedSettings = new WeakMap<ServerSettings, ServerSettings>();

export function noteSavedSettings(
  targets: ReadonlyArray<SourcesTarget>,
  replies: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly settings: ServerSettings;
  }>,
): void {
  for (const { environmentId, settings } of replies) {
    const shown = targets.find(({ environment }) => environment.environmentId === environmentId);
    if (shown) savedSettings.set(shown.environment.serverConfig.settings, settings);
  }
}

/**
 * The targets with what was last saved. A project's values are written whole, so a reset built
 * from settings that don't show the one before it yet would bring that value back.
 */
export const withSavedSettings = (
  targets: ReadonlyArray<SourcesTarget>,
): ReadonlyArray<SourcesTarget> =>
  targets.map((target) => {
    const { environment } = target;
    const settings = savedSettings.get(environment.serverConfig.settings);
    return settings === undefined
      ? target
      : {
          ...target,
          environment: {
            ...environment,
            serverConfig: { ...environment.serverConfig, settings },
          },
        };
  });

/** Drops projects' own values for settings, so they follow their environment again. */
export function clearSettingsInProjects(
  environments: ReadonlyArray<SourcesEnvironment>,
  entries: ReadonlyArray<ProjectOverrideEntry>,
  keys: ReadonlyArray<keyof ServerSettings>,
): ReadonlyArray<SettingsWrite> {
  const scoped = keys.filter(isProjectScopedSettingKey);
  if (scoped.length === 0) return [];
  const unique = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );
  return [...unique.values()].flatMap(({ environmentId, serverConfig }) => {
    const ids = entries.flatMap((entry) =>
      entry.environmentId === environmentId ? [entry.projectId] : [],
    );
    if (ids.length === 0) return [];
    return [
      {
        environmentId,
        patch: {
          projectSettingsOverrides: Object.fromEntries(
            ids.map((id) => [id, clearProjectSettingsOverrides(serverConfig.settings, id, scoped)]),
          ),
        },
      },
    ];
  });
}

/** Drops the selection's own values: a project follows its environment, an environment the default. */
export function resetSettingsWrites(
  targets: ReadonlyArray<SourcesTarget>,
  keys: ReadonlyArray<keyof ServerSettings>,
): ReadonlyArray<SettingsWrite> {
  const checkouts = targets.flatMap(({ environment: { environmentId }, projectId, sources }) =>
    projectId !== null &&
    keys.some((key) => isProjectScopedSettingKey(key) && sources[key] === "project")
      ? [{ environmentId, projectId }]
      : [],
  );
  return [
    ...clearSettingsInProjects(
      targets.map(({ environment }) => environment),
      checkouts,
      keys,
    ),
    ...targets.flatMap(({ environment: { environmentId, serverConfig }, projectId }) => {
      const customized =
        projectId === null
          ? keys.filter((key) => isEnvironmentSettingCustomized(serverConfig.settings, key))
          : [];
      return customized.length === 0
        ? []
        : [
            {
              environmentId,
              patch: Object.fromEntries(
                customized.map((key) => [key, DEFAULT_SERVER_SETTINGS[key]]),
              ) as ServerSettingsPatch,
            },
          ];
    }),
  ];
}

/**
 * What "Restore defaults" asks and writes: every setting of a page that the selection has a value
 * of its own for, except managed ones. Null when there is none.
 */
export function restoreDefaults(
  sources: ReadonlyArray<SettingSource>,
  targets: ReadonlyArray<SourcesTarget>,
  /** Null with All projects selected. */
  project: string | null,
  resolve: M,
) {
  const settings = sources.filter(({ resettable, locked }) => resettable && locked === null);
  // The question can stay open while the settings change, so this runs again once it is answered.
  const plan = (current: ReadonlyArray<SourcesTarget>) =>
    [...new Set(current.map(({ environment }) => environment.environmentId))].flatMap((id) => {
      const there = current.filter(({ environment }) => environment.environmentId === id);
      const policy = there[0]?.environment.serverConfig.managedPolicy;
      // The server refuses the whole write if a policy has locked one of them by now.
      const keys = settings.flatMap(({ key }) => (isManagedSettingPath(policy, key) ? [] : [key]));
      return resetSettingsWrites(there, keys);
    });
  const writes = plan(targets);
  if (writes.length === 0) return null;
  const count = settings.length;
  const labels = writes
    .map(
      ({ environmentId }) =>
        targets.find(({ environment }) => environment.environmentId === environmentId)?.environment
          .label ?? environmentId,
    )
    .join(", ");
  const question = {
    title: resolve(msg("Restore defaults?")),
    message:
      project !== null
        ? resolve(
            msg`${plural(
              { count },
              {
                one: part`${{ project }} uses the environment's value again for ${{ count }} setting on ${{ environments: labels }}.`,
                other: part`${{ project }} uses the environment's values again for ${{ count }} settings on ${{ environments: labels }}.`,
              },
            )}`,
          )
        : [
            resolve(
              msg`${plural(
                { count },
                {
                  one: part`${{ count }} setting goes back to the default on ${{ environments: labels }}.`,
                  other: part`${{ count }} settings go back to the default on ${{ environments: labels }}.`,
                },
              )}`,
            ),
            ...(settings.some(({ projects }) => projects.length > 0)
              ? [resolve(msg("Projects keep their own values."))]
              : []),
          ].join(" "),
    confirmText: resolve(msg("Restore defaults")),
  };
  // Another environment can connect while the question is open, and it does not name that one.
  const named = new Set(writes.map(({ environmentId }) => environmentId));
  return {
    question,
    plan: (current: ReadonlyArray<SourcesTarget>) =>
      plan(current).filter(({ environmentId }) => named.has(environmentId)),
  };
}

/** Asked before the selection's own value is dropped. */
export const resetSettingQuestion = (
  { title }: SettingSource,
  /** Null with All projects selected. */
  project: string | null,
  environments: ReadonlyArray<string>,
  resolve: M,
) => ({
  title: resolve(msg`Reset ${{ setting: title }}?`),
  message:
    project === null
      ? resolve(msg`It goes back to the default on ${{ environments: environments.join(", ") }}.`)
      : resolve(msg`${{ project }} uses the environment's value again.`),
  confirmText: resolve(msg({ context: "verb, drops a setting's own value" })`Reset`),
});

/** Asked before projects lose their own value of a setting. */
export const clearProjectsQuestion = (
  source: SettingSource,
  projects: ReadonlyArray<OverridingProject>,
  resolve: M,
) => {
  const [first, second] = projects;
  return {
    ...resetSettingQuestion(source, first?.label ?? "", [], resolve),
    ...(second === undefined
      ? {}
      : {
          message: resolve(
            msg`${plural(
              { count: projects.length },
              {
                other: part`${{ count: projects.length }} projects use the environment's value again.`,
              },
            )}`,
          ),
        }),
  };
};

type ProjectFileMember = readonly [
  environmentId: EnvironmentId,
  projectId: ProjectId,
  workspaceRoot: string,
];

/** The t3.json of each checkout by `sourcesTargetKey`, without the ones still loading. */
export const createProjectFilesAtom = <E>(
  readFile: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: {
      readonly cwd: string;
      readonly relativePath: string;
      readonly allowMissing: true;
    };
  }) => Atom.Atom<AsyncResult.AsyncResult<ProjectReadFileResult, E>>,
) => {
  const family = Atom.family((members: string) =>
    Atom.make((get) => {
      const files = new Map<string, T3ProjectFile | null>();
      for (const [environmentId, projectId, cwd] of JSON.parse(
        members,
      ) as ReadonlyArray<ProjectFileMember>) {
        const result = get(
          readFile({
            environmentId,
            input: { cwd, relativePath: T3_PROJECT_FILE_NAME, allowMissing: true },
          }),
        );
        if (result.waiting) continue;
        const file = AsyncResult.getOrElse(result, () => null);
        files.set(
          `${environmentId}:${projectId}`,
          file === null || file.exists === false || file.truncated
            ? null
            : parseT3ProjectFile(file.contents),
        );
      }
      return files;
    }).pipe(Atom.withLabel(`mobile-settings:project-files:${members}`)),
  );
  return (members: ReadonlyArray<ProjectFileMember>) => family(JSON.stringify(members));
};
