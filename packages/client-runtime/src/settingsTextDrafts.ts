/** Text typed into the fields of a settings page and not saved yet. */
export interface SettingsTextDrafts<Key extends string> {
  /** What the text is saved to. The page saves it before another selection replaces it. */
  readonly targetsKey: string;
  readonly texts: Partial<
    Record<
      Key,
      {
        readonly text: string;
        /** Every value the field showed since the first edit, such as saves that may still fail. */
        readonly over: readonly (string | null)[];
      }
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
  const texts: SettingsTextDrafts<Key>["texts"] =
    drafts?.targetsKey === targetsKey ? drafts.texts : {};
  const over = new Set(texts[key]?.over).add(edit.over);
  return { targetsKey, texts: { ...texts, [key]: { text: edit.text, over: [...over] } } };
}

/**
 * Notes the texts of a save, so a server that reports one back late does not count as someone
 * else's change over what was typed since.
 */
export function withSentTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  patch: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> {
  const texts = { ...drafts.texts };
  for (const key of Object.keys(patch) as Key[]) {
    const draft = texts[key];
    const sent = patch[key];
    if (draft !== undefined && sent !== undefined) {
      texts[key] = { ...draft, over: [...new Set(draft.over).add(sent)] };
    }
  }
  return { ...drafts, texts };
}

/** Drops the texts of `sent` once `patch` is saved, but not one typed while the save ran. */
export function forgetSavedTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key> | null,
  sent: SettingsTextDrafts<Key> | null,
  patch: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> | null {
  if (drafts === null) return null;
  const texts = { ...drafts.texts };
  for (const key of Object.keys(patch) as Key[]) {
    if (texts[key] === sent?.texts[key]) delete texts[key];
  }
  return { ...drafts, texts };
}

/** The texts being typed, and the unsaved texts of selections left before them. */
export interface SettingsTextDraftsBySelection<Key extends string> {
  readonly current: SettingsTextDrafts<Key> | null;
  /** By `targetsKey`. Only texts no save is known to have stored, so it is empty as a rule. */
  readonly left: Readonly<Record<string, SettingsTextDrafts<Key>>>;
}

const hasTexts = (drafts: SettingsTextDrafts<string>) => Object.keys(drafts.texts).length > 0;

export function settingsTextDraftsFor<Key extends string>(
  all: SettingsTextDraftsBySelection<Key>,
  targetsKey: string,
): SettingsTextDrafts<Key> | null {
  return all.current?.targetsKey === targetsKey ? all.current : (all.left[targetsKey] ?? null);
}

/**
 * The first edit of another selection sets the texts before it aside rather than dropping them:
 * their save may still be running, and it may fail.
 */
export function typeSettingsText<Key extends string>(
  all: SettingsTextDraftsBySelection<Key>,
  targetsKey: string,
  key: Key,
  edit: Parameters<typeof withSettingsTextDraft>[3],
): SettingsTextDraftsBySelection<Key> {
  const { current, left } = all;
  if (current === null || current.targetsKey === targetsKey) {
    return { current: withSettingsTextDraft(current, targetsKey, key, edit), left };
  }
  const returning = left[targetsKey];
  const next = withSettingsTextDraft(returning ?? null, targetsKey, key, edit);
  if (returning === undefined && !hasTexts(current)) return { current: next, left };
  const others = { ...left };
  delete others[targetsKey];
  if (hasTexts(current)) others[current.targetsKey] = current;
  return { current: next, left: others };
}

/** Replaces the texts of one selection, wherever they are kept. Without texts they are dropped. */
export function putSettingsTextDrafts<Key extends string>(
  all: SettingsTextDraftsBySelection<Key>,
  drafts: SettingsTextDrafts<Key>,
): SettingsTextDraftsBySelection<Key> {
  if (all.current?.targetsKey === drafts.targetsKey) return { ...all, current: drafts };
  if (all.left[drafts.targetsKey] === undefined && !hasTexts(drafts)) return all;
  const left = { ...all.left };
  if (hasTexts(drafts)) left[drafts.targetsKey] = drafts;
  else delete left[drafts.targetsKey];
  return { ...all, left };
}

/** `forgetSavedTextDrafts` for the selection `sent` was saved to, which may have been left since. */
export function forgetSavedSelectionTexts<Key extends string>(
  all: SettingsTextDraftsBySelection<Key>,
  sent: SettingsTextDrafts<Key>,
  patch: Partial<Record<Key, string>>,
): SettingsTextDraftsBySelection<Key> {
  const rest = forgetSavedTextDrafts(settingsTextDraftsFor(all, sent.targetsKey), sent, patch);
  return rest === null ? all : putSettingsTextDrafts(all, rest);
}
