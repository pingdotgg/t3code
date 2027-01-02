import {
  forgetSavedTextDrafts,
  readSettingsTextDrafts,
  type SettingsTextDrafts,
  withSentTexts,
  withSettingsTextDraft,
} from "@t3tools/client-runtime/settings-text-drafts";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export type WorktreeTextKey = "branchNamePrefix" | "branchNameInstructions" | "worktreesDirectory";

type DraftMap = Readonly<Partial<Record<string, SettingsTextDrafts<WorktreeTextKey>>>>;
type Landed = {
  readonly drafts: SettingsTextDrafts<WorktreeTextKey> | null;
  readonly patch: Partial<Record<WorktreeTextKey, string>>;
};

function withTargetDraft(
  current: DraftMap,
  targetsKey: string,
  drafts: SettingsTextDrafts<WorktreeTextKey> | null,
): DraftMap {
  const next = { ...current };
  if (drafts === null) delete next[targetsKey];
  else next[targetsKey] = drafts;
  return next;
}

/** The page's text fields, saved together from the header or on leaving the page. */
export function useWorktreeTexts(props: {
  readonly targetsKey: string;
  /** Null where the targets differ. */
  readonly saved: Readonly<Record<WorktreeTextKey, string | null>>;
  /** Resolves whether everything saved. */
  readonly write: (patch: ServerSettingsPatch) => Promise<boolean>;
}) {
  const { targetsKey, saved, write } = props;
  const [draftsByTarget, setDraftsByTarget] = useState<DraftMap>({});
  const [discards, setDiscards] = useState(0);
  const [landedByTarget, setLandedByTarget] = useState<Readonly<Partial<Record<string, Landed>>>>(
    {},
  );
  const drafts = draftsByTarget[targetsKey] ?? null;
  const landed = landedByTarget[targetsKey] ?? null;
  // The typed text stays until the server reports it back, so the field never shows the old value.
  if (
    landed !== null &&
    Object.entries(landed.patch).every(([key, text]) => saved[key as WorktreeTextKey] === text)
  ) {
    setLandedByTarget((current) => {
      const next = { ...current };
      delete next[targetsKey];
      return next;
    });
    setDraftsByTarget((current) =>
      withTargetDraft(
        current,
        targetsKey,
        forgetSavedTextDrafts(current[targetsKey] ?? null, landed.drafts, landed.patch),
      ),
    );
  }
  const { typed, patch } = readSettingsTextDrafts(drafts, targetsKey, saved);
  const changed = Object.keys(patch).length > 0;
  return {
    changed,
    /** For a reset: text typed before it must not be saved after it. */
    discard: () => {
      setDraftsByTarget((current) => withTargetDraft(current, targetsKey, null));
      setDiscards((count) => count + 1);
    },
    save: () => {
      if (!changed || drafts === null) return;
      const sent = withSentTexts(drafts, patch);
      const key = targetsKey;
      setDraftsByTarget((current) => withTargetDraft(current, key, sent));
      void write(patch).then((done) => {
        if (done) {
          setLandedByTarget((current) => ({ ...current, [key]: { drafts: sent, patch } }));
        }
      });
    },
    field: (key: WorktreeTextKey) => ({
      /** Remounts the field, which holds its own text, when what it edits changes. */
      fieldKey: `${targetsKey}:${discards}:${JSON.stringify(saved[key])}`,
      text: typed(key) ?? saved[key] ?? "",
      mixed: saved[key] === null,
      setText: (text: string) =>
        setDraftsByTarget((current) =>
          withTargetDraft(
            current,
            targetsKey,
            withSettingsTextDraft(current[targetsKey] ?? null, targetsKey, key, {
              text,
              over: saved[key],
            }),
          ),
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
