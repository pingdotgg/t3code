import {
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  withSettingsTextDraft,
} from "@t3tools/client-runtime/settings-text-drafts";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useEffect, useEffectEvent, useState } from "react";

export type WorktreeTextKey = "worktreesDirectory" | "branchNamePrefix" | "branchNameInstructions";

/** The page's text fields, saved together from the header or on leaving the page. */
export function useWorktreeTexts(props: {
  readonly targetsKey: string;
  /** Null where the targets differ. */
  readonly saved: Readonly<Record<WorktreeTextKey, string | null>>;
  readonly write: (patch: ServerSettingsPatch) => void;
}) {
  const { targetsKey, saved, write } = props;
  const [drafts, setDrafts] = useState<SettingsTextDrafts<WorktreeTextKey> | null>(null);
  const { typed, patch } = readSettingsTextDrafts(drafts, targetsKey, saved);
  const changed = Object.keys(patch).length > 0;
  const save = () => {
    if (changed) write(patch);
  };
  // Android Back hides the keyboard without ending editing, and then only unmounts.
  const saveOnLeave = useEffectEvent(save);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves typed text to server settings when the page unmounts
  useEffect(() => () => saveOnLeave(), []);
  return {
    changed,
    save,
    field: (key: WorktreeTextKey) => ({
      text: typed(key) ?? saved[key] ?? "",
      mixed: saved[key] === null,
      setText: (text: string) =>
        setDrafts((current) =>
          withSettingsTextDraft(current, targetsKey, key, { text, over: saved[key] }),
        ),
    }),
  };
}

export type WorktreeTexts = ReturnType<typeof useWorktreeTexts>;
