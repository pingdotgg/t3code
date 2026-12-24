import { useAtom } from "@effect/atom-react";
import {
  completeProjectAction,
  EMPTY_PROJECT_ACTION_INPUT,
  PROJECT_ACTION_ICONS,
  type ProjectActionInput,
  projectActionChangedSince,
  projectActionInput,
  projectActionTiming,
} from "@t3tools/client-runtime/project-actions";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { T3ProjectFileScript } from "@t3tools/contracts/t3ProjectFile";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirm, dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { projectScriptMenuIcon } from "../terminal/terminalMenu.ts";
import { ActionRow, FieldRow, Note, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";
import { ProblemRow, showReason } from "./ProblemRow.tsx";
import { useProjectSettings } from "./ProjectIconScreens.tsx";
import { useProjectActions } from "./useProjectActions.ts";

const NO_MEMBERS: ReadonlyArray<EnvironmentProject> = [];

/** The commands a project offers in its threads, and the ones its `t3.json` could add. */
export function ProjectActionsSection(props: {
  readonly groupKey: string;
  readonly displayName: string;
  readonly members: ReadonlyArray<EnvironmentProject>;
  readonly labelOf: (target: Pick<EnvironmentProject, "environmentId">) => string | null;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const actions = useProjectActions(props.members);
  const locked = actions.lock !== null;
  const blocked = locked || actions.saving;
  const open = (rowKey: string | null) =>
    navigation.push("ProjectAction", { groupKey: props.groupKey, rowKey });
  const restore = async () => {
    const confirmed = await confirm({
      title: m(msg("Use the default actions?")),
      message: m(msg`This removes the actions set for ${{ project: props.displayName }}.`),
      confirmText: m(msg("Remove")),
      destructive: true,
    });
    if (confirmed) actions.restoreDefaults();
  };
  return (
    <GroupedSection
      title={m(msg("Actions"))}
      footer={
        actions.lock ??
        m(msg("Commands you can run in this project's threads, from the terminal menu."))
      }
    >
      {actions.rows.map((row) => {
        const timing = projectActionTiming(row.script, m);
        return (
          <GroupedRow
            key={row.key}
            icon={projectScriptMenuIcon(row.script.icon)}
            title={row.script.name}
            {...(timing === null ? {} : { subtitle: timing })}
            subtitleLines={1}
            {...(row.everywhere
              ? {}
              : { detail: row.targets.map((target) => props.labelOf(target) ?? "").join(", ") })}
            chevron
            disabled={blocked}
            onPress={() => open(row.key)}
          />
        );
      })}
      <GroupedRow
        key="add"
        icon="plus"
        title={m(msg("Add action"))}
        chevron
        disabled={blocked}
        onPress={() => open(null)}
      />
      {actions.importable.length > 0 && !locked ? (
        <ImportRow
          key="import"
          scripts={actions.importable}
          busy={actions.saving}
          onImport={actions.importAction}
        />
      ) : null}
      {actions.overridden && !locked ? (
        <GroupedRow
          key="defaults"
          icon="arrow.uturn.backward"
          title={m(msg("Use the default actions"))}
          disabled={actions.saving}
          onPress={() => void restore()}
        />
      ) : null}
      {actions.invalidFile ? (
        <ProblemRow
          key="invalid"
          icon="exclamationmark.triangle"
          title={m(msg("t3.json is invalid"))}
          reason={m(
            msg("Its actions and icons are ignored. Check the JSON syntax and icon values."),
          )}
        />
      ) : null}
    </GroupedSection>
  );
}

/** Adds an action from `t3.json`: the only one right away, or one picked from a menu. */
function ImportRow(props: {
  readonly scripts: ReadonlyArray<T3ProjectFileScript>;
  readonly busy: boolean;
  readonly onImport: (script: T3ProjectFileScript) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [only] = props.scripts;
  if (props.scripts.length === 1 && only) {
    return (
      <GroupedRow
        icon="arrow.down.circle"
        title={m(msg`Import "${{ name: only.name }}" from t3.json`)}
        disabled={props.busy}
        onPress={() => props.onImport(only)}
      />
    );
  }
  return (
    <View>
      <GroupedRow
        icon="arrow.down.circle"
        title={m(msg("Import from t3.json"))}
        disabled={props.busy}
        accessory={<Icon name="chevron.down" size={14} color={theme.chevron} />}
      />
      {props.busy ? null : (
        <MenuOverlay
          accessibilityTitle={m(msg("Import from t3.json"))}
          items={props.scripts.map((script, index) => ({
            id: String(index),
            title: script.name,
            systemImage: projectScriptMenuIcon(script.icon ?? "play"),
            group: "scripts",
            on: false,
          }))}
          onSelect={(id) => {
            const script = props.scripts[Number(id)];
            if (script !== undefined) props.onImport(script);
          }}
        />
      )}
    </View>
  );
}

interface ActionDraft {
  readonly input: ProjectActionInput;
  /** Set once a new action reached some checkout, so a retry finishes that one. */
  readonly createdId: string | null;
  /** The saved action as it was when the draft began, to notice a change made elsewhere. */
  readonly base: ProjectActionInput | null;
}

/** Each action being edited, kept while the app runs so going back loses nothing. */
const projectActionDraftAtom = Atom.family((key: string) =>
  Atom.make<ActionDraft | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`nitro:project-action-draft:${key}`),
  ),
);

export function ProjectActionScreen() {
  const { groupKey, rowKey } = useRoute().params as SettingsRoutes["ProjectAction"];
  const m = useMessages();
  const navigation = useNavigation();
  const project = useProjectSettings(groupKey);
  const actions = useProjectActions(project?.members ?? NO_MEMBERS);
  const [draft, setDraft] = useAtom(projectActionDraftAtom(`${groupKey}\n${rowKey ?? ""}`));
  const [error, setError] = useState<string | null>(null);
  // The fields keep their own text, so discarding a draft draws new ones.
  const [formKey, setFormKey] = useState(0);
  const row = rowKey === null ? null : actions.find(rowKey);
  if (project === null || (rowKey !== null && row === null && !actions.saving)) {
    return (
      <SettingsPage>
        <Note>{m(msg("This action is no longer there."))}</Note>
      </SettingsPage>
    );
  }
  const input =
    draft?.input ?? (row === null ? EMPTY_PROJECT_ACTION_INPUT : projectActionInput(row.script));
  const disabled = actions.saving || actions.lock !== null;
  const update = (patch: Partial<ProjectActionInput>) => {
    setDraft({
      input: { ...input, ...patch },
      createdId: draft?.createdId ?? null,
      base: draft?.base ?? (row === null ? null : projectActionInput(row.script)),
    });
    setError(null);
  };
  const finish = (failure: string | null) => {
    if (failure !== null) {
      setError(failure);
      return;
    }
    setDraft(null);
    if (navigation.isFocused()) navigation.goBack();
  };
  const save = async () => {
    dismissKeyboard();
    const complete = completeProjectAction(input, m);
    if ("error" in complete) {
      setError(complete.error);
      return;
    }
    if (
      row !== null &&
      draft?.base != null &&
      projectActionChangedSince(draft.base, row.script, complete.input)
    ) {
      const choice = await showAlert(
        m(msg("Replace the newer version?")),
        m(msg("This action was changed somewhere else while you edited it.")),
        [
          { title: m(msg("Cancel")), style: "cancel" },
          { title: m(msg("Discard my changes")) },
          { title: m(msg("Replace")), style: "destructive" },
        ],
      );
      if (choice === 1) {
        setDraft(null);
        setFormKey((key) => key + 1);
      }
      if (choice !== 2) return;
    }
    finish(
      await actions.submit(row, complete.input, {
        id: draft?.createdId ?? null,
        onCreated: (createdId) => setDraft({ input, createdId, base: null }),
      }),
    );
  };
  const remove = async () => {
    if (row === null) return;
    const confirmed = await confirm({
      title: m(msg`Delete "${{ name: row.script.name }}"?`),
      message: m(msg`Threads of ${{ project: project.displayName }} can no longer run it.`),
      confirmText: m(msg("Delete")),
      destructive: true,
    });
    if (confirmed) await removeNow(row);
  };
  const removeNow = async (target: NonNullable<typeof row>) => {
    const failure = await actions.remove(target);
    // The action can be gone with only its shortcut left, so the page may no longer show this.
    if (failure === null) finish(null);
    else {
      await showReason(
        m(msg("Action not deleted completely")),
        failure,
        () => void removeNow(target),
      );
    }
  };
  const selectedIcon = PROJECT_ACTION_ICONS.find((icon) => icon.id === input.icon);
  const hasPreview = (input.previewUrl ?? "").trim() !== "";
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: rowKey === null ? m(msg("Add action")) : m(msg("Edit action")) }}
        confirm={{
          label: m(msg("Save")),
          disabled: draft === null || actions.lock !== null,
          busyLabel: actions.saving ? m(msg("Saving…")) : undefined,
          onPress: () => void save(),
        }}
      />
      <SettingsPage key={formKey} lazy>
        <GroupedSection
          key="identity"
          separated
          problem={error ?? undefined}
          {...(actions.lock === null ? {} : { footer: actions.lock })}
        >
          <FieldRow
            label={m(msg("Name"))}
            placeholder={m(msg({ context: "example action name" })`Test`)}
            defaultValue={input.name}
            disabled={disabled}
            onChange={(name) => update({ name })}
          />
          <ValueRow
            label={m(msg("Icon"))}
            value={selectedIcon === undefined ? "" : m(selectedIcon.label)}
            chevron="down"
            disabled={disabled}
            menu={
              <MenuOverlay
                accessibilityTitle={m(msg("Icon"))}
                items={PROJECT_ACTION_ICONS.map((icon) => ({
                  id: icon.id,
                  title: m(icon.label),
                  systemImage: projectScriptMenuIcon(icon.id),
                  group: "icon",
                  on: icon.id === input.icon,
                }))}
                onSelect={(id) => {
                  const icon = PROJECT_ACTION_ICONS.find((entry) => entry.id === id);
                  if (icon !== undefined) update({ icon: icon.id });
                }}
              />
            }
          />
        </GroupedSection>
        <GroupedSection key="command" title={m(msg("Command"))}>
          <FieldRow
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
            placeholder="bun test"
            defaultValue={input.command}
            multiline
            verbatim
            disabled={disabled}
            onChange={(command) => update({ command })}
          />
        </GroupedSection>
        <GroupedSection
          key="timing"
          title={m(msg("Run on its own"))}
          footer={m(msg("Replaces any other action that runs then."))}
          separated
        >
          <ToggleRow
            title={m(msg("When a worktree is created"))}
            value={input.runOnWorktreeCreate}
            disabled={disabled}
            onChange={(runOnWorktreeCreate) => update({ runOnWorktreeCreate })}
          />
          {input.runOnWorktreeCreate ? (
            <ToggleRow
              title={m(msg("Agent waits for it"))}
              value={input.waitForSetup}
              disabled={disabled}
              onChange={(waitForSetup) => update({ waitForSetup })}
            />
          ) : null}
          <ToggleRow
            title={m(msg("When a thread settles"))}
            value={input.runOnSettle}
            disabled={disabled}
            onChange={(runOnSettle) => update({ runOnSettle })}
          />
        </GroupedSection>
        <GroupedSection key="stop">
          <ToggleRow
            title={m(msg("Stop when the thread settles"))}
            value={input.stopOnSettle ?? false}
            disabled={disabled}
            onChange={(stopOnSettle) => update({ stopOnSettle })}
          />
        </GroupedSection>
        <GroupedSection
          key="preview"
          title={m(msg("Preview"))}
          footer={m(
            msg("The desktop app can open this address in its browser when the action runs."),
          )}
          separated
        >
          <FieldRow
            label={m(msg("Address"))}
            placeholder="http://localhost:5173"
            defaultValue={input.previewUrl ?? ""}
            verbatim
            disabled={disabled}
            onChange={(previewUrl) => update({ previewUrl })}
          />
          {hasPreview ? (
            <ToggleRow
              title={m(msg("Open it automatically"))}
              value={input.autoOpenPreview}
              disabled={disabled}
              onChange={(autoOpenPreview) => update({ autoOpenPreview })}
            />
          ) : null}
        </GroupedSection>
        {row === null ? null : (
          <GroupedSection key="delete">
            <ActionRow
              icon="trash"
              destructive
              title={m(msg("Delete action"))}
              disabled={disabled}
              onPress={() => void remove()}
            />
          </GroupedSection>
        )}
      </SettingsPage>
    </View>
  );
}
