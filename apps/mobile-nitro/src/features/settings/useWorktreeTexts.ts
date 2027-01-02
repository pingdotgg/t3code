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

function targetsOverlap(left: string, right: string) {
  if (left === right) return true;
  const ids = new Set(left.split(","));
  return right.split(",").some((id) => ids.has(id));
}

function dropOverlappingTargets<T>(
  current: Readonly<Partial<Record<string, T>>>,
  targetsKey: string,
  keepCurrent: boolean,
): Partial<Record<string, T>> {
  const next: Partial<Record<string, T>> = {};
  for (const [key, value] of Object.entries(current)) {
    if (value === undefined) continue;
    if (targetsOverlap(key, targetsKey) && !(keepCurrent && key === targetsKey)) continue;
    next[key] = value;
  }
  return next;
}

function dropOverlappingField(
  current: DraftMap,
  targetsKey: string,
  field: WorktreeTextKey,
): DraftMap {
  const next: Record<string, SettingsTextDrafts<WorktreeTextKey>> = {};
  for (const [key, drafts] of Object.entries(current)) {
    if (drafts === undefined) continue;
    if (key === targetsKey || !targetsOverlap(key, targetsKey)) {
      next[key] = drafts;
      continue;
    }
    const texts = { ...drafts.texts };
    delete texts[field];
    if (Object.keys(texts).length > 0) next[key] = { ...drafts, texts };
  }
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
      setDraftsByTarget((current) => dropOverlappingTargets(current, targetsKey, false));
      setLandedByTarget((current) => dropOverlappingTargets(current, targetsKey, false));
      setDiscards((count) => count + 1);
    },
    save: () => {
      if (!changed || drafts === null) return;
      const sent = withSentTexts(drafts, patch);
      const key = targetsKey;
      setDraftsByTarget((current) => {
        let next = withTargetDraft(current, key, sent);
        for (const field of Object.keys(patch) as WorktreeTextKey[]) {
          next = dropOverlappingField(next, key, field);
        }
        return next;
      });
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
      setText: (text: string) => {
        setDraftsByTarget((current) =>
          withTargetDraft(
            dropOverlappingField(current, targetsKey, key),
            targetsKey,
            withSettingsTextDraft(current[targetsKey] ?? null, targetsKey, key, {
              text,
              over: saved[key],
            }),
          ),
        );
        setLandedByTarget((current) => dropOverlappingTargets(current, targetsKey, true));
      },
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
