import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import {
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  T3_PROJECT_FILE_NAME,
  isManagedSettingPath,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  addTrackingLabel,
  prTrackingEditor,
  sharedPrTrackingPrompt,
  trackingFile,
  trackingLabelRows,
  updateTrackingLabel,
} from "@t3tools/client-runtime/state/shared-settings";
import { msg, useMessages } from "gt-react-native";
import { View } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { RowPressable } from "../../components/ui/RowPressable";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { notifyClipboardWriteStart } from "../../lib/clipboardWriteObserver";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

export function PrTrackingSection({
  member,
  label,
}: {
  readonly member: EnvironmentProject;
  readonly label: string;
}) {
  const { environmentId, id, workspaceRoot } = member;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const repository = member.repositoryIdentity?.canonicalKey.toLowerCase();
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const enabled =
    repository &&
    config?.environment.capabilities.threadPullRequestInbox &&
    canWrite &&
    permitted &&
    !isManagedSettingPath(config.managedPolicy, `prTracking.${repository}`);
  const file = useEnvironmentQuery(
    enabled && canRead && workspaceRoot
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd: workspaceRoot, relativePath: T3_PROJECT_FILE_NAME, allowMissing: true },
        })
      : null,
  );
  if (!enabled || !repository || !config) return null;
  const settings = config.settings;
  const editor = prTrackingEditor(settings, id, repository, trackingFile(file.data));
  return (
    <Editor
      key={JSON.stringify([
        repository,
        settings.prTracking[repository],
        settings.projectSettingsOverrides[id]?.prTracking?.[repository],
      ])}
      environmentId={environmentId}
      editor={editor}
      subtitle={label + " · " + (editor.projectOverride ? workspaceRoot : repository)}
    />
  );
}

function Editor({
  environmentId,
  editor,
  subtitle,
}: {
  readonly environmentId: EnvironmentProject["environmentId"];
  readonly editor: ReturnType<typeof prTrackingEditor>;
  readonly subtitle: string;
}) {
  const m = useMessages();
  const [autoTrack, setAutoTrack] = useState(editor.autoTrack);
  const [days, setDays] = useState(editor.days);
  const [labels, setLabels] = useState(editor.labels);
  const [saving, setSaving] = useState(false);
  const patch = editor.patch(autoTrack, days, labels);
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const save = async () => {
    if (!patch || saving) return;
    setSaving(true);
    await update({ environmentId, input: { patch } });
    setSaving(false);
  };
  const edit = (
    title: string,
    initialValue: string,
    onConfirm: (value: string) => void,
    placeholder = "",
  ) => {
    Dialog.prompt({ title, initialValue, placeholder, confirmText: m(msg("Done")), onConfirm });
  };
  const delay = m(msg("Follow-up delay (days)"));
  const labelText = m(msg("Label status text"));
  const editText = (name: string, text: string) =>
    edit(
      name,
      text,
      (value) =>
        setLabels((previous) => updateTrackingLabel(previous, name, { text: value.slice(0, 200) })),
      labelText,
    );
  const delayTitle = patch ? delay : delay + " (1–365)";
  return (
    <SettingsSection
      title={m(msg("PR tracking"))}
      footer={m(
        msg("Shared rules shown here come from this checkout. Tracking uses the PR’s base branch."),
      )}
    >
      <RowPressable
        accessibilityLabel={m(msg("Track new pull requests automatically"))}
        accessibilityHint={subtitle}
        accessibilityRole="switch"
        accessibilityState={{ checked: autoTrack, disabled: saving }}
        disabled={saving}
        onPress={() => setAutoTrack(!autoTrack)}
      >
        <View
          pointerEvents="none"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
        >
          <SettingsSwitchRow
            icon="bell.badge"
            label={m(msg("Track new pull requests automatically"))}
            subtitle={subtitle}
            value={autoTrack}
            onValueChange={setAutoTrack}
            disabled={saving}
          />
        </View>
      </RowPressable>
      <ListActionRow
        icon="clock"
        label={delayTitle + " · " + (days || String(editor.inheritedDays))}
        disabled={saving}
        onPress={() => edit(delay + " (1–365)", days, setDays, String(editor.inheritedDays))}
      />
      {trackingLabelRows(editor, labels, m).map(
        ({ name, title, selected, choices, text, description }) => (
          <Menu
            key={name}
            accessible
            accessibilityRole="button"
            accessibilityLabel={name + " · " + title}
            title={name}
            actions={[
              ...choices.map((item) => ({
                ...item,
                state: item.id === selected ? ("on" as const) : ("off" as const),
              })),
              { id: "text", title: labelText, image: "pencil" },
            ]}
            onPressAction={({ nativeEvent }) => {
              if (saving) return;
              if (nativeEvent.event === "text") return editText(name, text);
              const item = choices.find((candidate) => candidate.id === nativeEvent.event);
              if (item)
                setLabels((previous) => updateTrackingLabel(previous, name, { action: item.id }));
            }}
          >
            <View>
              <ListRowLayout
                icon="tag"
                label={name}
                detail={title}
                {...(description ? { description } : {})}
              />
            </View>
          </Menu>
        ),
      )}
      <ListActionRow
        icon="plus"
        label={m(msg("Add label rule"))}
        disabled={saving}
        onPress={() =>
          edit(m(msg("Label name")), "", (value) =>
            setLabels((previous) => addTrackingLabel(previous, value)),
          )
        }
      />
      <ListActionRow
        icon="checkmark"
        label={m(msg("Save personal rules"))}
        disabled={saving || !patch}
        onPress={() => void save()}
      />
      <ListActionRow
        icon="doc.on.doc"
        label={m(msg("Copy prompt"))}
        onPress={() => {
          notifyClipboardWriteStart();
          void Clipboard.setStringAsync(sharedPrTrackingPrompt);
        }}
      />
    </SettingsSection>
  );
}
