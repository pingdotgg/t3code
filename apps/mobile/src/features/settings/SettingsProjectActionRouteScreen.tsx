import { useAtom } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  completeProjectAction,
  EMPTY_PROJECT_ACTION_INPUT,
  PROJECT_ACTION_ICONS,
  type ProjectActionInput,
  projectActionChangedSince,
  projectActionInput,
} from "@t3tools/client-runtime/project-actions";
import * as Atom from "effect/reactivity/Atom";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListToggleRow } from "../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { projectScriptMenuIcon } from "../terminal/terminalMenu";
import { useReasonAlert } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { useProjectActions } from "./useProjectActions";
import { useSelectedProject } from "./useSelectedProject";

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
    Atom.withLabel(`mobile:project-action-draft:${key}`),
  ),
);

export function SettingsProjectActionRouteScreen({
  route,
}: StaticScreenProps<{ readonly rowKey: string | null }>) {
  const { rowKey } = route.params;
  const gt = useGT();
  const m = useMessages();
  const showReason = useReasonAlert();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const project = useSelectedProject();
  const actions = useProjectActions(project);
  const [draft, setDraft] = useAtom(
    projectActionDraftAtom(`${project?.group.key ?? ""}\n${rowKey ?? ""}`),
  );
  const [error, setError] = useState<string | null>(null);
  const row = rowKey === null ? null : actions.find(rowKey);
  const title = rowKey === null ? gt`Add action` : gt`Edit action`;
  if (project === null || (rowKey !== null && row === null && !actions.saving)) {
    return (
      <SettingsScreen title={title}>
        <Text className="p-5 text-base text-foreground-muted">
          <T>This action is no longer there.</T>
        </Text>
      </SettingsScreen>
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
    Keyboard.dismiss();
    const complete = completeProjectAction(input, m);
    if ("error" in complete) {
      setError(complete.error);
      return;
    }
    const submit = async () =>
      finish(
        await actions.submit(row, complete.input, {
          id: draft?.createdId ?? null,
          onCreated: (createdId) => setDraft({ input, createdId, base: null }),
        }),
      );
    if (
      row !== null &&
      draft?.base != null &&
      projectActionChangedSince(draft.base, row.script, complete.input)
    ) {
      Dialog.alert(
        gt`Replace the newer version?`,
        gt`This action was changed somewhere else while you edited it.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Discard my changes`, onPress: () => setDraft(null) },
          { text: gt`Replace`, style: "destructive", onPress: () => void submit() },
        ],
      );
      return;
    }
    await submit();
  };
  const remove = async (target: NonNullable<typeof row>) => {
    const failure = await actions.remove(target);
    // The action can be gone with only its shortcut left, so the page may no longer show this.
    if (failure === null) finish(null);
    else showReason(gt`Action not deleted completely`, failure, () => void remove(target));
  };
  const selectedIcon = PROJECT_ACTION_ICONS.find((icon) => icon.id === input.icon);
  const hasPreview = (input.previewUrl ?? "").trim() !== "";
  return (
    <SettingsScreen
      title={title}
      confirm={{
        label: gt`Save`,
        disabled: draft === null || actions.lock !== null,
        loading: actions.saving,
        onPress: () => void save(),
      }}
    >
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection separated problem={error ?? undefined} footer={actions.lock ?? undefined}>
          <ListInputRow
            label={gt`Name`}
            value={input.name}
            onChangeText={(name) => update({ name })}
            placeholder={gt({ context: "example action name" })`Test`}
            disabled={disabled}
          />
          <SettingsSelectRow
            label={gt`Icon`}
            value={selectedIcon === undefined ? "" : m(selectedIcon.label)}
            actions={
              disabled
                ? []
                : PROJECT_ACTION_ICONS.map((icon) => ({
                    id: icon.id,
                    title: m(icon.label),
                    image: projectScriptMenuIcon(icon.id),
                    state: icon.id === input.icon ? ("on" as const) : undefined,
                  }))
            }
            onSelect={(id) => {
              const icon = PROJECT_ACTION_ICONS.find((entry) => entry.id === id);
              if (icon) update({ icon: icon.id });
            }}
          />
        </SettingsSection>
        <SettingsSection title={gt`Command`}>
          <ListInputRow
            accessibilityLabel={gt`Command`}
            keyboard="verbatim"
            multiline
            value={input.command}
            onChangeText={(command) => update({ command })}
            // oxlint-disable-next-line t3code/no-untranslated-copy -- example shell command
            placeholder="bun test"
            disabled={disabled}
          />
        </SettingsSection>
        <SettingsSection
          title={gt`Run on its own`}
          footer={gt`Replaces any other action that runs then.`}
          separated
        >
          <ListToggleRow
            label={gt`When a worktree is created`}
            value={input.runOnWorktreeCreate}
            disabled={disabled}
            onValueChange={(runOnWorktreeCreate) => update({ runOnWorktreeCreate })}
          />
          {input.runOnWorktreeCreate ? (
            <ListToggleRow
              label={gt`Agent waits for it`}
              value={input.waitForSetup}
              disabled={disabled}
              onValueChange={(waitForSetup) => update({ waitForSetup })}
            />
          ) : null}
          <ListToggleRow
            label={gt`When a thread settles`}
            value={input.runOnSettle}
            disabled={disabled}
            onValueChange={(runOnSettle) => update({ runOnSettle })}
          />
        </SettingsSection>
        <SettingsSection separated>
          <ListToggleRow
            label={gt`Stop when the thread settles`}
            value={input.stopOnSettle ?? false}
            disabled={disabled}
            onValueChange={(stopOnSettle) => update({ stopOnSettle })}
          />
        </SettingsSection>
        <SettingsSection
          title={gt`Preview`}
          footer={gt`The desktop app can open this address in its browser when the action runs.`}
          separated
        >
          <ListInputRow
            label={gt`Address`}
            keyboard="url"
            value={input.previewUrl ?? ""}
            onChangeText={(previewUrl) => update({ previewUrl })}
            placeholder="http://localhost:5173"
            disabled={disabled}
          />
          {hasPreview ? (
            <ListToggleRow
              label={gt`Open it automatically`}
              value={input.autoOpenPreview}
              disabled={disabled}
              onValueChange={(autoOpenPreview) => update({ autoOpenPreview })}
            />
          ) : null}
        </SettingsSection>
        {row === null ? null : (
          <SettingsSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Delete action`}
              disabled={disabled}
              onPress={() =>
                void Dialog.confirm({
                  title: gt`Delete "${{ name: row.script.name }}"?`,
                  message: gt`Threads of ${{ project: project.displayName }} can no longer run it.`,
                  confirmText: gt`Delete`,
                  destructive: true,
                  onConfirm: () => void remove(row),
                })
              }
            />
          </SettingsSection>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}
