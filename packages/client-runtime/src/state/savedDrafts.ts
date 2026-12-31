import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import { parseSideChatCommand } from "@t3tools/shared/composerTrigger";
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

interface DraftMessage<Attachment> {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
  readonly files?: {
    readonly environmentId: EnvironmentId;
    readonly attachments: ReadonlyArray<Attachment>;
  };
}

interface RecoverableDraft<Attachment> extends DraftMessage<Attachment> {
  readonly remaining?: ReadonlyArray<DraftMessage<Attachment>>;
}

/** A side command must not absorb another prompt. In a new chat it is ordinary text. */
export function mergeSavedDraftMessage<Attachment extends { readonly id: string }>(
  draft: RecoverableDraft<Attachment>,
  incoming: DraftMessage<Attachment>,
  mode: "new-chat" | "thread" | "pending-send" | "failed-send",
): RecoverableDraft<Attachment> {
  const { text, records, files } = incoming;
  // Either order can occur when a thread reopens during dispatch. Keep the
  // newer text in the editor and the other message with its own mention records.
  if (
    draft.text !== text &&
    mode !== "new-chat" &&
    (draft.text.trim() || draft.files?.attachments.length) &&
    (text.trim() || files?.attachments.length) &&
    (parseSideChatCommand(draft.text) || parseSideChatCommand(text))
  ) {
    // A failed send gets its attachments back in the live composer.
    const restoring = mode === "failed-send";
    const other = restoring ? draft : incoming;
    const { files: _files, ...current } = draft;
    return {
      ...(restoring ? { ...current, ...incoming } : draft),
      remaining: [
        {
          text: other.text,
          records: other.records.slice(0, COMPOSER_CONTEXT_MAX_RECORDS),
          ...(other.files ? { files: other.files } : {}),
        },
        ...(draft.remaining ?? []),
      ],
    };
  }
  // A send's files precede later picks. Reloading keeps the current draft's files first.
  const [first, second] =
    mode === "pending-send" || mode === "failed-send" ? [files, draft.files] : [draft.files, files];
  const combined =
    first && second
      ? {
          ...first,
          attachments: mergeSavedDraftAttachments(first.attachments, second.attachments),
        }
      : (draft.files ?? files);
  return {
    ...draft,
    ...(combined ? { files: combined } : {}),
    text:
      text === "" || draft.text === text
        ? draft.text
        : draft.text === ""
          ? text
          : `${text}\n\n${draft.text}`,
    records: [
      ...records,
      ...draft.records.filter(
        (record) => !records.some((restored) => restored.contextId === record.contextId),
      ),
    ],
  };
}
