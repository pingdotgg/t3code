import {
  discardTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  showSettingsTextDrafts,
  withLandedTexts,
  withSentTexts,
  withSettingsTextDraft,
} from "@t3tools/client-runtime/settings-text-drafts";
import { useState } from "react";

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
  const { targets } = useSettingsScope();
  const targetsKey = targets
    .map((target) => `${target.environmentId}:${target.projectId}`)
    .join(",");
  const value = useScopedSettings((settings) => settings[key]);
  const mixed = useScopedSettingsMixed([key]);
  const updateSettings = useUpdateScopedSettings();
  const [held, setDrafts] = useState<SettingsTextDrafts<"text">>({ targetsKey, texts: {} });
  const saved = { text: mixed ? null : value };
  const drafts = showSettingsTextDrafts(held, targetsKey, saved);
  if (drafts !== held) setDrafts(drafts);
  const unsaved = readSettingsTextDrafts(drafts, saved).typed("text");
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
        if (text !== unsaved) setDrafts(discardTextDrafts);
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
        { onSaved: () => setDrafts((current) => withLandedTexts(current, sent, patch)) },
      );
    },
    reset: (text: string) => {
      setDrafts(discardTextDrafts);
      updateSettings({ [key]: text });
    },
  };
}
