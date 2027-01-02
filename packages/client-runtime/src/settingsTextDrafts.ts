interface SettingsTextDraft {
  readonly text: string;
  /** Every value the field showed since the first edit, such as saves that may still fail. */
  readonly over: readonly (string | null)[];
  /** Saved, and kept only until the server reports it back. */
  readonly landed?: boolean;
}

type Texts<Key extends string> = Readonly<Partial<Record<Key, SettingsTextDraft>>>;

/** Text typed into the fields of a settings page and not saved yet. */
export interface SettingsTextDrafts<Key extends string> {
  /** The shown targets, joined with commas: what `texts` is saved to. */
  readonly targetsKey: string;
  readonly texts: Texts<Key>;
  /** What other selections still hold, such as a failed save. Apart, so typing never walks it. */
  readonly parked?: Readonly<Record<string, Texts<Key>>>;
}

/** Each field's text, null where nothing is typed, and the patch that saves what changed. */
export function readSettingsTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  /** Null where the targets differ. */
  saved: Readonly<Record<Key, string | null>>,
) {
  const patch: Partial<Record<Key, string>> = {};
  const typed = (key: Key): string | null => {
    const draft = drafts.texts[key];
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

/** Returns the same texts when `drop` picks nothing. */
function withoutTexts<Key extends string>(
  texts: Texts<Key>,
  drop: (key: Key, draft: SettingsTextDraft) => boolean,
): Texts<Key> {
  const dropped = (Object.keys(texts) as Key[]).filter((key) => drop(key, texts[key]!));
  if (dropped.length === 0) return texts;
  const kept: Partial<Record<Key, SettingsTextDraft>> = { ...texts };
  for (const key of dropped) delete kept[key];
  return kept;
}

/**
 * Brings up the texts of the shown selection, and drops saved ones the server reports back. Until
 * then the field keeps its text, so it never flashes the old value; a selection that is left has
 * no need to wait.
 */
export function showSettingsTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  saved: Readonly<Record<Key, string | null>>,
): SettingsTextDrafts<Key> {
  const left = drafts.targetsKey !== targetsKey;
  const texts = withoutTexts(
    drafts.texts,
    (key, draft) => draft.landed === true && (left || saved[key] === draft.text.trim()),
  );
  if (!left) return texts === drafts.texts ? drafts : { ...drafts, texts };
  const parked: Record<string, Texts<Key>> = { ...drafts.parked };
  const shown = parked[targetsKey] ?? ({} as Texts<Key>);
  delete parked[targetsKey];
  if (Object.keys(texts).length > 0) parked[drafts.targetsKey] = texts;
  return { targetsKey, texts: shown, parked };
}

/** Drops what other selections hold for these targets, all of it or one field. */
function withoutOverlap<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  field?: Key,
): SettingsTextDrafts<Key> {
  if (drafts.parked === undefined) return drafts;
  const targets = new Set(drafts.targetsKey.split(","));
  const parked = Object.fromEntries(
    Object.entries(drafts.parked).map(([targetsKey, texts]) => [
      targetsKey,
      targetsKey.split(",").some((target) => targets.has(target))
        ? withoutTexts(texts, (key) => field === undefined || key === field)
        : texts,
    ]),
  );
  return { ...drafts, parked };
}

/** Newer text for a target replaces what another selection with that target still holds. */
export function withSettingsTextDraft<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  key: Key,
  edit: { readonly text: string; /** The value it replaces. */ readonly over: string | null },
): SettingsTextDrafts<Key> {
  const draft = drafts.texts[key];
  // Only a field's first edit can find such text: the other selection took this one's when it
  // was typed there.
  const kept = draft === undefined ? withoutOverlap(drafts, key) : drafts;
  const over = new Set(draft?.over).add(edit.over);
  return { ...kept, texts: { ...kept.texts, [key]: { text: edit.text, over: [...over] } } };
}

/**
 * Notes the texts of a save, so a server that reports one back late does not count as someone
 * else's change over what was typed since.
 */
export function withSentTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  patch: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> {
  const texts: Partial<Record<Key, SettingsTextDraft>> = { ...drafts.texts };
  for (const key of Object.keys(patch) as Key[]) {
    const draft = texts[key];
    const sent = patch[key];
    if (draft !== undefined && sent !== undefined) {
      texts[key] = { ...draft, over: [...new Set(draft.over).add(sent)] };
    }
  }
  return { ...drafts, texts };
}

/** Settles the texts of `sent` once `patch` is saved, but not one typed while the save ran. */
export function withLandedTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  sent: SettingsTextDrafts<Key>,
  patch: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> {
  const isSent = (key: Key, draft: SettingsTextDraft | undefined) =>
    draft !== undefined && key in patch && draft === sent.texts[key];
  if (drafts.targetsKey !== sent.targetsKey) {
    const left = drafts.parked?.[sent.targetsKey];
    if (left === undefined) return drafts;
    const parked = { ...drafts.parked, [sent.targetsKey]: withoutTexts(left, isSent) };
    return { ...drafts, parked };
  }
  const texts: Partial<Record<Key, SettingsTextDraft>> = { ...drafts.texts };
  for (const key of Object.keys(patch) as Key[]) {
    const draft = texts[key];
    if (draft !== undefined && isSent(key, draft)) texts[key] = { ...draft, landed: true };
  }
  return { ...drafts, texts };
}

/** For a reset: drops every text that would be saved to one of the shown targets. */
export function discardTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
): SettingsTextDrafts<Key> {
  return { ...withoutOverlap(drafts), texts: {} as Texts<Key> };
}
