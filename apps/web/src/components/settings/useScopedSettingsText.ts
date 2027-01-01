import {
  discardSettingsTextDrafts,
  forgetSavedTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  withSentTexts,
  withSettingsTextDraft,
} from "@t3tools/client-runtime/settings-text-drafts";
import { useRef, useState } from "react";

import type { ScopedSettingsTarget } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

type Targets = readonly Pick<ScopedSettingsTarget, "environmentId" | "projectId">[];

const keyOf = (targets: Targets) =>
  targets.map((target) => `${target.environmentId}:${target.projectId}`).join(",");

/** A text setting saved on blur. Text whose save failed stays in the field, to save on a later blur. */
export function useScopedSettingsText(
  setting: "branchNamePrefix" | "branchNameInstructions" | "worktreesDirectory",
) {
  const { targets } = useSettingsScope();
  const settings = useScopedSettings();
  const mixed = useScopedSettingsMixed([setting]);
  const updateSettings = useUpdateScopedSettings();
  const [drafts, setDrafts] = useState<SettingsTextDrafts<"text"> | null>(null);
  const edited = useRef(false);
  const targetsKey = keyOf(targets);
  const saved = mixed ? null : settings[setting];
  const typed = readSettingsTextDrafts(drafts, targetsKey, { text: saved }).typed("text");
  const text = typed ?? saved ?? "";

  const discard = (replaced: Targets = targets) =>
    setDrafts((current) => discardSettingsTextDrafts(current, keyOf(replaced)));

  return {
    mixed,
    saved,
    /** For a reset: text typed for these targets must not be saved after it. */
    discard,
    /** Remounts the uncontrolled field when what it shows changes. */
    fieldKey: `${targetsKey}:${mixed}:${text}`,
    text,
    onEdit: () => {
      edited.current = true;
    },
    onBlur: (input: string) => {
      if (!edited.current && typed === null) return;
      edited.current = false;
      const value = input.trim();
      if (value === saved) {
        // While a save runs, `saved` already shows its text, which must stay in case it fails.
        if (value !== typed) discard();
        return;
      }
      const sent = withSentTexts(
        withSettingsTextDraft(drafts, targetsKey, "text", { text: value, over: saved }),
        targetsKey,
        { text: value },
      );
      setDrafts(sent);
      updateSettings(
        { [setting]: value },
        {
          onSaved: () =>
            setDrafts((current) =>
              forgetSavedTextDrafts(current, targetsKey, sent, { text: value }),
            ),
        },
      );
    },
  };
}
