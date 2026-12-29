import { savedTextSetting, TEXT_SETTINGS } from "@t3tools/client-runtime/settings-text";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { msg } from "gt-i18n";
import { useLayoutEffect, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard, showAlert } from "../../ui/uikit.ts";
import { FieldRow, SettingsPage } from "./controls.tsx";
import { useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import {
  planServerSettingsWrites,
  resolveMobileSettingsTargets,
  type ScopedMobileSettingsTarget,
} from "./scopedServerSettings.ts";
import { saveSettingsWrites } from "./settingsWrites.ts";

const targetKeys = (targets: ReadonlyArray<ScopedMobileSettingsTarget>) =>
  targets.map((target) => `${target.environment.environmentId}:${target.projectId ?? ""}`);

/** apps/mobile's TextSettingSheet: edits one text setting for everything the filter selected. */
export function TextSettingScreen() {
  const { setting, draft } = useRoute().params as SettingsRoutes["TextSetting"];
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsScopeFilter();
  const projectSelected = selectedProjectKey !== null;
  const targets = resolveMobileSettingsTargets(
    selectedTargets,
    projectSelected
      ? (projectGroups
          .find((group) => group.key === selectedProjectKey)
          ?.members.map((member) => member.project) ?? [])
      : null,
  );
  const { title, placeholder, footer, multiline } = TEXT_SETTINGS[setting];
  const [opened] = useState(
    () => draft?.opened ?? { keys: targetKeys(targets), saved: savedTextSetting(targets, setting) },
  );
  const [text, setText] = useState(draft?.text ?? opened.saved ?? "");
  const [edited, setEdited] = useState(draft !== undefined);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // A save that failed may have reached some environments, so even the first text needs saving then.
  const [tried, setTried] = useState(draft?.tried ?? false);
  const changed = edited && (tried || text.trim() !== opened.saved);
  const leavingRef = useRef(false);

  useLayoutEffect(() => {
    if (!changed) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (leavingRef.current) return;
      const { action } = event.data;
      // As on a provider's page: UIKit reports a closed sheet once it is gone, so Keep editing
      // opens it again with the text.
      const closed = Platform.OS === "ios" && action.type === "POP";
      if (!closed) event.preventDefault();
      void showAlert(m(msg("Discard changes?")), m(msg("Your unsaved changes will be lost.")), [
        { title: m(msg("Keep editing")), style: "cancel" },
        { title: m(msg("Discard changes")), style: "destructive" },
      ]).then((choice) => {
        if (choice === 1) {
          if (!closed) navigation.dispatch(action);
        } else if (closed) {
          navigation.push("TextSetting", { setting, draft: { text, opened, tried } });
        }
      });
    });
  }, [changed, navigation, m, setting, text, opened, tried]);

  const submit = async () => {
    if (saving) return;
    dismissKeyboard();
    if (changed) {
      const connected = new Set(targetKeys(targets));
      if (opened.keys.length === 0 || !opened.keys.every((key) => connected.has(key))) {
        setProblem(m(msg("The environment is not connected. Reconnect it and try again.")));
        return;
      }
      // One that connected since is left alone: its text was never shown here.
      const shown = targets.filter((target) => opened.keys.includes(targetKeys([target])[0]!));
      if (
        !shown.every(({ environment }) =>
          readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope),
        )
      ) {
        setProblem(m(msg("This connection can no longer change settings.")));
        return;
      }
      setSaving(true);
      setTried(true);
      setProblem(null);
      const failure = await saveSettingsWrites(
        shown,
        planServerSettingsWrites(shown, projectSelected, { [setting]: text.trim() }),
      );
      setSaving(false);
      if (failure !== null) {
        setProblem(failure.message);
        return;
      }
    }
    leavingRef.current = true;
    if (navigation.isFocused()) navigation.goBack();
  };

  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(title) }}
        confirm={{
          label: m(msg("Save")),
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          onPress: () => void submit(),
        }}
      />
      <SettingsPage lazy>
        <GroupedSection key="text" problem={problem ?? undefined} footer={m(footer)}>
          <FieldRow
            defaultValue={draft?.text ?? opened.saved ?? ""}
            placeholder={
              opened.saved === null
                ? m(msg({ context: "values differ across targets" })`Mixed`)
                : m(placeholder)
            }
            multiline={multiline}
            verbatim={!multiline}
            disabled={saving}
            onChange={(next) => {
              setText(next);
              setEdited(true);
              setProblem(null);
            }}
          />
        </GroupedSection>
      </SettingsPage>
    </View>
  );
}
