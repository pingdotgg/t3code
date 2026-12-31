import { useAtomValue } from "@effect/atom-react";
import {
  ForwardCompatibleArray,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  OrchestrationMessageContext,
  type ComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  createDraftSaveReporter,
  mergeSavedDraftAttachments,
  readSavedDrafts,
  UnreadableSavedDraft,
} from "@t3tools/client-runtime/state/saved-drafts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-i18n";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";

import { m } from "../i18n/messages.ts";
import { readDocumentFileMovedFromCache } from "../platform/documentFile.ts";
import { t3Platform } from "../platform/native.ts";
import {
  discardAttachmentFiles,
  keepAttachmentFiles,
  SavedDraftAttachment,
} from "./attachmentCache.ts";
import { appAtomRegistry } from "./registry.ts";
import { clearWhenEnvironmentRemoved } from "../connection/environmentOwnedData.ts";

/**
 * apps/mobile's composer drafts: each composer's unsent text and the context records its mention
 * chips name, kept as a documents file so a draft survives leaving the thread, relaunching and the
 * OS purging the cache. Attachments stay in `composerAttachments.ts`, except a new chat's, which are
 * saved with its picks so the unsent thread reopens whole after a relaunch.
 */
const DRAFTS_FILE = "composer-drafts.json";
const SAVE_DELAY_MS = 300;

const NewChat = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  workspaceMode: Schema.NullOr(Schema.Literals(["local", "worktree"])),
  baseBranch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.NullOr(Schema.Boolean),
  repositories: Schema.NullOr(Schema.Array(Schema.String)),
  pullRequestReference: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(ThreadGroup),
});

// What a new chat's composer holds only in memory: its model and permission picks and its files,
// whose copies leave the cache directory once the draft is saved.
const NewChatPicks = Schema.Struct({
  modelSelection: Schema.optionalKey(ModelSelection),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  attachments: Schema.Array(SavedDraftAttachment),
});

// An existing thread's unsent files. A new chat's are saved with its picks.
const DraftFiles = Schema.Struct({
  environmentId: EnvironmentId,
  attachments: Schema.Array(SavedDraftAttachment),
});

export interface ComposerDraft {
  readonly files?: typeof DraftFiles.Type;
  readonly newChat?: typeof NewChat.Type;
  readonly newChatFromCache?: true;
  readonly newChatPicks?: typeof NewChatPicks.Type;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", records: [] };

const QUEUED_EDIT_MARKER = "~queued-edit~";

/** A queued message is edited in a draft of its own, so the thread's unsent draft survives it. */
export function queuedEditDraftKey(threadKey: string, runId: string): string {
  return `${threadKey}${QUEUED_EDIT_MARKER}${runId}`;
}

const draftFiles = (draft: Pick<ComposerDraft, "files" | "newChatPicks">) => [
  ...(draft.files?.attachments ?? []),
  ...(draft.newChatPicks?.attachments ?? []),
];

/** Records only back mention chips inside `text`, so whitespace-only text has no live draft. */
export function isEmptyComposerDraft(draft: ComposerDraft | undefined): boolean {
  return draft === undefined || draft.text.trim() === "";
}

const SavedDraft = Schema.Struct({
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  files: Schema.optionalKey(DraftFiles),
  newChat: Schema.optionalKey(NewChat),
  newChatPicks: Schema.optionalKey(NewChatPicks),
});
const draftsDocument = <Draft extends Schema.Top>(draft: Draft) =>
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      drafts: Schema.Record(Schema.String, draft),
      unreadableDrafts: Schema.optionalKey(Schema.Array(UnreadableSavedDraft)),
    }),
  );
