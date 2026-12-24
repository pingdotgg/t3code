import {
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  withSettingsTextDraft,
} from "@t3tools/client-runtime/settings-text-drafts";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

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
  const saveRef = useRef(save);
  useLayoutEffect(() => {
    saveRef.current = save;
  });
  useEffect(() => () => saveRef.current(), []);
  return {
    changed,
    save,
    field: (key: WorktreeTextKey) => ({
      /** Remounts the field, which holds its own text, when what it edits changes. */
      fieldKey: `${targetsKey}:${saved[key] ?? "mixed"}`,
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
