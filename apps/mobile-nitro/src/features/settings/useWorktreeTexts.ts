import {
  forgetSavedSelectionTexts,
  putSentSettingsTexts,
  putSettingsTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  type SettingsTextDraftsBySelection,
  settingsTextDraftsFor,
  typeSettingsText,
  withSentTexts,
} from "@t3tools/client-runtime/settings-text-drafts";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export type WorktreeTextKey = "branchNamePrefix" | "branchNameInstructions" | "worktreesDirectory";

/** The page's text fields, saved together from the header or on leaving the page. */
export function useWorktreeTexts(props: {
  readonly targetsKey: string;
  /** Null where the targets differ. */
  readonly saved: Readonly<Record<WorktreeTextKey, string | null>>;
  /** Resolves whether everything saved. */
  readonly write: (patch: ServerSettingsPatch) => Promise<boolean>;
}) {
  const { targetsKey, saved, write } = props;
  const [allDrafts, setAllDrafts] = useState<SettingsTextDraftsBySelection<WorktreeTextKey>>({
    current: null,
    left: null,
  });
  const drafts = settingsTextDraftsFor(allDrafts, targetsKey);
  const [discards, setDiscards] = useState(0);
  const [landed, setLanded] = useState<{
    readonly drafts: SettingsTextDrafts<WorktreeTextKey>;
    readonly patch: Partial<Record<WorktreeTextKey, string>>;
  } | null>(null);
  // The typed text stays until the server reports it back, so the field never shows the old value.
  // Texts set aside for another selection's have no field to keep right, and must not be sent again.
  if (
    landed !== null &&
    (landed.drafts.targetsKey === targetsKey
      ? Object.entries(landed.patch).every(([key, text]) => saved[key as WorktreeTextKey] === text)
      : allDrafts.current?.targetsKey !== landed.drafts.targetsKey)
  ) {
    setLanded(null);
    setAllDrafts((all) => forgetSavedSelectionTexts(all, landed.drafts, landed.patch));
  }
  const { typed, patch } = readSettingsTextDrafts(drafts, targetsKey, saved);
  const changed = Object.keys(patch).length > 0;
  return {
    changed,
    /** For a reset: text typed before it must not be saved after it. */
    discard: () => {
      setAllDrafts((all) => putSettingsTextDrafts(all, { targetsKey, texts: {} }));
      setDiscards((count) => count + 1);
    },
    save: () => {
      if (drafts === null) return;
      const sent = withSentTexts(drafts, patch);
      setAllDrafts((all) => putSentSettingsTexts(all, sent, patch));
      if (!changed) return;
      void write(patch).then((done) => {
        if (done) setLanded({ drafts: sent, patch });
      });
    },
    field: (key: WorktreeTextKey) => ({
      /** Remounts the field, which holds its own text, when what it edits changes. */
      fieldKey: `${targetsKey}:${discards}:${JSON.stringify(saved[key])}`,
      text: typed(key) ?? saved[key] ?? "",
      mixed: saved[key] === null,
      setText: (text: string) =>
        setAllDrafts((all) => typeSettingsText(all, targetsKey, key, { text, over: saved[key] })),
    }),
  };
}

export type WorktreeTexts = ReturnType<typeof useWorktreeTexts>;

/** Keyed by what the texts are saved to, so choosing something else saves them there first. */
export function SaveTextsOnLeave(props: { readonly save: () => void }) {
  const save = useRef(props.save);
  useLayoutEffect(() => {
    save.current = props.save;
  });
  useEffect(() => () => save.current(), []);
  return null;
}