const decodeDocument = Schema.decodeUnknownOption(draftsDocument(Schema.Unknown));
const decodeDraft = Schema.decodeUnknownOption(SavedDraft);
const encodeDocument = Schema.encodeUnknownSync(draftsDocument(SavedDraft));
const decodeUnreadableFiles = Schema.decodeUnknownOption(
  Schema.Struct({
    files: Schema.optionalKey(
      Schema.Struct({ attachments: ForwardCompatibleArray(SavedDraftAttachment) }),
    ),
    newChatPicks: Schema.optionalKey(
      Schema.Struct({ attachments: ForwardCompatibleArray(SavedDraftAttachment) }),
    ),
  }),
);

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly ready: boolean;
}>({ drafts: {}, ready: false }).pipe(Atom.keepAlive, Atom.withLabel("nitro:composer-drafts"));

export const composerDraftsAtom = Atom.map(state, (value) => value.drafts);
export const composerDraftsReadyAtom = Atom.map(state, (value) => value.ready);

/** Messages that have not left yet. The file keeps them ahead of what was typed since. */
const unsentMessages = new Set<{
  readonly key: string;
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}>();

// Drafts no composer can show. They are written back as they were read.
let unreadableDrafts: ReadonlyArray<UnreadableSavedDraft> = [];
let loading: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let retryNeeded = false;
type DraftField = "text" | "records" | "files" | "newChat" | "newChatPicks";
const editedBeforeLoad = new Map<string, Set<DraftField>>();
const clearedBeforeLoad = new Set<string>();
const reportDraftSave = createDraftSaveReporter(() => {
  void import("../ui/uikit.ts").then(({ showAlert }) =>
    showAlert(
      m(msg("Draft not saved")),
      m(msg("Storage may be full. Copy your text before you close T3 Code.")),
    ),
  );
});

function mergeNewChatPicks(
  existing: ComposerDraft["newChatPicks"],
  recovered: ComposerDraft["newChatPicks"],
): ComposerDraft["newChatPicks"] {
  if (!existing || !recovered) return existing ?? recovered;
  return {
    ...recovered,
    ...existing,
    attachments: mergeSavedDraftAttachments(existing.attachments, recovered.attachments),
  };
}

function keepDraftFiles(drafts: ReadonlyArray<Pick<ComposerDraft, "files" | "newChatPicks">>) {
  void keepAttachmentFiles(drafts.flatMap(draftFiles));
}

function unreadableFiles(draft: UnreadableSavedDraft["draft"]) {
  const files = decodeUnreadableFiles(draft);
  return Option.isSome(files)
    ? [...(files.value.files?.attachments ?? []), ...(files.value.newChatPicks?.attachments ?? [])]
    : [];
}

function mergeDraft(
  saved: ComposerDraft,
  current: ComposerDraft,
  changed: ReadonlySet<DraftField> | undefined,
): ComposerDraft {
  if (changed === undefined) return { ...saved, ...current };
  let merged: ComposerDraft = { ...saved };
  for (const field of changed) {
    if (field === "files") {
      if (current.files === undefined) {
        const { files: _files, ...withoutFiles } = merged;
        merged = withoutFiles;
      } else {
        merged = {
          ...merged,
          files: saved.files
            ? {
                ...current.files,
                attachments: mergeSavedDraftAttachments(
                  current.files.attachments,
                  saved.files.attachments,
                ),
              }
            : current.files,
        };
      }
    } else if (field === "newChatPicks") {
      if (current.newChatPicks === undefined) {
        const { newChatPicks: _newChatPicks, ...withoutNewChatPicks } = merged;
        merged = withoutNewChatPicks;
      } else {
        merged = {
          ...merged,
          newChatPicks: mergeNewChatPicks(current.newChatPicks, saved.newChatPicks),
        };
      }
    } else if (field === "newChat") {
      if (current.newChat === undefined) {
        const { newChat: _newChat, ...withoutNewChat } = merged;
        merged = withoutNewChat;
      } else merged = { ...merged, newChat: current.newChat };
    } else if (field === "text") {
      merged = { ...merged, text: current.text };
    } else {
      merged = { ...merged, records: current.records };
    }
  }
  return merged;
}

