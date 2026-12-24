import { useAtomValue } from "@effect/atom-react";
import {
  clearProjectsQuestion,
  clearSettingsInProjects,
  createProjectFilesAtom,
  isLongSettingValue,
  mobileSettingSources,
  noteSavedSettings,
  type OverridingProject,
  resetSettingQuestion,
  resetSettingsWrites,
  restoreDefaults,
  type SettingSource,
  settingSourcesSummary,
  withProjectFiles,
  withSavedSettings,
} from "@t3tools/client-runtime/state/mobile-setting-sources";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useLayoutEffect, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { ServerSettingsPage, SettingsRoutes } from "../../routes.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { alert, confirm } from "../../ui/uikit.ts";
import { ActionRow, Note, SettingsPage } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { useSettingsEnvironmentMenu, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { resolveMobileSettingsTargets } from "./scopedServerSettings.ts";

const projectFilesAtom = createProjectFilesAtom(projectEnvironment.readFile);

type WritePlan = (
  targets: Parameters<typeof resetSettingsWrites>[0],
) => ReturnType<typeof resetSettingsWrites>;

function useSettingSources(page: ServerSettingsPage) {
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsScopeFilter();
  const [saving, setSaving] = useState(false);
  const project = projectGroups.find(({ key }) => key === selectedProjectKey);
  const members =
    selectedProjectKey === null
      ? null
      : (project?.members.map((member) => member.project) ?? []).filter(({ environmentId }) =>
          selectedTargets.some((target) => target.environmentId === environmentId),
        );
  const files = useAtomValue(
    projectFilesAtom(
      (members ?? []).map(({ environmentId, id, workspaceRoot }) => [
        environmentId,
        id,
        workspaceRoot,
      ]),
    ),
  );
  const targets = withProjectFiles(resolveMobileSettingsTargets(selectedTargets, members), files);
  // A question can stay open while the settings change, and a project's values are written whole.
  const latest = useRef(targets);
  useLayoutEffect(() => {
    latest.current = targets;
  });
  const projectSelected = members !== null;
  return {
    targets,
    project: projectSelected ? (project?.label ?? null) : null,
    projectSelected,
    sources: mobileSettingSources(page, targets, projectSelected, projectGroups, m),
    canWrite:
      !saving &&
      targets.length > 0 &&
      targets.every(({ environment }) =>
        readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope),
      ),
    save: async (plan: WritePlan) => {
      setSaving(true);
      const failures = await Promise.all(
        plan(withSavedSettings(latest.current)).map(async ({ environmentId, patch }) => {
          const result = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            { environmentId, input: { patch } },
            { reportFailure: false },
          );
          if (result._tag !== "Failure") {
            noteSavedSettings(latest.current, [{ environmentId, settings: result.value }]);
            return [];
          }
          if (isAtomCommandInterrupted(result)) return [];
          const error = squashAtomCommandFailure(result);
          const label = targets.find(
            ({ environment }) => environment.environmentId === environmentId,
          )?.environment.label;
          return [
            `${label ?? environmentId}: ${error instanceof Error ? error.message : String(error)}`,
          ];
        }),
      );
      setSaving(false);
      if (failures.flat().length > 0) {
        alert(mNow(msg("Could not save settings")), failures.flat().join("\n\n"));
      }
    },
  };
}

/** On a server settings page, opens where its values come from. */
export function SettingSourcesRow({ page }: { readonly page: ServerSettingsPage }) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { sources, projectSelected } = useSettingSources(page);
  if (sources.length === 0) return null;
  const summary = settingSourcesSummary(sources, projectSelected);
  return (
    <GroupedSection>
      <GroupedRow
        icon="slider.horizontal.3"
        title={m(msg("Defaults and overrides"))}
        {...(summary === undefined ? {} : { detail: m(summary) })}
        chevron
        onPress={() => navigation.push("SettingSources", { page })}
      />
    </GroupedSection>
  );
}

/** apps/mobile's page: where each value of a server settings page comes from, or all about one. */
export function SettingSourcesScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { page, setting } = useRoute().params as SettingsRoutes["SettingSources"];
  const state = useSettingSources(page);
  const source = state.sources.find(({ key }) => key === setting);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{
          text: setting === undefined ? m(msg("Defaults and overrides")) : m(msg("Value source")),
        }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage lazy>
        {state.sources.length === 0 || (setting !== undefined && source === undefined) ? (
          <Note key="none">
            {state.targets.length > 0
              ? m(msg("Environment-wide setting. Select All projects to change it."))
              : state.projectSelected
                ? m(msg("Select a project with a checkout on a connected environment."))
                : m(msg("Connect an environment to change its settings."))}
          </Note>
        ) : source === undefined ? (
          <GroupedSection key="settings" separated>
            {state.sources.map(({ key, title: label, value, note }) => (
              <MatrixListRow
                key={key}
                title={label}
                note={{ tone: "muted", text: note }}
                oneLine
                value={value ?? m(msg("Mixed"))}
                chevron
                onPress={() => navigation.push("SettingSources", { page, setting: key })}
              />
            ))}
          </GroupedSection>
        ) : (
          <SourceDetails key="details" {...state} source={source} />
        )}
        {setting === undefined ? <RestoreDefaults key="restore" {...state} /> : null}
      </SettingsPage>
    </View>
  );
}

