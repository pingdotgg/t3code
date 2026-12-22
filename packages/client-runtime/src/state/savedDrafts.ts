import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A draft this build cannot decode, kept as it was saved. A list, because keys can repeat. */
export const UnreadableSavedDraft = Schema.Struct({
  key: Schema.String,
  draft: Schema.Unknown,
});
export type UnreadableSavedDraft = typeof UnreadableSavedDraft.Type;

/**
 * Decodes saved drafts one by one, so one unreadable draft cannot hide the rest. Unreadable ones
 * are saved apart from `drafts`: their composer looks empty, and its next draft would replace them.
 * Once readable, they come after the draft that took their key, for the caller to merge.
 */
export function readSavedDrafts<Draft>(
  saved: {
    readonly drafts: Readonly<Record<string, unknown>>;
    readonly unreadableDrafts?: ReadonlyArray<UnreadableSavedDraft> | undefined;
  },
  decode: (draft: unknown) => Option.Option<Draft>,
): {
  readonly drafts: ReadonlyArray<readonly [key: string, draft: Draft]>;
  readonly unreadableDrafts: ReadonlyArray<UnreadableSavedDraft>;
} {
  const drafts: Array<readonly [string, Draft]> = [];
  const unreadableDrafts: Array<UnreadableSavedDraft> = [];
  const entries = [
    ...Object.entries(saved.drafts).map(([key, draft]) => ({ key, draft })),
    ...(saved.unreadableDrafts ?? []),
  ];
  for (const entry of entries) {
    const decoded = decode(entry.draft);
    if (Option.isSome(decoded)) drafts.push([entry.key, decoded.value]);
    else unreadableDrafts.push(entry);
  }
  return { drafts, unreadableDrafts };
}