function load() {
  loading ??= readDocumentFileMovedFromCache(t3Platform(), DRAFTS_FILE)
    .catch(() => undefined)
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeDocument(raw);
      const saved: Record<string, ComposerDraft> = {};
      if (document?._tag === "Some") {
        const read = readSavedDrafts(document.value, decodeDraft);
        unreadableDrafts = read.unreadableDrafts.filter(({ key, draft }) => {
          if (!clearedBeforeLoad.has(key)) return true;
          discardAttachmentFiles(unreadableFiles(draft));
          return false;
        });
        for (const [key, draft] of read.drafts) {
          if (clearedBeforeLoad.has(key)) continue;
          const records = draft.context?.records ?? [];
          const existing = saved[key];
          const newChat = existing?.newChat ?? draft.newChat;
          const files =
            existing?.files && draft.files
              ? {
                  ...existing.files,
                  attachments: mergeSavedDraftAttachments(
                    existing.files.attachments,
                    draft.files.attachments,
                  ),
                }
              : (existing?.files ?? draft.files);
          const newChatPicks = mergeNewChatPicks(existing?.newChatPicks, draft.newChatPicks);
          saved[key] = {
            ...(existing ? putAhead(existing, draft.text, records) : { text: draft.text, records }),
            ...(files ? { files } : {}),
            ...(newChat ? { newChat, newChatFromCache: true } : {}),
            ...(newChatPicks ? { newChatPicks } : {}),
          };
        }
      }
      // Edits made before the file was read win over what it holds.
      const current = appAtomRegistry.get(state).drafts;
      const drafts: Record<string, ComposerDraft> = { ...saved };
      for (const [key, draft] of Object.entries(current)) {
        if (clearedBeforeLoad.has(key)) drafts[key] = draft;
        else {
          drafts[key] =
            key in saved ? mergeDraft(saved[key]!, draft, editedBeforeLoad.get(key)) : draft;
        }
      }
      // An edit of a queued message ends with the app, so the draft it left goes back to its
      // thread's composer when that is empty and is dropped otherwise.
      for (const [key, draft] of Object.entries(saved)) {
        const marker = key.indexOf(QUEUED_EDIT_MARKER);
        if (marker === -1 || key in current || clearedBeforeLoad.has(key)) continue;
        delete drafts[key];
        const threadKey = key.slice(0, marker);
        // Attachment chips with no record are the queued message's own, which stay with it.
        const recordIds = new Set(draft.records.map((record) => record.contextId));
        const text = replaceComposerContextReferences(draft.text, (reference) =>
          (reference.kind === "file" || reference.kind === "image") &&
          !recordIds.has(reference.contextId)
            ? ""
            : reference.source,
        );
        // The thread's own unsent files stay with it.
        if (isEmptyComposerDraft(drafts[threadKey])) {
          drafts[threadKey] = { ...drafts[threadKey], ...draft, text };
        }
      }
      appAtomRegistry.set(state, { drafts, ready: true });
      clearedBeforeLoad.clear();
      editedBeforeLoad.clear();
      // Earlier builds left these files in the cache.
      keepDraftFiles(Object.values(drafts));
      void keepAttachmentFiles(unreadableDrafts.flatMap(({ draft }) => unreadableFiles(draft)));
    });
  return loading;
}

function save() {
  // After the read, so a save never drops drafts the file holds.
  writes = writes
    .then(load)
    .then(() => {
      const current = { ...appAtomRegistry.get(state).drafts };
      // Newest first, because each goes on top of the one before.
      for (const { key, text, records } of [...unsentMessages].reverse()) {
        current[key] = putAhead(current[key] ?? EMPTY_DRAFT, text, records);
      }
      const drafts = Object.fromEntries(
        Object.entries(current).flatMap(([key, draft]) =>
          isEmptyComposerDraft(draft) && draftFiles(draft).length === 0
            ? []
            : [
                [
                  key,
                  {
                    text: draft.text,
                    ...(draft.files ? { files: draft.files } : {}),
                    ...(draft.newChat ? { newChat: draft.newChat } : {}),
                    ...(draft.newChatPicks ? { newChatPicks: draft.newChatPicks } : {}),
                    // One draft over the limit would stop the save of all of them.
                    ...(draft.records.length > 0
                      ? {
                          context: {
                            version: 1 as const,
                            records: draft.records.slice(0, COMPOSER_CONTEXT_MAX_RECORDS),
                          },
                        }
                      : {}),
                  },
                ] as const,
              ],
        ),
      );
      return t3Platform()
        .writeDocumentFile(
          DRAFTS_FILE,
          encodeDocument({
            version: 1,
            drafts,
            ...(unreadableDrafts.length > 0 ? { unreadableDrafts } : {}),
          }),
        )
        .then(() => {
          retryNeeded = false;
          reportDraftSave(true);
          keepDraftFiles(Object.values(drafts));
        });
    })
    // A failed write leaves the draft in memory; the next edit or flush writes again.
    .catch(() => {
      retryNeeded = true;
      reportDraftSave(false);
    });
}