/** Resets every setting of the page that the selection has a value of its own for. */
function RestoreDefaults({
  sources,
  targets,
  project,
  projectSelected,
  canWrite,
  save,
}: ReturnType<typeof useSettingSources>) {
  const m = useMessages();
  const restore = restoreDefaults(
    sources,
    targets,
    projectSelected ? (project ?? m(msg("This project"))) : null,
    m,
  );
  if (restore === null) return null;
  const ask = async () => {
    if (await confirm({ ...restore.question, destructive: true })) await save(restore.plan);
  };
  return (
    <GroupedSection>
      <ActionRow
        icon="arrow.uturn.backward"
        destructive
        title={m(msg("Restore defaults"))}
        disabled={!canWrite}
        onPress={() => void ask()}
      />
    </GroupedSection>
  );
}

function SourceDetails({
  source,
  targets,
  project,
  projectSelected,
  canWrite,
  save,
}: ReturnType<typeof useSettingSources> & { readonly source: SettingSource }) {
  const m = useMessages();
  const { key, layers, places, projects, locked } = source;
  const disabled = !canWrite || locked !== null;
  const environments = [
    ...new Map(
      targets.map(({ environment }) => [environment.environmentId, environment] as const),
    ).values(),
  ];
  const ask = async (
    question: {
      readonly title: string;
      readonly message: string;
      readonly confirmText: string;
    },
    plan: WritePlan,
  ) => {
    // Another environment can connect while the question is open, and it does not name that one.
    const named: WritePlan = (current) =>
      plan(
        current.filter(({ environment }) =>
          environments.some(({ environmentId }) => environmentId === environment.environmentId),
        ),
      );
    if (await confirm({ ...question, destructive: true })) await save(named);
  };
  const clear = (entries: ReadonlyArray<OverridingProject>) =>
    void ask(clearProjectsQuestion(source, entries, m), (current) =>
      clearSettingsInProjects(
        current.map(({ environment }) => environment),
        entries,
        [key],
      ),
    );
  const inUse = m(msg({ context: "the value that applies" })`In use`);
  return (
    <View layout={{ gap: 24 }}>
      <GroupedSection
        separated
        // The whole name, which can be too long for a row of the list and for the header.
        title={source.title}
        {...(locked === null ? {} : { footer: locked })}
      >
        {layers === null
          ? places.map(({ id, label, value, note }) => (
              <MatrixListRow
                key={id}
                oneLine
                title={label}
                note={{ tone: "muted", text: note }}
                value={value}
                onPress={isLongSettingValue(value) ? () => alert(label, value) : undefined}
              />
            ))
          : layers.map((layer) => (
              <MatrixListRow
                key={layer.key}
                oneLine
                title={layer.label}
                note={layer.effective ? { tone: "muted", text: inUse } : null}
                value={layer.value}
                dimmed={!layer.set}
                onPress={
                  isLongSettingValue(layer.value)
                    ? () => alert(layer.label, layer.value)
                    : undefined
                }
              />
            ))}
        {source.resettable ? (
          <MatrixListRow
            key="reset"
            tone="danger"
            title={
              projectSelected ? m(msg("Use the environment's value")) : m(msg("Reset to default"))
            }
            disabled={disabled}
            onPress={() =>
              void ask(
                resetSettingQuestion(
                  source,
                  projectSelected ? (project ?? m(msg("This project"))) : null,
                  environments.map(({ label }) => label),
                  m,
                ),
                (current) => resetSettingsWrites(current, [key]),
              )
            }
          />
        ) : null}
      </GroupedSection>
      {projects.length === 0 ? null : (
        <GroupedSection separated title={m(msg("Overridden by"))}>
          {projects.map((entry) => (
            <MatrixListRow
              key={`${entry.environmentId}:${entry.projectId}`}
              title={entry.label}
              note={{
                tone: "muted",
                text: [entry.value, entry.place].filter(Boolean).join(" · "),
              }}
              oneLine
              action={m(msg({ context: "verb, drops a setting's own value" })`Reset`)}
              disabled={disabled}
              onPress={() => clear([entry])}
            />
          ))}
          {projects.length === 1 ? null : (
            <MatrixListRow
              key="all"
              tone="danger"
              title={m(msg("Reset all"))}
              disabled={disabled}
              onPress={() => clear(projects)}
            />
          )}
        </GroupedSection>
      )}
    </View>
  );
}
