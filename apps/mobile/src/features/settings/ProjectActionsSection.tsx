import { useNavigation } from "@react-navigation/native";
import { projectActionTiming } from "@t3tools/client-runtime/project-actions";
import type { ProjectScript } from "@t3tools/contracts/project";
import type { T3ProjectFileScript } from "@t3tools/contracts/t3ProjectFile";
import { useGT, useMessages } from "gt-react-native";
import { Pressable } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { projectScriptMenuIcon } from "../terminal/terminalMenu";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";
import { useProjectActions } from "./useProjectActions";
import type { useSelectedProject } from "./useSelectedProject";

/** The commands a project offers in its threads, and the ones its `t3.json` could add. */
export function ProjectActionsSection({
  project,
}: {
  readonly project: NonNullable<ReturnType<typeof useSelectedProject>>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const actions = useProjectActions(project);
  const locked = actions.lock !== null;
  const blocked = locked || actions.saving;
  const labelOf = (environmentId: string) =>
    project.targets.find((target) => target.environmentId === environmentId)?.label ?? "";
  const timingOf = (script: ProjectScript) => {
    const description = projectActionTiming(script, m);
    return description === null ? {} : { description };
  };
  return (
    <SettingsSection
      title={gt`Actions`}
      footer={
        actions.lock ?? gt`Commands you can run in this project's threads, from the terminal menu.`
      }
    >
      {actions.rows.map((row) => (
        <ListRow
          key={row.key}
          icon={projectScriptMenuIcon(row.script.icon)}
          label={row.script.name}
          {...timingOf(row.script)}
          oneLine
          {...(row.everywhere
            ? {}
            : { detail: row.targets.map((target) => labelOf(target.environmentId)).join(", ") })}
          disabled={blocked}
          onPress={() => navigation.navigate("SettingsProjectAction", { rowKey: row.key })}
        />
      ))}
      <ListRow
        icon="plus"
        label={gt`Add action`}
        disabled={blocked}
        onPress={() => navigation.navigate("SettingsProjectAction", { rowKey: null })}
      />
      {actions.importable.length > 0 && !locked ? (
        <ImportRow
          scripts={actions.importable}
          busy={actions.saving}
          onImport={(script) => actions.importAction(script)}
        />
      ) : null}
      {actions.overridden && !locked ? (
        <ListActionRow
          icon="arrow.uturn.backward"
          label={gt`Use the default actions`}
          disabled={actions.saving}
          onPress={() =>
            void Dialog.confirm({
              title: gt`Use the default actions?`,
              message: gt`This removes the actions set for ${{ project: project.displayName }}.`,
              confirmText: gt`Remove`,
              destructive: true,
              onConfirm: actions.restoreDefaults,
            })
          }
        />
      ) : null}
      {actions.invalidFile ? (
        <ProblemRow
          icon="exclamationmark.triangle"
          title={gt`t3.json is invalid`}
          reason={gt`Its actions and icons are ignored. Check the JSON syntax and icon values.`}
        />
      ) : null}
    </SettingsSection>
  );
}

/** Adds an action from `t3.json`: the only one right away, or one picked from a menu. */
function ImportRow(props: {
  readonly scripts: ReadonlyArray<T3ProjectFileScript>;
  readonly busy: boolean;
  readonly onImport: (script: T3ProjectFileScript) => void;
}) {
  const gt = useGT();
  const [only] = props.scripts;
  if (props.scripts.length === 1 && only) {
    return (
      <ListActionRow
        icon="arrow.down.circle"
        label={gt`Import "${{ name: only.name }}" from t3.json`}
        loading={props.busy}
        onPress={() => props.onImport(only)}
      />
    );
  }
  return (
    <Menu
      actions={props.scripts.map((script, index) => ({
        id: String(index),
        title: script.name,
        image: projectScriptMenuIcon(script.icon ?? "play"),
        attributes: { disabled: props.busy },
      }))}
      onPressAction={({ nativeEvent }) => {
        const script = props.scripts[Number(nativeEvent.event)];
        if (script) props.onImport(script);
      }}
    >
      <Pressable accessibilityRole="button" className="active:opacity-70">
        <ListRowLayout
          icon="arrow.down.circle"
          label={gt`Import from t3.json`}
          disabled={props.busy}
          accessory={
            <SymbolView
              name="chevron.down"
              size={14}
              tintColorClassName="accent-chevron"
              type="monochrome"
            />
          }
        />
      </Pressable>
    </Menu>
  );
}
