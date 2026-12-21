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
import { msg } from "gt-i18n";
import { AsyncResult, Atom } from "effect/reactivity";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useMessages } from "../../i18n/messages.ts";
import { projectEnvironment } from "../../state/projects.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { chooseOption, copyText, prompt } from "../../ui/uikit.ts";
import { ActionRow, ToggleRow } from "./controls.tsx";

const NO_FILE = Atom.make(AsyncResult.initial<never, never>(false)).pipe(
  Atom.withLabel("nitro:tracking:no-file"),
);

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
  const file = useAtomValue(
    enabled && canRead && workspaceRoot
      ? projectEnvironment.readFile({
          environmentId,
          input: { cwd: workspaceRoot, relativePath: T3_PROJECT_FILE_NAME, allowMissing: true },
        })
      : NO_FILE,
  );
  if (!enabled || !repository || !config) return null;
  const settings = config.settings;
  const editor = prTrackingEditor(
    settings,
    id,
    repository,
    trackingFile(AsyncResult.getOrElse(file, () => null)),
  );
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

  const save = async () => {
    if (!patch || saving) return;
    setSaving(true);
    await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch } },
      { reportFailure: true },
    );
    setSaving(false);
  };
  const edit = (
    title: string,
    initialValue: string,
    onConfirm: (value: string) => void,
    placeholder = "",
  ) => {
    void prompt({ title, initialValue, placeholder, confirmText: m(msg("Done")) }).then((value) => {
      if (value !== undefined) onConfirm(value);
    });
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
    <GroupedSection
      title={m(msg("PR tracking"))}
      footer={m(
        msg("Shared rules shown here come from this checkout. Tracking uses the PR’s base branch."),
      )}
    >
      <ToggleRow
        title={m(msg("Track new pull requests automatically"))}
        description={subtitle}
        value={autoTrack}
        onChange={setAutoTrack}
        disabled={saving}
      />
      <ActionRow
        icon="clock"
        title={delayTitle + " · " + (days || String(editor.inheritedDays))}
        disabled={saving}
        onPress={() => edit(delay + " (1–365)", days, setDays, String(editor.inheritedDays))}
      />
      {trackingLabelRows(editor, labels, m).map(
        ({ name, title, selected, choices, text, description }) => (
          <GroupedRow
            key={name}
            icon="tag"
            title={name}
            detail={title}
            {...(description ? { subtitle: description } : {})}
            disabled={saving}
            onPress={() => {
              void chooseOption(name, [
                ...choices.map((item) => ({ title: item.title, selected: item.id === selected })),
                { title: labelText, selected: false },
              ]).then((index) => {
                if (index === choices.length) return editText(name, text);
                const item = choices[index];
                if (item)
                  setLabels((previous) => updateTrackingLabel(previous, name, { action: item.id }));
              });
            }}
          />
        ),
      )}
      <ActionRow
        icon="plus"
        title={m(msg("Add label rule"))}
        disabled={saving}
        onPress={() =>
          edit(m(msg("Label name")), "", (value) =>
            setLabels((previous) => addTrackingLabel(previous, value)),
          )
        }
      />
      <ActionRow
        icon="checkmark"
        title={m(msg("Save personal rules"))}
        disabled={saving || !patch}
        onPress={() => void save()}
      />
      <ActionRow
        icon="doc.on.doc"
        title={m(msg("Copy prompt"))}
        onPress={() => {
          copyText(sharedPrTrackingPrompt);
        }}
      />
    </GroupedSection>
  );
}
