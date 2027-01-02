import {
  discardTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  showSettingsTextDrafts,
  withSentTexts,
  withSettingsTextDraft,
  withSettledTexts,
} from "@t3tools/client-runtime/settings-text-drafts";

import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/** A text setting saved on blur, whose text stays with its selection when the save fails. */
export function useScopedTextSetting(
  key: "branchNamePrefix" | "branchNameInstructions" | "worktreesDirectory",
) {
  const { targets, textDrafts, updateTextDrafts } = useSettingsScope();
  const targetsKey = targets
    .map((target) => `${target.environmentId}:${target.projectId}`)
    .join(",");
  const value = useScopedSettings((settings) => settings[key]);
  const mixed = useScopedSettingsMixed([key]);
  const updateSettings = useUpdateScopedSettings();
  const saved = { text: mixed ? null : value };
  const none: SettingsTextDrafts<"text"> = { targetsKey, texts: {} };
  const drafts = showSettingsTextDrafts(textDrafts[key] ?? none, targetsKey, saved);
  const unsaved = readSettingsTextDrafts(drafts, saved).typed("text");
  const setDrafts = (next: SettingsTextDrafts<"text">) =>
    updateTextDrafts((current) => ({ ...current, [key]: next }));
  const discard = () => setDrafts(discardTextDrafts(drafts));
  return {
    mixed,
    /** Remounts the field, which holds its own text, when what it edits changes. */
    fieldKey: `${targetsKey}:${mixed}:${value}`,
    text: unsaved ?? saved.text ?? "",
    /** On blur. Text left from a failed save is sent again, edited or not. */
    commit: (input: string, edited: boolean) => {
      if (!edited && unsaved === null) return;
      const text = input.trim();
      if (text === saved.text) {
        // A save on its way shows as saved already, and may still fail.
        if (text !== unsaved) discard();
        return;
      }
      const patch = { text };
      const sent = withSentTexts(
        withSettingsTextDraft(drafts, "text", { text, over: saved.text }),
        patch,
      );
      setDrafts(sent);
      updateSettings(
        { [key]: text },
        {
          onSaved: () =>
            updateTextDrafts((current) => {
              const settled = withSettledTexts(current[key] ?? sent, targetsKey, patch, true);
              // The saved value shows at once here, so the text has nothing to wait for.
              return {
                ...current,
                [key]: showSettingsTextDrafts(settled, settled.targetsKey, patch),
              };
            }),
        },
      );
    },
    discard,
    reset: (text: string) => {
      discard();
      updateSettings({ [key]: text });
    },
  };
}
