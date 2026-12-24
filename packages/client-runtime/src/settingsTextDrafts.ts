/** Text typed into the fields of a settings page and not saved yet. */
export interface SettingsTextDrafts<Key extends string> {
  /** What the text is saved to: another selection drops what was typed for the last one. */
  readonly targetsKey: string;
  readonly texts: Partial<
    Record<
      Key,
      { readonly text: string; /** The value it replaces. */ readonly over: string | null }
    >
  >;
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
    const draft = drafts?.targetsKey === targetsKey ? drafts.texts[key] : undefined;
    // Someone else saved another value meanwhile, and the field now shows that one. A save that
    // reached only some targets leaves them mixed, and keeps the text to save again.
    const replaced = saved[key] !== null && saved[key] !== draft?.over;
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
  draft: { readonly text: string; readonly over: string | null },
): SettingsTextDrafts<Key> {
  const texts = drafts?.targetsKey === targetsKey ? drafts.texts : {};
  return { targetsKey, texts: { ...texts, [key]: draft } };
}
