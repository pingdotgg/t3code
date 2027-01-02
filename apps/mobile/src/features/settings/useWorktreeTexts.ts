import {
  discardTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  showSettingsTextDrafts,
  withLandedTexts,
  withSentTexts,
  withSettingsTextDraft,
} from "@t3tools/client-runtime/settings-text-drafts";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useEffect, useEffectEvent, useState } from "react";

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
  const [held, setDrafts] = useState<SettingsTextDrafts<WorktreeTextKey>>({
    targetsKey,
    texts: {},
  });
  const drafts = showSettingsTextDrafts(held, targetsKey, saved);
  if (drafts !== held) setDrafts(drafts);
  const { typed, patch } = readSettingsTextDrafts(drafts, saved);
  const changed = Object.keys(patch).length > 0;
  return {
    changed,
    /** For a reset: text typed before it must not be saved after it. */
    discard: () => setDrafts(discardTextDrafts),
    save: () => {
      if (!changed) return;
      const sent = withSentTexts(drafts, patch);
      setDrafts(sent);
      void write(patch).then((done) => {
        if (done) setDrafts((current) => withLandedTexts(current, sent, patch));
      });
    },
    field: (key: WorktreeTextKey) => ({
      text: typed(key) ?? saved[key] ?? "",
      mixed: saved[key] === null,
      setText: (text: string) =>
        setDrafts((current) =>
          // A field of the selection just left can still report its last edit.
          current.targetsKey === targetsKey
            ? withSettingsTextDraft(current, key, { text, over: saved[key] })
            : current,
        ),
    }),
  };
}

export type WorktreeTexts = ReturnType<typeof useWorktreeTexts>;

/** Keyed by what the texts are saved to, so choosing something else saves them there first. */
export function SaveTextsOnLeave(props: { readonly save: () => void }) {
  // Android Back hides the keyboard without ending editing, and then only unmounts.
  const save = useEffectEvent(props.save);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves typed text to server settings when the page unmounts
  useEffect(() => () => save(), []);
  return null;
}
