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
  const [held, setDrafts] = useState<SettingsTextDrafts<WorktreeTextKey>>({
    targetsKey,
    texts: {},
  });
  const [discards, setDiscards] = useState(0);
  const drafts = showSettingsTextDrafts(held, targetsKey, saved);
  if (drafts !== held) setDrafts(drafts);
  const { typed, patch } = readSettingsTextDrafts(drafts, saved);
  const changed = Object.keys(patch).length > 0;
  return {
    changed,
    /** For a reset: text typed before it must not be saved after it. */
    discard: () => {
      setDrafts(discardTextDrafts);
      setDiscards((count) => count + 1);
    },
    save: () => {
      if (!changed) return;
      const sent = withSentTexts(drafts, patch);
      setDrafts(sent);
      void write(patch).then((done) => {
        if (done) setDrafts((current) => withLandedTexts(current, sent, patch));
      });
    },
    field: (key: WorktreeTextKey) => ({
      /** Remounts the field, which holds its own text, when what it edits changes. */
      fieldKey: `${targetsKey}:${discards}:${JSON.stringify(saved[key])}`,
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
  const save = useRef(props.save);
  useLayoutEffect(() => {
    save.current = props.save;
  });
  useEffect(() => () => save.current(), []);
  return null;
}
