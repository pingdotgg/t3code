import {
  clearProjectsQuestion,
  clearSettingsInProjects,
  createProjectFilesAtom,
  isLongSettingValue,
  type MobileSourcesPage,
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
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { type ComponentProps, useLayoutEffect, useRef, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentsWithScope } from "../../state/session";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { pushSettingsPage } from "./settings-navigation";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const projectFilesAtom = createProjectFilesAtom(projectEnvironment.readFile);

type WritePlan = (
  targets: Parameters<typeof resetSettingsWrites>[0],
) => ReturnType<typeof resetSettingsWrites>;

function useSettingSources(page: MobileSourcesPage) {
  const m = useMessages();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const writeSettings = useSettingsWriter();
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the native alert calls back later, and must write from the settings of that moment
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
      targets.every(({ environment }) => writable.has(environment.environmentId)),
    save: async (plan: WritePlan) => {
      setSaving(true);
      const current = latest.current;
      const replies: Parameters<typeof noteSavedSettings>[1][number][] = [];
      await writeSettings(current, plan(withSavedSettings(current)), (reply) => {
        replies.push(reply);
      });
      noteSavedSettings(latest.current, replies);
      setSaving(false);
    },
  };
}

/** On a server settings page, opens where its values come from. */
export function SettingSourcesRow({ page }: { readonly page: MobileSourcesPage }) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { sources, projectSelected } = useSettingSources(page);
  if (sources.length === 0) return null;
  const summary = settingSourcesSummary(sources, projectSelected);
  return (
    <SettingsSection>
      <ListRow
        icon="slider.horizontal.3"
        label={gt`Defaults and overrides`}
        {...(summary === undefined ? {} : { detail: m(summary) })}
        onPress={() => pushSettingsPage(navigation, "SettingsSources", { page })}
      />
    </SettingsSection>
  );
}

/** Where each value of a server settings page comes from, or all about one of them. */
export function SettingSourcesRouteScreen({
  route,
}: StaticScreenProps<{
  readonly page: MobileSourcesPage;
  readonly setting?: keyof ServerSettings;
}>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { page, setting } = route.params;
  const state = useSettingSources(page);
  const source = state.sources.find(({ key }) => key === setting);
  return (
    <SettingsScreen
      title={setting === undefined ? gt`Defaults and overrides` : gt`Value source`}
      menus={[environmentMenu]}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {state.sources.length === 0 || (setting !== undefined && source === undefined) ? (
          <Text className="px-2 text-base text-foreground-muted">
            {state.targets.length > 0
              ? gt`Environment-wide setting. Select All projects to change it.`
              : state.projectSelected
                ? gt`Select a project with a checkout on a connected environment.`
                : gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : source === undefined ? (
          <>
            <SettingsSection separated>
              {state.sources.map(({ key, title: label, value, note }) => (
                <MatrixListRow
                  key={key}
                  title={label}
                  note={{ tone: "muted", text: note }}
                  oneLine
                  value={value ?? gt`Mixed`}
                  chevron
                  onPress={() =>
                    pushSettingsPage(navigation, "SettingsSources", { page, setting: key })
                  }
                />
              ))}
            </SettingsSection>
            <RestoreDefaults {...state} />
          </>
        ) : (
          <SourceDetails {...state} source={source} />
        )}
      </ScreenScrollView>
    </SettingsScreen>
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
  const gt = useGT();
  const m = useMessages();
  const restore = restoreDefaults(
    sources,
    targets,
    projectSelected ? (project ?? gt`This project`) : null,
    m,
  );
  if (restore === null) return null;
  return (
    <SettingsSection>
      <ListActionRow
        icon="arrow.uturn.backward"
        tone="danger"
        label={gt`Restore defaults`}
        disabled={!canWrite}
        onPress={() =>
          void Dialog.confirm({
            ...restore.question,
            destructive: true,
            onConfirm: () => void save(restore.plan),
          })
        }
      />
    </SettingsSection>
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
  const gt = useGT();
  const m = useMessages();
  const { key, layers, places, projects, locked } = source;
  const disabled = !canWrite || locked !== null;
  const environments = [
    ...new Map(
      targets.map(({ environment }) => [environment.environmentId, environment] as const),
    ).values(),
  ];
  const ask = (
    question: Pick<Parameters<typeof Dialog.confirm>[0], "title" | "message" | "confirmText">,
    plan: WritePlan,
  ) => {
    // Another environment can connect while the question is open, and it does not name that one.
    const named: WritePlan = (current) =>
      plan(
        current.filter(({ environment }) =>
          environments.some(({ environmentId }) => environmentId === environment.environmentId),
        ),
      );
    void Dialog.confirm({ ...question, destructive: true, onConfirm: () => void save(named) });
  };
  const clear = (entries: ReadonlyArray<OverridingProject>) =>
    ask(clearProjectsQuestion(source, entries, m), (current) =>
      clearSettingsInProjects(
        current.map(({ environment }) => environment),
        entries,
        [key],
      ),
    );
  const rows: ReadonlyArray<ComponentProps<typeof MatrixListRow> & { readonly id: string }> =
    layers === null
      ? places.map(({ id, label, value, note }) => ({
          id,
          title: label,
          note: { tone: "muted", text: note },
          value,
        }))
      : layers.map((layer) => ({
          id: layer.key,
          title: layer.label,
          value: layer.value,
          dimmed: !layer.set,
          ...(layer.effective
            ? {
                note: {
                  tone: "muted" as const,
                  text: gt({ context: "the value that applies" })`In use`,
                },
              }
            : {}),
        }));
  return (
    <>
      <SettingsSection
        separated
        // The whole name, which can be too long for a row of the list and for the header.
        title={source.title}
        {...(locked === null ? {} : { footer: locked })}
      >
        {rows.map(({ id, ...row }) => (
          <MatrixListRow
            key={id}
            oneLine
            {...row}
            onPress={
              row.value !== undefined && isLongSettingValue(row.value)
                ? () => Dialog.alert(row.title, row.value)
                : undefined
            }
          />
        ))}
        {source.resettable ? (
          <MatrixListRow
            key="reset"
            tone="danger"
            title={projectSelected ? gt`Use the environment's value` : gt`Reset to default`}
            disabled={disabled}
            onPress={() =>
              ask(
                resetSettingQuestion(
                  source,
                  projectSelected ? (project ?? gt`This project`) : null,
                  environments.map(({ label }) => label),
                  m,
                ),
                (current) => resetSettingsWrites(current, [key]),
              )
            }
          />
        ) : null}
      </SettingsSection>
      {projects.length === 0 ? null : (
        <SettingsSection separated title={gt`Overridden by`}>
          {projects.map((entry) => (
            <MatrixListRow
              key={`${entry.environmentId}:${entry.projectId}`}
              title={entry.label}
              note={{
                tone: "muted",
                text: [entry.value, entry.place].filter(Boolean).join(" · "),
              }}
              oneLine
              action={gt({ context: "verb, drops a setting's own value" })`Reset`}
              disabled={disabled}
              onPress={() => clear([entry])}
            />
          ))}
          {projects.length === 1 ? null : (
            <MatrixListRow
              key="all"
              tone="danger"
              title={gt`Reset all`}
              disabled={disabled}
              onPress={() => clear(projects)}
            />
          )}
        </SettingsSection>
      )}
    </>
  );
}
