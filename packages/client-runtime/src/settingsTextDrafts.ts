type SettingsTexts<Key extends string> = Partial<
  Record<
    Key,
    {
      readonly text: string;
      /** Every value the field showed since the first edit, such as saves that may still fail. */
      readonly over: readonly (string | null)[];
    }
  >
>;

/** Text typed into the fields of a settings page and not saved yet. */
export interface SettingsTextDrafts<Key extends string> {
  /** What the text is saved to: each target's key, joined by commas. */
  readonly targetsKey: string;
  readonly texts: SettingsTexts<Key>;
  /**
   * Text of other selections whose save has not landed, by their `targetsKey`. A later edit or reset
   * that reaches one of their targets drops it, so old text never overwrites a newer value.
   */
  readonly left: Readonly<Record<string, SettingsTexts<Key>>>;
}

const textsOf = <Key extends string>(
  drafts: SettingsTextDrafts<Key> | null,
  targetsKey: string,
): SettingsTexts<Key> | undefined =>
  drafts?.targetsKey === targetsKey ? drafts.texts : drafts?.left[targetsKey];

const withTexts = <Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  texts: SettingsTexts<Key>,
): SettingsTextDrafts<Key> =>
  drafts.targetsKey === targetsKey
    ? { ...drafts, texts }
    : { ...drafts, left: { ...drafts.left, [targetsKey]: texts } };

/** The texts of other selections, without those of `key` (or of any field) that share a target. */
function textsLeftBeside<Key extends string>(
  drafts: SettingsTextDrafts<Key> | null,
  targetsKey: string,
  key?: Key,
): SettingsTextDrafts<Key>["left"] {
  if (drafts === null) return {};
  const targets = new Set(targetsKey.split(","));
  const left: Record<string, SettingsTexts<Key>> = {};
  for (const [otherKey, texts] of Object.entries({
    ...drafts.left,
    [drafts.targetsKey]: drafts.texts,
  })) {
    if (otherKey === targetsKey) continue;
    const kept: SettingsTexts<Key> = { ...texts };
    if (otherKey.split(",").some((target) => targets.has(target))) {
      if (key === undefined) continue;
      delete kept[key];
    }
    if (Object.keys(kept).length > 0) left[otherKey] = kept;
  }
  return left;
}

/** Each field's text, null where nothing is typed, and the patch that saves what changed. */
export function readSettingsTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key> | null,
  targetsKey: string,
  /** Null where the targets differ. */
  saved: Readonly<Record<Key, string | null>>,
) {
  const patch: Partial<Record<Key, string>> = {};
  const typed = (key: Key): string | null => {
    const draft = textsOf(drafts, targetsKey)?.[key];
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

export function withSettingsTextDraft<Key extends string>(
  drafts: SettingsTextDrafts<Key> | null,
  targetsKey: string,
  key: Key,
  edit: { readonly text: string; /** The value it replaces. */ readonly over: string | null },
): SettingsTextDrafts<Key> {
  const texts = textsOf(drafts, targetsKey);
  const over = new Set(texts?.[key]?.over).add(edit.over);
  // Only a field's first edit looks at other selections, so typing on costs the same with any number.
  const left =
    drafts?.targetsKey === targetsKey && texts?.[key] !== undefined
      ? drafts.left
      : textsLeftBeside(drafts, targetsKey, key);
  return { targetsKey, texts: { ...texts, [key]: { text: edit.text, over: [...over] } }, left };
}

/** For a reset of these targets: no text typed for any of them may be saved after it. */
export function discardSettingsTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key> | null,
  targetsKey: string,
): SettingsTextDrafts<Key> | null {
  return drafts && { targetsKey, texts: {}, left: textsLeftBeside(drafts, targetsKey) };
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
  const texts: SettingsTexts<Key> = { ...textsOf(drafts, targetsKey) };
  for (const key of Object.keys(patch) as Key[]) {
    const draft = texts[key];
    const sent = patch[key];
    if (draft !== undefined && sent !== undefined) {
      texts[key] = { ...draft, over: [...new Set(draft.over).add(sent)] };
    }
  }
  return withTexts(drafts, targetsKey, texts);
}

/** Drops the texts of `sent` once `patch` is saved, but not one typed while the save ran. */
export function forgetSavedTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key> | null,
  targetsKey: string,
  sent: SettingsTextDrafts<Key> | null,
  patch: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> | null {
  if (drafts === null) return null;
  const texts: SettingsTexts<Key> = { ...textsOf(drafts, targetsKey) };
  const sentTexts = textsOf(sent, targetsKey);
  for (const key of Object.keys(patch) as Key[]) {
    if (texts[key] === sentTexts?.[key]) delete texts[key];
  }
  return withTexts(drafts, targetsKey, texts);
}
