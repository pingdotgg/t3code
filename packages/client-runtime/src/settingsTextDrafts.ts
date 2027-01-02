/** Text typed into the fields of a settings page and not saved yet. */
export interface SettingsTextDrafts<Key extends string> {
  /** What the text is saved to, as its targets joined by commas. */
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
 * else's change over what was typed since. The texts it does not send are dropped: they are what
 * is saved, and kept they would be sent over a newer value once the targets differ.
 */
export function withSentTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  patch: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> {
  const texts: SettingsTextDrafts<Key>["texts"] = {};
  for (const key of Object.keys(patch) as Key[]) {
    const draft = drafts.texts[key];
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

/** The texts being typed, and the ones typed for the selection before, whose save may yet fail. */
export interface SettingsTextDraftsBySelection<Key extends string> {
  readonly current: SettingsTextDrafts<Key> | null;
  /** One selection only, so typing never walks or copies a list of them. */
  readonly left: SettingsTextDrafts<Key> | null;
}

const hasTexts = (drafts: SettingsTextDrafts<string> | null) =>
  drafts !== null && Object.keys(drafts.texts).length > 0;

export function settingsTextDraftsFor<Key extends string>(
  all: SettingsTextDraftsBySelection<Key>,
  targetsKey: string,
): SettingsTextDrafts<Key> | null {
  if (all.current?.targetsKey === targetsKey) return all.current;
  return all.left?.targetsKey === targetsKey ? all.left : null;
}

/** The first edit of another selection sets the texts before it aside rather than dropping them. */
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
  const returning = left?.targetsKey === targetsKey ? left : null;
  return {
    current: withSettingsTextDraft(returning, targetsKey, key, edit),
    left: hasTexts(current) ? current : returning === null ? left : null,
  };
}

/** Replaces the texts of one selection, wherever they are kept. */
export function putSettingsTextDrafts<Key extends string>(
  all: SettingsTextDraftsBySelection<Key>,
  drafts: SettingsTextDrafts<Key>,
): SettingsTextDraftsBySelection<Key> {
  if (all.current?.targetsKey === drafts.targetsKey) {
    return hasTexts(all.current) || hasTexts(drafts) ? { ...all, current: drafts } : all;
  }
  if (all.left?.targetsKey !== drafts.targetsKey) return all;
  return { ...all, left: hasTexts(drafts) ? drafts : null };
}

/**
 * `sent` replaces the texts it was made from. Another selection's text for a target `sent` saves a
 * different text to is dropped: its targets now differ, which would make it look unsaved and send
 * it over the newer one.
 */
export function putSentSettingsTexts<Key extends string>(
  all: SettingsTextDraftsBySelection<Key>,
  sent: SettingsTextDrafts<Key>,
  patch: Partial<Record<Key, string>>,
): SettingsTextDraftsBySelection<Key> {
  const older = (drafts: SettingsTextDrafts<Key> | null) => {
    if (drafts === null || drafts.targetsKey === sent.targetsKey) return drafts;
    const replaced = (Object.keys(patch) as Key[]).filter((key) => {
      const text = drafts.texts[key]?.text.trim();
      return text !== undefined && text !== patch[key];
    });
    const targets = sent.targetsKey.split(",");
    if (
      replaced.length === 0 ||
      !drafts.targetsKey.split(",").some((target) => targets.includes(target))
    ) {
      return drafts;
    }
    const texts = { ...drafts.texts };
    for (const key of replaced) delete texts[key];
    return { ...drafts, texts };
  };
  const placed = putSettingsTextDrafts(all, sent);
  const current = older(placed.current);
  const left = older(placed.left);
  if (current === placed.current && left === placed.left) return placed;
  return { current, left: hasTexts(left) ? left : null };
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
