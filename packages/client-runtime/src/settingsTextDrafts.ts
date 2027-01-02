interface SettingsTextDraft {
  readonly text: string;
  /** Every value the field showed since the first edit, such as saves that may still fail. */
  readonly over: readonly (string | null)[];
  /** The patch of the latest save of this field, while it runs. */
  readonly saving?: object | undefined;
  /** How the save of this text went. A saved one stays only until the server reports it back. */
  readonly result?: "saved" | "failed" | undefined;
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
 * then the field keeps its text, so it never flashes the old value. A selection that is left keeps
 * only what is being saved or failed to: the page sends every other edit on leaving, and one typed
 * back to the saved value must not look like an edit once the targets differ.
 */
export function showSettingsTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  saved: Readonly<Record<Key, string | null>>,
): SettingsTextDrafts<Key> {
  const left = drafts.targetsKey !== targetsKey;
  const texts = withoutTexts(drafts.texts, (key, { text, saving, result }) =>
    result === "saved"
      ? left || saved[key] === text.trim()
      : left && saving === undefined && result !== "failed",
  );
  if (!left) return texts === drafts.texts ? drafts : { ...drafts, texts };
  const parked: Record<string, Texts<Key>> = { ...drafts.parked };
  const shown = parked[targetsKey] ?? ({} as Texts<Key>);
  delete parked[targetsKey];
  if (Object.keys(texts).length > 0) parked[drafts.targetsKey] = texts;
  return { targetsKey, texts: shown, parked };
}

/** Drops what other selections hold for these targets, all of it or the fields of `patch`. */
function withoutOverlap<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  patch?: Partial<Record<Key, string>>,
): SettingsTextDrafts<Key> {
  if (drafts.parked === undefined) return drafts;
  const targets = new Set(drafts.targetsKey.split(","));
  const parked = Object.fromEntries(
    Object.entries(drafts.parked).map(([targetsKey, texts]) => [
      targetsKey,
      targetsKey.split(",").some((target) => targets.has(target))
        ? withoutTexts(texts, (key) => patch === undefined || key in patch)
        : texts,
    ]),
  );
  return { ...drafts, parked };
}

export function withSettingsTextDraft<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  key: Key,
  edit: { readonly text: string; /** The value it replaces. */ readonly over: string | null },
): SettingsTextDrafts<Key> {
  const draft = drafts.texts[key];
  const over = [...new Set(draft?.over).add(edit.over)];
  const next = { text: edit.text, over, saving: draft?.saving };
  return { ...drafts, texts: { ...drafts.texts, [key]: next } };
}

/**
 * Notes the texts of a save, so a server that reports one back late does not count as someone
 * else's change over what was typed since. They replace what other selections still hold for the
 * same targets, which must not be saved over them later.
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
      texts[key] = { ...draft, over: [...new Set(draft.over).add(sent)], saving: patch };
    }
  }
  return { ...withoutOverlap(drafts, patch), texts };
}

/** Notes how the save of `patch` went, unless a newer save of the same field runs. */
export function withSettledTexts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
  targetsKey: string,
  patch: Partial<Record<Key, string>>,
  saved: boolean,
): SettingsTextDrafts<Key> {
  const shown = drafts.targetsKey === targetsKey;
  const held = shown ? drafts.texts : drafts.parked?.[targetsKey];
  if (held === undefined) return drafts;
  const texts: Partial<Record<Key, SettingsTextDraft>> = { ...held };
  for (const key of Object.keys(patch) as Key[]) {
    const draft = texts[key];
    if (draft === undefined || draft.saving !== patch) continue;
    const sent = draft.text.trim() === patch[key];
    // A left text is done with once saved, or once its save fails after it was typed back.
    if (!shown && sent === saved) delete texts[key];
    else {
      const result = !sent ? undefined : saved ? "saved" : (draft.result ?? "failed");
      texts[key] = { ...draft, saving: undefined, result };
    }
  }
  if (shown) return { ...drafts, texts };
  const { [targetsKey]: _, ...parked } = drafts.parked ?? {};
  return {
    ...drafts,
    parked: Object.keys(texts).length > 0 ? { ...parked, [targetsKey]: texts } : parked,
  };
}

/** For a reset: drops every text that would be saved to one of the shown targets. */
export function discardTextDrafts<Key extends string>(
  drafts: SettingsTextDrafts<Key>,
): SettingsTextDrafts<Key> {
  return { ...withoutOverlap(drafts), texts: {} as Texts<Key> };
}