function scheduleSave() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    timer = undefined;
    save();
  }, SAVE_DELAY_MS);
}

/** Writes a pending save now, before the OS can suspend the app ahead of its timer. */
export function flushComposerDrafts(): Promise<void> {
  if (timer !== undefined || retryNeeded) {
    clearTimeout(timer);
    timer = undefined;
    save();
  }
  return writes;
}

function update(
  key: string,
  transform: (draft: ComposerDraft) => ComposerDraft,
  changedFields: ReadonlyArray<DraftField> = [],
) {
  void load();
  const current = appAtomRegistry.get(state);
  if (!current.ready && changedFields.length > 0) {
    const changed = editedBeforeLoad.get(key) ?? new Set<DraftField>();
    for (const field of changedFields) changed.add(field);
    editedBeforeLoad.set(key, changed);
  }
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_DRAFT) },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  return appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
}

/** Resolves once the saved drafts file has been read into memory. */
export function waitForComposerDraftsLoaded(): Promise<void> {
  return load();
}

/** Whether the saved drafts have been read, so a composer that mounted earlier can take its own. */
export function useComposerDraftsReady(): boolean {
  void load();
  return useAtomValue(state, (value) => value.ready);
}

export function setNewChatTarget(
  target: typeof NewChat.Type,
  picks: typeof NewChatPicks.Type,
): void {
  const key = `${target.environmentId}:${target.threadId}`;
  update(
    key,
    ({ files: _files, ...draft }) => ({
      ...draft,
      newChat: target,
      newChatPicks: picks,
    }),
    ["files", "newChat", "newChatPicks"],
  );
}

/**
 * Saves an existing thread's unsent files with its draft, as apps/mobile does, so they are still
 * attached after a relaunch. A queued message's edit ends with the app and saves none.
 */
export function setComposerDraftFiles(
  key: string,
  environmentId: EnvironmentId,
  attachments: ReadonlyArray<typeof SavedDraftAttachment.Type>,
): void {
  if (key.includes(QUEUED_EDIT_MARKER)) return;
  if (attachments.length === 0 && readComposerDraft(key).files === undefined) return;
  update(
    key,
    ({ files: _files, ...draft }) =>
      attachments.length === 0 ? draft : { ...draft, files: { environmentId, attachments } },
    ["files"],
  );
}

export function forgetNewChatTarget(key: string): void {
  const { newChat, newChatPicks } = readComposerDraft(key);
  if (newChat === undefined && newChatPicks === undefined) return;
  update(key, ({ text, records }) => ({ text, records }), ["files", "newChat", "newChatPicks"]);
}

export function setComposerDraftText(key: string, text: string): void {
  if (readComposerDraft(key).text === text) return;
  update(key, (draft) => ({ ...draft, text }), ["text"]);
}

/**
 * Adds the record a mention chip names; false when the draft already holds as many records as a
 * message can carry. A record already attached is replaced, so a renamed thread sends its new title.
 */
