import {
  savedTextSetting,
  TEXT_SETTINGS,
  type TextSettingKey,
  textSettingValue,
} from "@t3tools/client-runtime/settings-text";
import {
  planScopedSettingsPatch,
  settingsFilterScope,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Keyboard } from "react-native";

import type { AppSymbolName } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { Sheet } from "../../components/ui/Sheet";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { canWriteSettingsNow, type ScopedSettings } from "./useScopedSettingsTargets";
import { useSettingsSave } from "./useSettingsWriter";

/** The text saved on every target, opening its form. */
export function TextSettingRow(props: {
  readonly icon: AppSymbolName;
  readonly setting: TextSettingKey;
  readonly targets: ScopedSettings["targets"];
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  return (
    <ListRow
      icon={props.icon}
      label={m(TEXT_SETTINGS[props.setting].title)}
      detail={textSettingValue(props.targets, props.setting, m)}
      disabled={props.disabled}
      onPress={props.onPress}
    />
  );
}

const targetKeys = (targets: ScopedSettings["targets"]) =>
  targets.map((target) => `${target.environment.environmentId}:${target.projectId}`);

/** Edits one text setting for everything the Settings filter selected when it opened. */
export function TextSettingSheet(props: {
  readonly setting: TextSettingKey;
  readonly targets: ScopedSettings["targets"];
  readonly projectSelected: boolean;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { setting, targets } = props;
  const { title, placeholder, footer, multiline } = TEXT_SETTINGS[setting];
  const [opened] = useState(() => ({
    keys: targetKeys(targets),
    saved: savedTextSetting(targets, setting),
  }));
  const [text, setText] = useState(opened.saved ?? "");
  const [edited, setEdited] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState(true);
  const save = useSettingsSave();
  // A save that failed may have reached some environments, so even the first text needs saving then.
  const [tried, setTried] = useState(false);
  const changed = edited && (tried || text.trim() !== opened.saved);

  const submit = async () => {
    if (saving) return;
    Keyboard.dismiss();
    if (!changed) {
      setOpen(false);
      return;
    }
    const connected = new Set(targetKeys(targets));
    if (!opened.keys.every((key) => connected.has(key))) {
      setProblem(gt`The environment is not connected. Reconnect it and try again.`);
      return;
    }
    // One that connected since is left alone: its text was never shown here.
    const shown = targets.filter((target) => opened.keys.includes(targetKeys([target])[0]!));
    setSaving(true);
    setTried(true);
    setProblem(null);
    const environments = shown.map(({ environment }) => environment);
    const scope = settingsFilterScope(
      environments,
      props.projectSelected
        ? shown.flatMap(({ environmentId, projectId }) =>
            projectId === null ? [] : [{ environmentId, id: projectId }],
          )
        : null,
    );
    const failure = await save(environments, (current) =>
      planScopedSettingsPatch(
        scope,
        current,
        { [setting]: text.trim() },
        { canWrite: canWriteSettingsNow },
        m,
      ),
    );
    setSaving(false);
    if (failure === null) setOpen(false);
    else setProblem(failure.description);
  };

  return (
    <Sheet
      title={m(title)}
      open={open}
      dismissDisabled={saving}
      onCloseRequest={
        changed
          ? () =>
              Dialog.alert(gt`Discard changes?`, gt`Your unsaved changes will be lost.`, [
                { text: gt`Keep editing`, style: "cancel" },
                {
                  text: gt`Discard changes`,
                  style: "destructive",
                  onPress: () => setOpen(false),
                },
              ])
          : undefined
      }
      confirm={{ label: gt`Save`, loading: saving, onPress: () => void submit() }}
      onClose={props.onClose}
    >
      <SheetFormScrollView>
        <ListSection problem={problem ?? undefined} footer={m(footer)}>
          <ListInputRow
            accessibilityLabel={m(title)}
            value={text}
            onChangeText={(next) => {
              setText(next);
              setEdited(true);
              setProblem(null);
            }}
            placeholder={
              opened.saved === null
                ? gt({ context: "values differ across targets" })`Mixed`
                : m(placeholder)
            }
            multiline={multiline}
            disabled={saving}
            {...(multiline ? {} : { keyboard: "verbatim" as const })}
          />
        </ListSection>
      </SheetFormScrollView>
    </Sheet>
  );
}
