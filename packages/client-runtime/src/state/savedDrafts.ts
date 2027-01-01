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
  const read = (key: string, draft: unknown) => {
    const decoded = decode(draft);
    if (Option.isSome(decoded)) drafts.push([key, decoded.value]);
    else unreadableDrafts.push({ key, draft });
  };
  for (const key of Object.keys(saved.drafts)) read(key, saved.drafts[key]);
  for (const { key, draft } of saved.unreadableDrafts ?? []) read(key, draft);
  return { drafts, unreadableDrafts };
}

/** Reports the outcome of each draft save. Warns on the first of a run of failures, not on each. */
export function createDraftSaveReporter(warn: () => void): (saved: boolean) => void {
  let failing = false;
  return (saved) => {
    if (!saved && !failing) warn();
    failing = !saved;
  };
}

/** Keeps the current draft's attachments first and adds the ones only the saved draft has. */
export function mergeSavedDraftAttachments<Attachment extends { readonly id: string }>(
  current: ReadonlyArray<Attachment>,
  saved: ReadonlyArray<Attachment>,
): ReadonlyArray<Attachment> {
  const ids = new Set(current.map((attachment) => attachment.id));
  return [...current, ...saved.filter((attachment) => !ids.has(attachment.id))];
}

/** Merges an attachment-bearing draft section, keeping current values ahead of saved ones. */
export function mergeSavedDraftAttachmentGroup<
  Group extends { readonly attachments: ReadonlyArray<{ readonly id: string }> },
>(current: Group | undefined, saved: Group | undefined): Group | undefined {
  if (!current || !saved) return current ?? saved;
  return {
    ...saved,
    ...current,
    attachments: mergeSavedDraftAttachments(current.attachments, saved.attachments),
  };
}

/**
 * How a field edited before async draft hydration reconciles with the persisted value:
 * - `"replace"`: the live value wins (deleting the field when `undefined`), never resurrecting saved data.
 * - `"merge"`: combines `saved` and `current` using the caller's field merger.
 */
export type DraftFieldEditMode = "merge" | "replace";

export type DraftHydrationFieldChange<Field extends string> =
  | Field
  | readonly [field: Field, mode: DraftFieldEditMode];

export interface DraftHydrationEdits<Field extends string = string> {
  readonly cleared: boolean;
  readonly fields: ReadonlyMap<Field, DraftFieldEditMode>;
}

export interface DraftHydrationTracker<Field extends string> {
  record(key: string, changes: ReadonlyArray<DraftHydrationFieldChange<Field>>): void;
  /** Takes back edits that left nothing behind, so the fields' saved values stay. */
  forget(key: string, fields: ReadonlyArray<Field>): void;
  clearDraft(key: string): void;
  snapshot(): ReadonlyMap<string, DraftHydrationEdits<Field>>;
  reset(): void;
}

/**
 * Tracks per-key draft edits made before async hydration completes. `"replace"` dominates
 * `"merge"` until `forget`, and `clearDraft` dominates all field edits until hydration commits or
 * resets.
 */
export function createDraftHydrationTracker<Field extends string>(): DraftHydrationTracker<Field> {
  const entries = new Map<string, { cleared: boolean; fields: Map<Field, DraftFieldEditMode> }>();
  return {
    record(key, changes) {
      if (changes.length === 0) return;
      let entry = entries.get(key);
      if (entry?.cleared) return;
      if (entry === undefined) {
        entry = { cleared: false, fields: new Map() };
        entries.set(key, entry);
      }
      for (const change of changes) {
        const [field, mode] = typeof change === "string" ? [change, "replace" as const] : change;
        if (entry.fields.get(field) !== "replace") {
          entry.fields.set(field, mode);
        }
      }
    },
    forget(key, fields) {
      for (const field of fields) entries.get(key)?.fields.delete(field);
    },
    clearDraft(key) {
      entries.set(key, { cleared: true, fields: new Map() });
    },
    snapshot() {
      return new Map(
        Array.from(entries, ([key, entry]) => [
          key,
          { cleared: entry.cleared, fields: new Map(entry.fields) },
        ]),
      );
    },
    reset() {
      entries.clear();
    },
  };
}

export type DraftFieldMerge<Draft extends object> = {
  readonly [Field in keyof Draft]?: (
    saved: Draft[Field],
    current: Draft[Field],
    drafts: { readonly saved: Draft; readonly current: Draft },
  ) => Draft[Field];
};

/** Reconciles one persisted draft with edits made before async hydration completed. */
function reconcileHydratedDraft<Draft extends object>(
  saved: Draft,
  current: Draft,
  edits: DraftHydrationEdits<Extract<keyof Draft, string>> | undefined,
  mergeFields?: DraftFieldMerge<Draft>,
): Draft {
  if (edits === undefined) return { ...saved, ...current };
  const merged: Record<string, unknown> = { ...(saved as Record<string, unknown>) };
  const currentRecord = current as Record<string, unknown>;
  for (const [field, mode] of edits.fields) {
    const merge = mode === "merge" ? mergeFields?.[field] : undefined;
    const nextValue = merge
      ? merge(saved[field], current[field], { saved, current })
      : currentRecord[field];
    if (nextValue === undefined) {
      delete merged[field];
    } else {
      merged[field] = nextValue;
    }
  }
  return merged as Draft;
}

/** Reconciles a persisted draft map with live pre-load edits, additions, and clears. */
export function reconcileHydratedDrafts<Draft extends object>(input: {
  readonly saved: Readonly<Record<string, Draft>>;
  readonly current: Readonly<Record<string, Draft>>;
  readonly edits: ReadonlyMap<string, DraftHydrationEdits<Extract<keyof Draft, string>>>;
  readonly emptyDraft: Draft;
  readonly mergeFields?: DraftFieldMerge<Draft>;
  readonly finalize?: (
    merged: Draft,
    context: {
      readonly saved: Draft;
      readonly current: Draft | undefined;
      readonly edits: DraftHydrationEdits<Extract<keyof Draft, string>> | undefined;
    },
  ) => Draft | undefined;
}): Record<string, Draft> {
  const result: Record<string, Draft> = { ...input.saved };
  const keys = new Set([...Object.keys(input.current), ...input.edits.keys()]);
  for (const key of keys) {
    const savedDraft = Object.hasOwn(input.saved, key) ? input.saved[key] : undefined;
    const currentDraft = Object.hasOwn(input.current, key) ? input.current[key] : undefined;
    if (savedDraft === undefined) {
      if (currentDraft !== undefined) result[key] = currentDraft;
      continue;
    }
    const edits = input.edits.get(key);
    if (edits?.cleared) {
      if (currentDraft !== undefined) result[key] = currentDraft;
      else delete result[key];
      continue;
    }
    const reconciled = reconcileHydratedDraft(
      savedDraft,
      currentDraft ?? input.emptyDraft,
      edits,
      input.mergeFields,
    );
    const finalDraft = input.finalize
      ? input.finalize(reconciled, { saved: savedDraft, current: currentDraft, edits })
      : reconciled;
    if (finalDraft === undefined) delete result[key];
    else result[key] = finalDraft;
  }
  return result;
}