export function addComposerDraftRecord(key: string, record: ComposerContextRecord): boolean {
  const { records } = readComposerDraft(key);
  const attached = records.some((existing) => existing.contextId === record.contextId);
  if (!attached && records.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  update(
    key,
    (draft) => ({
      ...draft,
      records: attached
        ? draft.records.map((existing) =>
            existing.contextId === record.contextId ? record : existing,
          )
        : [...draft.records, record],
    }),
    ["records"],
  );
  return true;
}

/** The records whose chips `text` still names, as the context its send carries. */
export function composerDraftContext(
  key: string,
  text: string,
): ReadonlyArray<ComposerContextRecord> {
  const named = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  return readComposerDraft(key).records.filter((record) => named.has(record.contextId));
}

export function clearComposerDraft(key: string): void {
  const draft = readComposerDraft(key);
  if (!appAtomRegistry.get(state).ready) clearedBeforeLoad.add(key);
  if (draft.text === "" && draft.records.length === 0) return;
  update(
    key,
    ({ text: _text, records: _records, ...newChat }) => ({ ...EMPTY_DRAFT, ...newChat }),
    ["text", "records"],
  );
}

/** Keeps a sent message in the file, though its composer is clear, until the returned call. */
export function keepUnsentMessage(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): () => void {
  const message = { key, text, records };
  unsentMessages.add(message);
  scheduleSave();
  return () => {
    if (unsentMessages.delete(message)) scheduleSave();
  };
}

/** Moves `from`'s text and records over `to`'s, e.g. an edit whose queued message started. */
export function moveComposerDraft(from: string, to: string): void {
  const draft = readComposerDraft(from);
  update(to, () => draft, ["text", "records", "files", "newChat", "newChatPicks"]);
  clearComposerDraft(from);
}

// A removed environment's drafts go with it, its threads' and their queued edits'.
clearWhenEnvironmentRemoved(async (environmentId) => {
  await load();
  for (const message of unsentMessages) {
    if (message.key.startsWith(`${environmentId}:`)) unsentMessages.delete(message);
  }
  const current = appAtomRegistry.get(state);
  const drafts = { ...current.drafts };
  for (const [key, draft] of Object.entries(drafts)) {
    if (!key.startsWith(`${environmentId}:`)) continue;
    // A failed outbox read can leave cached files outside the live attachment map.
    discardAttachmentFiles(draftFiles(draft));
    delete drafts[key];
  }
  unreadableDrafts = unreadableDrafts.filter(({ key, draft }) => {
    if (!key.startsWith(`${environmentId}:`)) return true;
    discardAttachmentFiles(unreadableFiles(draft));
    return false;
  });
  appAtomRegistry.set(state, { ...current, drafts });
  scheduleSave();
});

function putAhead(
  draft: ComposerDraft,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): ComposerDraft {
  return {
    ...draft,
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

/** Puts a failed send's text and records back ahead of any text and records added since. */
export function restoreComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): void {
  update(key, (draft) => putAhead(draft, text, records), ["text", "records"]);
}

const freshSessionFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** Set while `/clear` is armed: the thread's next message starts a fresh provider session. */
export function freshSessionAtom(key: string) {
  return freshSessionFamily(key);
}

export function setFreshSessionPending(key: string, pending: boolean): void {
  appAtomRegistry.set(freshSessionFamily(key), pending);
}

const keepFullHistoryFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** apps/mobile's compact-before-send opt-out: the thread's next send keeps its full history. */
export function keepFullHistoryAtom(key: string) {
  return keepFullHistoryFamily(key);
}

export function setKeepFullHistory(key: string, keep: boolean): void {
  appAtomRegistry.set(keepFullHistoryFamily(key), keep);
}

const sentOverSuggestionFamily = Atom.family((_key: string) =>
  Atom.make<RunId | null>(null).pipe(Atom.keepAlive),
);

/**
 * The run whose suggestion showed when the thread's last message went out. The thread looks idle
 * until its new run arrives, so that run's suggestion stays hidden, also in a composer mounted
 * meanwhile.
 */
export function sentOverSuggestionAtom(key: string) {
  return sentOverSuggestionFamily(key);
}

export function setSentOverSuggestion(key: string, runId: RunId | null): void {
  appAtomRegistry.set(sentOverSuggestionFamily(key), runId);
}
