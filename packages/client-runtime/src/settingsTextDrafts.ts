interface SettingsTextDraft {
  readonly text: string;
  /** Every value the field showed since the first edit, such as saves that may still fail. */
  readonly over: readonly (string | null)[];
  /** Saved, and kept only until the server reports it back. */
  readonly landed?: boolean;
}

type Texts<Key extends string> = Readonly<Partial<Record<Key, SettingsTextDraft>>>;

/**
 * Text typed into the fields of a settings page and not saved yet, by what it is saved to: the
 * page's targets, joined with commas. A save that fails after another selection is shown leaves
 * its text here.
 */
export type SettingsTextDrafts<Key extends string> = Readonly<Record<string, Texts<Key>>>;

/** Each field's text, null where nothing is typed, and the patch that saves what changed. */
export function readSettingsTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  /** Null where the targets differ. */
  saved: Readonly<Record<Key, string | null>>,
) {
  const patch: Partial<Record<Key, string>> = {};
  const typed = (key: Key): string | null => {
    const draft = drafts[targetsKey]?.[key];
    // Someone else saved another value meanwhile, and the field now shows that one. A save that
    // reached only some targets leaves them mixed, and keeps the text to save again.
    const replaced = saved[key] !== null && !draft?.over.includes(saved[key]);
    return draft === undefined || replaced ? null : draft.text;
  };
  for (const key of Object.keys(saved) as Key[]) {
    const text = typed(key)?.trim();
    if (text !== undefined && text !== saved[key]) patch[key] = text;
  }
  return { typed, patch };
}

/** Drops what `drop` picks, and returns the same drafts when that is nothing. */
function withoutTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  drop: (targetsKey: string, key: Key, draft: SettingsTextDraft) => boolean,
): SettingsTextDrafts<Key> {
  let dropped = false;
  const next: Record<string, Texts<Key>> = {};
  for (const [targetsKey, texts] of Object.entries(drafts)) {
    const kept: Partial<Record<Key, SettingsTextDraft>> = { ...texts };
    for (const key of Object.keys(texts) as Key[]) {
      if (!drop(targetsKey, key, texts[key]!)) continue;
      delete kept[key];
      dropped = true;
    }
    if (Object.keys(kept).length > 0) next[targetsKey] = kept;
  }
  return dropped ? next : drafts;
}

function shareTarget(left: string, right: string) {
  const targets = right.split(",");
  return left.split(",").some((target) => targets.includes(target));
}

/** Newer text for a target replaces what another selection with that target still holds. */
export function withSettingsTextDraft<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  key: Key,
  edit: { readonly text: string; /** The value it replaces. */ readonly over: string | null },
): SettingsTextDrafts<Key> {
  const texts = drafts[targetsKey];
  const over = new Set(texts?.[key]?.over).add(edit.over);
  const others = withoutTexts(
    drafts,
    (other, field) => field === key && other !== targetsKey && shareTarget(other, targetsKey),
  );
  return {
    ...others,
    [targetsKey]: { ...texts, [key]: { text: edit.text, over: [...over] } } as Texts<Key>,
  };
}

/**
 * Notes the texts of a save, so a server that reports one back late does not count as someone
 * else's change over what was typed since.
 */
export function withSentTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  patch: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> {
  const texts: Partial<Record<Key, SettingsTextDraft>> = { ...drafts[targetsKey] };
  for (const key of Object.keys(patch) as Key[]) {
    const draft = texts[key];
    const sent = patch[key];
    if (draft !== undefined && sent !== undefined) {
      texts[key] = { ...draft, over: [...new Set(draft.over).add(sent)] };
    }
  }
  return { ...drafts, [targetsKey]: texts };
}

/** Marks the texts of `sent` once `patch` is saved, but not one typed while the save ran. */
export function withLandedTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  sent: SettingsTextDrafts<Key>,
  patch: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> {
  const texts: Partial<Record<Key, SettingsTextDraft>> = { ...drafts[targetsKey] };
  for (const key of Object.keys(patch) as Key[]) {
    const draft = texts[key];
    if (draft !== undefined && draft === sent[targetsKey]?.[key]) {
      texts[key] = { ...draft, landed: true };
    }
  }
  return { ...drafts, [targetsKey]: texts };
}

/**
 * Drops saved texts the server reports back. Until then the shown field keeps its text, so it
 * never flashes the old value; a selection that is not shown has no need to wait.
 */
export function forgetLandedTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  saved: Readonly<Record<Key, string | null>>,
): SettingsTextDrafts<Key> {
  return withoutTexts(
    drafts,
    (key, field, draft) =>
      draft.landed === true && (key !== targetsKey || saved[field] === draft.text.trim()),
  );
}

/** For a reset: drops every text that would be saved to one of these targets. */
export function discardTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
): SettingsTextDrafts<Key> {
  return withoutTexts(drafts, (key) => shareTarget(key, targetsKey));
}
