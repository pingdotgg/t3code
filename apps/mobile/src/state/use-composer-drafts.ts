import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { serializeAssistantCitation } from "@t3tools/shared/assistantCitations";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { leadingBoundary } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { withoutVoiceReferences } from "@t3tools/client-runtime/user-message";
import {
  type AttachmentAddition,
  insertInAddedOrder,
} from "@t3tools/client-runtime/state/attachments";
import { useAtomValue } from "@effect/atom-react";
import { getMessages, msg } from "gt-react-native";

import {
  EnvironmentId as EnvironmentIdSchema,
  ForwardCompatibleArray,
  ForwardCompatibleOptional,
  ProjectId as ProjectIdSchema,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import {
  ComposerContextId,
  ComposerContextRecord,
  COMPOSER_CONTEXT_MAX_RECORDS,
  OrchestrationMessageContext,
} from "@t3tools/contracts/composerContext";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ModelOptionMemory } from "@t3tools/client-runtime/model-option-memory";
import {
  ModelSelection as ModelSelectionSchema,
  type ModelSelection,
} from "@t3tools/contracts/modelSelection";
import {
  ProviderInteractionMode as ProviderInteractionModeSchema,
  RuntimeMode as RuntimeModeSchema,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import {
  ThreadGroup as ThreadGroupSchema,
  type ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Option from "effect/Option";
import { lazyScopedThreadKeySet, parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentShellState,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  createDraftHydrationTracker,
  createDraftSaveReporter,
  type DraftHydrationFieldChange,
  mergeSavedDraftAttachments,
  readSavedDrafts,
  reconcileHydratedDrafts,
  UnreadableSavedDraft,
} from "@t3tools/client-runtime/state/saved-drafts";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";

import { writeFileAtomically } from "../lib/atomic-file";
import {
  assistantCitationDraftWithinLimit,
  createComposerContextHistory,
  referencedComposerContext,
} from "../lib/composerContext";
import { isQueuedEditDraftKey } from "./queued-edit-draft-key";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  sanitizeComposerContextLabel,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { imageMimeType } from "@t3tools/shared/image";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { videoMimeType } from "@t3tools/shared/video";
import { DraftComposerAttachmentSchema } from "../lib/composer-image-schema";
import {
  composerAttachmentFileReferenceKey,
  isComposerAttachmentFileRetained,
} from "../lib/composerAttachmentFiles";
import {
  registerComposerAttachmentUnusedHandler,
  retainComposerAttachmentFileForPreview,
} from "../lib/composerAttachmentPreviewRetention";
import type { DraftComposerAttachment, FileBackedComposerAttachment } from "../lib/composerImages";
import { SerializedAsyncQueue } from "../lib/serialized-async-queue";
import { appAtomRegistry } from "./atom-registry";
import {
  composerAttachmentImportKeysAtom,
  abortComposerDraftOperations,
  abortComposerDraftOperationsWhere,
  hasComposerAttachmentImports,
  moveComposerAttachmentImports,
} from "./composerDraftOperations";
import {
  isNewTaskDraftKey,
  newTaskDraftKey,
  parseLegacyNewTaskDraftKey,
} from "./new-task-draft-key";
import {
  decodeQueuedThreadMessage,
  encodeQueuedThreadMessage,
  type QueuedThreadMessage,
} from "./thread-outbox-model";
import { flushThreadOutbox, threadOutboxManager } from "./thread-outbox";
import {
  composerAttachmentUploadKey,
  composerDraftEnvironmentId,
} from "../lib/composerAttachmentUploadQueue";

const COMPOSER_DRAFTS_SCHEMA_VERSION = 1;
const COMPOSER_DRAFTS_DIRECTORY = "composer-drafts";
const COMPOSER_DRAFTS_FILE = "drafts.json";
const PERSIST_DEBOUNCE_MS = 200;

export const composerContextImportsAtom = Atom.make<Record<string, boolean>>({}).pipe(
  Atom.keepAlive,
);

export function setComposerContextImporting(draftKey: string, importing: boolean): void {
  const next = { ...appAtomRegistry.get(composerContextImportsAtom) };
  if (importing) next[draftKey] = true;
  else delete next[draftKey];
  appAtomRegistry.set(composerContextImportsAtom, next);
}

// An imported reference replaces its captured selection only while the source text still matches.
export function waitForComposerContextImport(draftKey: string, signal: AbortSignal) {
  if (signal.aborted || !appAtomRegistry.get(composerContextImportsAtom)[draftKey]) return;
  return new Promise<void>((resolve) => {
    const finish = () => {
      unsubscribe();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const unsubscribe = appAtomRegistry.subscribe(composerContextImportsAtom, (imports) => {
      if (!imports[draftKey]) finish();
    });
    signal.addEventListener("abort", finish, { once: true });
  });
}

interface ComposerDraftSelection {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

// Keyed by draft so a caret move in one composer neither replaces another draft's caret
// nor notifies its readers. Kept alive so the caret survives the composer unmounting.
const composerDraftSelectionAtom = Atom.family((_draftKey: string) =>
  Atom.make<ComposerDraftSelection | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel("mobile:composer-draft-selection"),
  ),
);
const NO_COMPOSER_DRAFT_SELECTION_ATOM = Atom.make<ComposerDraftSelection | null>(null);

// Never persisted. One counter across drafts, so an editor moved between drafts never
// sees a later reset numbered below one it already applied.
let lastComposerDraftReset = 0;
const composerDraftResetAtom = Atom.family((_draftKey: string) =>
  // A recording can outlive every editor for this draft. Losing the stamp would look like a reset.
  Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("mobile:composer-draft-reset")),
);
const NO_COMPOSER_DRAFT_RESET_ATOM = Atom.make(0);

function nextComposerDraftReset(): number {
  lastComposerDraftReset += 1;
  return lastComposerDraftReset;
}

function markComposerDraftReset(draftKey: string): void {
  appAtomRegistry.set(composerDraftResetAtom(draftKey), nextComposerDraftReset());
}

/**
 * Raised when a draft's text is replaced outright (sent, discarded), or when the editor switches
 * drafts. iOS editor events read it synchronously, so an edit the editor made before applying the
 * reset cannot restore the text or land in the next draft. Android ignores it.
 */
export function useComposerDraftResetGeneration(draftKey: string | null): () => number {
  const atom = draftKey === null ? NO_COMPOSER_DRAFT_RESET_ATOM : composerDraftResetAtom(draftKey);
  // Subscribing re-renders the editor so it sends the reset even when the text did not change.
  useAtomValue(atom);
  // The editor stays mounted across drafts (remounting drops the keyboard), so a switch takes a
  // fresh generation; the selected draft's own, possibly older, stamp would move it backwards.
  const [selected, setSelected] = useState({ draftKey, generation: 0 });
  if (selected.draftKey !== draftKey) {
    setSelected({ draftKey, generation: nextComposerDraftReset() });
  }
  return () => Math.max(selected.generation, appAtomRegistry.get(atom));
}

export function rememberComposerDraftSelection(
  draftKey: string,
  text: string,
  selection: { start: number; end: number },
): void {
  appAtomRegistry.set(composerDraftSelectionAtom(draftKey), { text, ...selection });
}

function matchingComposerDraftSelection(
  selection: ComposerDraftSelection | null,
  text: string,
): { start: number; end: number } | null {
  if (selection?.text !== text) return null;
  return { start: selection.start, end: selection.end };
}

/** Read the post-chip-insertion selection or the editor restores the pre-insert caret before the chip. */
function readComposerDraftSelection(
  draftKey: string,
  text: string,
): { start: number; end: number } | null {
  return matchingComposerDraftSelection(
    appAtomRegistry.get(composerDraftSelectionAtom(draftKey)),
    text,
  );
}

export function useComposerDraftSelection(
  draftKey: string | null,
  text: string,
): { start: number; end: number } | null {
  const selection = useAtomValue(
    draftKey === null ? NO_COMPOSER_DRAFT_SELECTION_ATOM : composerDraftSelectionAtom(draftKey),
  );
  return draftKey === null ? null : matchingComposerDraftSelection(selection, text);
}

export interface ComposerDraftInsertion {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export function captureComposerDraftInsertion(
  draftKey: string,
  selection?: { start: number; end: number },
): ComposerDraftInsertion {
  const { text } = getComposerDraftSnapshot(draftKey);
  return {
    text,
    ...(selection ??
      readComposerDraftSelection(draftKey, text) ?? { start: text.length, end: text.length }),
  };
}

function mapCapturedRange(
  captured: ComposerDraftInsertion,
  text: string,
): { start: number; end: number } | null {
  if (captured.text === text) return captured;
  // A replaced selection is not safe to delete after edits; only a caret follows them.
  if (captured.start !== captured.end) return null;
  const previous = captured.text;
  const shared = Math.min(previous.length, text.length);
  let prefix = 0;
  while (prefix < shared && previous[prefix] === text[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < shared - prefix &&
    previous[previous.length - 1 - suffix] === text[text.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  // Text typed at the caret lands after it, so the insertion stays before that text.
  if (captured.start <= prefix) return captured;
  if (captured.start < previous.length - suffix) return null;
  const caret = captured.start + text.length - previous.length;
  return { start: caret, end: caret };
}

/** Keep a caret after the insertion where it was, or the next keystroke lands before typed text. */
function caretAfterInsertion(
  draftKey: string,
  previousText: string,
  range: { start: number; end: number },
  inserted: number,
): { start: number; end: number } {
  const caret = readComposerDraftSelection(draftKey, previousText);
  if (caret && caret.start > range.end) {
    const delta = range.start + inserted - range.end;
    return { start: caret.start + delta, end: caret.end + delta };
  }
  return { start: range.start + inserted, end: range.start + inserted };
}

function contextInsertionRange(
  draftKey: string,
  draft: ComposerDraft,
  target?: ComposerDraftInsertion,
) {
  const captured = target ?? appAtomRegistry.get(composerDraftSelectionAtom(draftKey));
  // Follow edits made during writes; append when an edit touched the captured range.
  const selection = captured ? mapCapturedRange(captured, draft.text) : null;
  const start = Math.max(0, Math.min(selection?.start ?? draft.text.length, draft.text.length));
  return { start, end: Math.max(start, Math.min(selection?.end ?? start, draft.text.length)) };
}

function draftWithoutInsertionSelection(
  draftKey: string,
  draft: ComposerDraft,
  target?: ComposerDraftInsertion,
) {
  const { start, end } = contextInsertionRange(draftKey, draft, target);
  const text = `${draft.text.slice(0, start)} ${draft.text.slice(end)}`;
  return withReferencedContextFiles(draft, text, referencedComposerContext(text, draft.context));
}

export function countComposerDraftAttachmentsAfterSelection(
  draftKey: string,
  target: ComposerDraftInsertion,
): number {
  return getComposerDraftAfterSelection(draftKey, target).attachments.length;
}

export function getComposerDraftAfterSelection(
  draftKey: string,
  target: ComposerDraftInsertion,
): ComposerDraft {
  return draftWithoutInsertionSelection(draftKey, getComposerDraftSnapshot(draftKey), target);
}

/**
 * Cutting a photo chip keeps the photo in the draft, so a paste that names it reuses it instead of
 * copying it. Maps each id a copied chip can carry for such a photo to its draft attachment id.
 */
export function cutComposerDraftImageIds(
  draft: ComposerDraft,
  environmentId: EnvironmentId | undefined,
): ReadonlyMap<string, string> {
  const referencedIds = new Set(
    draft.context?.records.flatMap((record) =>
      "attachmentId" in record ? [record.attachmentId] : [],
    ),
  );
  const ids = new Map<string, string>();
  for (const attachment of draft.attachments) {
    if (attachment.type !== "image" || referencedIds.has(attachment.id)) continue;
    ids.set(attachment.id, attachment.id);
    if (attachment.uploadedAttachmentId && attachment.uploadEnvironmentId === environmentId)
      ids.set(attachment.uploadedAttachmentId, attachment.id);
  }
  return ids;
}

function withReferencedContextFiles(
  draft: ComposerDraft,
  text: string,
  context: OrchestrationMessageContext | undefined,
): ComposerDraft {
  const previousIds = new Set(
    draft.context?.records.flatMap((record) =>
      "attachmentId" in record ? [record.attachmentId] : [],
    ),
  );
  const retainedIds = new Set(
    context?.records.flatMap((record) => ("attachmentId" in record ? [record.attachmentId] : [])),
  );
  const attachments = draft.attachments.filter(
    (attachment) =>
      attachment.type === "image" ||
      !previousIds.has(attachment.id) ||
      retainedIds.has(attachment.id),
  );
  // Keep the array identity on plain text edits so attachment readers see no change.
  return {
    ...draft,
    text,
    context,
    attachments: attachments.length === draft.attachments.length ? draft.attachments : attachments,
  };
}

type ComposerDraftContextHistoryFiles = Map<
  string,
  { attachment: FileBackedComposerAttachment; uploads: Set<string>; release: () => void }
>;
// A native cut leaves its file only in undo history; a paste must still find it there.
const contextHistoryFiles = new Set<ComposerDraftContextHistoryFiles>();

/** Retains file bytes while native text undo can restore their references. */
export function createComposerDraftContextHistory() {
  const restoreContext = createComposerContextHistory();
  const files: ComposerDraftContextHistoryFiles = new Map();
  contextHistoryFiles.add(files);
  return {
    restore(text: string, draft: ComposerDraft) {
      for (const attachment of draft.attachments) {
        if (attachment.type !== "file") continue;
        const previous = files.get(attachment.id);
        files.delete(attachment.id);
        let entry = previous;
        if (entry?.attachment.fileUri === attachment.fileUri) {
          entry.attachment = attachment;
        } else {
          previous?.release();
          entry = {
            attachment,
            uploads: new Set(),
            release: retainComposerAttachmentFileForPreview(attachment),
          };
        }
        files.set(attachment.id, entry);
        // A chip on the clipboard keeps its upload id after undo restores the file without it,
        // and the file may upload again under a new id before the paste.
        if (attachment.uploadedAttachmentId && attachment.uploadEnvironmentId)
          entry.uploads.add(
            composerAttachmentUploadKey(
              attachment.uploadEnvironmentId,
              attachment.uploadedAttachmentId,
            ),
          );
      }
      const limit = Math.max(COMPOSER_CONTEXT_MAX_RECORDS, draft.attachments.length);
      while (files.size > limit) {
        const oldest = files.keys().next().value!;
        files.get(oldest)!.release();
        files.delete(oldest);
      }
      const context = restoreContext(text, draft.context);
      const liveIds = new Set(draft.attachments.map((attachment) => attachment.id));
      const attachments = (context?.records ?? []).flatMap((record) => {
        if (
          record.kind !== "file" ||
          !("attachmentId" in record) ||
          liveIds.has(record.attachmentId)
        )
          return [];
        const saved = files.get(record.attachmentId)?.attachment;
        liveIds.add(record.attachmentId);
        return saved
          ? [{ ...saved, uploadedAttachmentId: undefined, uploadEnvironmentId: undefined }]
          : [];
      });
      return { context, attachments };
    },
    dispose() {
      for (const file of files.values()) file.release();
      files.clear();
      contextHistoryFiles.delete(files);
    },
  };
}

export function setComposerDraftContext(
  draftKey: string,
  context: OrchestrationMessageContext | undefined,
): void {
  updateComposerDrafts((current) => {
    const existing = normalizeDraft(current[draftKey]);
    if (existing.context === context) {
      return current;
    }
    recordPreLoadDraftEdits(draftKey, ["context"]);
    return withComposerDraft(current, draftKey, { ...existing, context });
  });
}

export function insertComposerDraftContext(
  draftKey: string,
  content: {
    text: string;
    context: OrchestrationMessageContext;
    attachments?: ReadonlyArray<DraftComposerAttachment>;
  },
  target?: ComposerDraftInsertion,
  addition?: AttachmentAddition,
): boolean {
  let inserted = false;
  let removed: ReadonlyArray<DraftComposerAttachment> = [];
  updateComposerDrafts((current) => {
    const draft = normalizeDraft(current[draftKey]);
    const attachments = content.attachments ?? [];
    const retained = draftWithoutInsertionSelection(draftKey, draft, target);
    if (
      attachments.length > 0 &&
      retained.attachments.length + attachments.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS
    )
      return current;
    const nextDraft = draftWithInsertedContext(
      draftKey,
      { ...draft, attachments: insertInAddedOrder(draft.attachments, attachments, addition) },
      content,
      target,
    );
    if (!nextDraft) return current;
    inserted = true;
    recordPreLoadDraftEdits(draftKey, [
      ["text", "merge"],
      ["context", "merge"],
      ...(attachments.length > 0 ? ([["attachments", "merge"]] as const) : []),
    ]);
    removed = draft.attachments.filter((attachment) => !nextDraft.attachments.includes(attachment));
    return { ...current, [draftKey]: nextDraft };
  });
  scheduleUnusedComposerAttachmentCleanup(inserted ? removed : (content.attachments ?? []));
  return inserted;
}

function draftWithInsertedContext(
  draftKey: string,
  draft: ComposerDraft,
  content: { text: string; context: OrchestrationMessageContext },
  target?: ComposerDraftInsertion,
  maxContextRecords = COMPOSER_CONTEXT_MAX_RECORDS,
): ComposerDraft | null {
  const { start, end } = contextInsertionRange(draftKey, draft, target);
  const before = draft.text.slice(0, start);
  const after = draft.text.slice(end);
  const insertion = `${/^\s/.test(content.text) ? "" : leadingBoundary(before + after, start)}${content.text}${!/\s$/.test(content.text) && (after.length === 0 || !/^\s/.test(after)) ? " " : ""}`;
  const text = before + insertion + after;
  const records = new Map(draft.context?.records.map((record) => [record.contextId, record]));
  for (const record of content.context.records) records.set(record.contextId, record);
  const context = referencedComposerContext(text, { version: 1, records: [...records.values()] });
  if ((context?.records.length ?? 0) > maxContextRecords) return null;
  rememberComposerDraftSelection(
    draftKey,
    text,
    caretAfterInsertion(draftKey, draft.text, { start, end }, insertion.length),
  );
  return withReferencedContextFiles(draft, text, context);
}

export class ComposerDraftPersistenceError extends Schema.TaggedError<ComposerDraftPersistenceError>()(
  "ComposerDraftPersistenceError",
  {
    operation: Schema.Literals(["open", "read", "decode", "encode", "write", "hydrate"]),
    directory: Schema.String,
    fileName: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Composer draft persistence operation ${this.operation} failed for ${this.directory}/${this.fileName}.`;
  }
}

const isComposerDraftPersistenceError = Schema.is(ComposerDraftPersistenceError);

export interface ComposerDraft {
  readonly text: string;
  readonly context?: OrchestrationMessageContext;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly importedShareIds?: ReadonlyArray<string>;
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
  /** `/clear` armed this draft: its next message starts a fresh provider session. */
  readonly freshContext?: boolean;
  readonly workspaceSelection?: ComposerDraftWorkspaceSelection;
  readonly project?: ComposerDraftProject;
  /** A new task started from a group heading: its thread joins this group. */
  readonly group?: ThreadGroup;
}

export interface ComposerDraftProject {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly createdAt: string;
}

export interface ComposerDraftContent {
  readonly text: string;
  readonly context?: OrchestrationMessageContext;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly sourceShareId?: string;
}

export interface ComposerDraftWorkspaceSelection {
  readonly mode: "local" | "worktree";
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly startFromOrigin?: boolean;
  readonly pullRequestReference?: string;
  /**
   * Local mode chosen before refs named the current branch. It is never cleared when refs load:
   * a local task runs on the checkout, so the draft keeps following it (a later checkout change
   * included) until the user picks a branch, rather than pinning the first name refs reported.
   */
  readonly followsCurrentCheckout?: boolean;
  /**
   * Tracked repositories a new worktree takes, by path. Absent until the user chooses, so the
   * server's default applies.
   */
  readonly repositories?: ReadonlyArray<string>;
}

export type ComposerDraftSettingsUpdate = Pick<
  ComposerDraft,
  | "modelSelection"
  | "runtimeMode"
  | "interactionMode"
  | "freshContext"
  | "workspaceSelection"
  | "project"
  | "group"
>;

const ComposerDraftWorkspaceSelectionSchema = Schema.Struct({
  mode: Schema.Literals(["local", "worktree"]),
  branch: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.optional(Schema.Boolean),
  pullRequestReference: Schema.optional(Schema.String),
  followsCurrentCheckout: Schema.optional(Schema.Boolean),
  repositories: Schema.optional(Schema.Array(Schema.String)),
});

const ComposerDraftProjectSchema = Schema.Struct({
  environmentId: EnvironmentIdSchema,
  projectId: ProjectIdSchema,
  createdAt: Schema.String,
});

// Recovery can exceed send limits; keep payloads reloadable and let send guards request trimming.
const PersistedComposerContextSchema = Schema.Struct({
  version: Schema.Literal(1),
  records: ForwardCompatibleArray(ComposerContextRecord),
});

const ComposerDraftSchema = Schema.Struct({
  text: Schema.String,
  context: Schema.optional(PersistedComposerContextSchema),
  attachments: Schema.Array(DraftComposerAttachmentSchema),
  importedShareIds: Schema.optional(Schema.Array(Schema.String)),
  modelSelection: Schema.optional(ModelSelectionSchema),
  runtimeMode: Schema.optional(RuntimeModeSchema),
  interactionMode: Schema.optional(ProviderInteractionModeSchema),
  freshContext: Schema.optional(Schema.Boolean),
  workspaceSelection: Schema.optional(ComposerDraftWorkspaceSelectionSchema),
  project: Schema.optional(ComposerDraftProjectSchema),
  group: Schema.optional(ThreadGroupSchema),
});

const decodeComposerDraft = Schema.decodeUnknownOption(ComposerDraftSchema);
const decodeModelSelection = Schema.decodeUnknownOption(ModelSelectionSchema);
const decodeModelOptionMemory = Schema.decodeUnknownOption(ModelOptionMemory);

const PersistedDraftsSchema = Schema.Struct({
  drafts: Schema.Record(Schema.String, Schema.Unknown),
  unreadableDrafts: Schema.optional(Schema.Array(UnreadableSavedDraft)),
});

const PersistedComposerDraftsSchema = Schema.Struct({
  ...PersistedDraftsSchema.fields,
  schemaVersion: Schema.Literal(COMPOSER_DRAFTS_SCHEMA_VERSION),
  stickyModelSelection: Schema.optional(Schema.Unknown),
  modelOptionMemory: Schema.optional(Schema.Unknown),
  cloudAccountId: Schema.optional(Schema.String),
  signedOutDrafts: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        ...PersistedDraftsSchema.fields,
        queuedMessages: Schema.Array(Schema.Unknown),
      }),
    ),
  ),
});

const decodePersistedComposerDraftsDocument = Schema.decodeUnknownSync(
  PersistedComposerDraftsSchema,
);

const decodeSavedQueuedMessage = Option.liftThrowable(decodeQueuedThreadMessage);

type ComposerAttachmentOwnership = Pick<
  DraftComposerAttachment,
  "fileUri" | "uploadEnvironmentId" | "uploadedAttachmentId"
>;

// What an unreadable draft or queued message still says about its files and its environment.
const UnreadableOwnershipSchema = Schema.Struct({
  attachments: ForwardCompatibleOptional(
    ForwardCompatibleArray(
      Schema.Struct({
        fileUri: ForwardCompatibleOptional(Schema.String),
        uploadEnvironmentId: ForwardCompatibleOptional(EnvironmentIdSchema),
        uploadedAttachmentId: ForwardCompatibleOptional(Schema.String),
      }),
    ),
  ),
  project: ForwardCompatibleOptional(Schema.Struct({ environmentId: EnvironmentIdSchema })),
});
const decodeUnreadableOwnership = Schema.decodeUnknownOption(UnreadableOwnershipSchema);

function unreadableOwnership(value: unknown): {
  readonly attachments: ReadonlyArray<ComposerAttachmentOwnership>;
  readonly project?: { readonly environmentId: EnvironmentId };
} {
  const { attachments = [], project } = Option.getOrElse(
    decodeUnreadableOwnership(value),
    (): typeof UnreadableOwnershipSchema.Type => ({}),
  );
  return { attachments, ...(project ? { project } : {}) };
}

const EMPTY_DRAFT: ComposerDraft = {
  text: "",
  attachments: [],
};

export const composerDraftsAtom = Atom.make<Record<string, ComposerDraft>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:composer-drafts"),
);

/**
 * Whether persisted drafts have merged in. Hydration starts with the app's
 * attachment upload worker; a failed load stays false until the next
 * `ensureComposerDraftsLoaded` caller retries it.
 */
export const composerDraftsLoadedAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:composer-drafts-loaded"),
);

export const stickyComposerModelSelectionAtom = Atom.make<ModelSelection | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:sticky-composer-model-selection"),
);

export const modelOptionMemoryAtom = Atom.make<ModelOptionMemory>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:model-option-memory"),
);

interface SignedOutDrafts {
  readonly drafts: Record<string, ComposerDraft>;
  readonly queuedMessages: ReadonlyArray<QueuedThreadMessage>;
  readonly unreadableDrafts?: ReadonlyArray<UnreadableSavedDraft>;
  readonly unreadableQueuedMessages?: ReadonlyArray<unknown>;
}

interface ComposerCloudDraftState {
  readonly accountId: string | null;
  readonly signedOut: Record<string, SignedOutDrafts>;
}

export const composerCloudDraftsAtom = Atom.make<ComposerCloudDraftState>({
  accountId: null,
  signedOut: {},
}).pipe(Atom.keepAlive);

// Drafts no composer can show. They are written back as they were read.
let unreadableDrafts: ReadonlyArray<UnreadableSavedDraft> = [];
let loadPromise: Promise<void> | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;
let persistRetryNeeded = false;
let pendingDraftMoves: Array<readonly [from: string, to: string]> = [];
type ComposerDraftField = keyof ComposerDraft;
const preLoadDraftEdits = createDraftHydrationTracker<ComposerDraftField>();
const persistenceQueue = new SerializedAsyncQueue();
const reportDraftSave = createDraftSaveReporter(() => {
  void Promise.all([getMessages(), import("../components/ui/Dialog")]).then(([m, Dialog]) =>
    Dialog.alert(
      m(msg("Draft not saved")),
      m(msg("Storage may be full. Copy your text before you close T3 Code.")),
    ),
  );
});

function recordPreLoadDraftEdits(
  draftKey: string,
  changes: ReadonlyArray<DraftHydrationFieldChange<ComposerDraftField>>,
): void {
  if (!appAtomRegistry.get(composerDraftsLoadedAtom)) {
    preLoadDraftEdits.record(draftKey, changes);
  }
}

function recordPreLoadClearContent(
  draftKey: string,
  options?: {
    readonly clearModelSelection?: boolean;
    readonly clearWorkspaceSelection?: boolean;
  },
): void {
  recordPreLoadDraftEdits(draftKey, [
    "text",
    "context",
    "attachments",
    "importedShareIds",
    "project",
    "group",
    ...(options?.clearModelSelection ? (["modelSelection"] as const) : []),
    ...(options?.clearWorkspaceSelection ? (["workspaceSelection"] as const) : []),
  ]);
}

export function resetComposerDraftsLoadState(): void {
  loadPromise = null;
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  unreadableDrafts = [];
  pendingDraftMoves = [];
  appAtomRegistry.set(composerDraftsLoadedAtom, false);
  persistRetryNeeded = false;
  preLoadDraftEdits.reset();
}

function isImageDraftAttachment(attachment: DraftComposerAttachment): boolean {
  return attachment.type === "image" || imageMimeType(attachment) !== null;
}

function attachmentContextRecord(
  attachment: DraftComposerAttachment,
  contextId = ComposerContextId.make(attachment.id),
) {
  const common = {
    version: 1 as const,
    contextId,
    label: sanitizeComposerContextLabel(attachment.name, attachment.type),
    attachmentId: attachment.id,
    name: attachment.name,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
  };
  // Document pickers label images as files; promote the record so every client can open them as images.
  return isImageDraftAttachment(attachment)
    ? { ...common, kind: "image" as const }
    : { ...common, kind: "file" as const };
}

function restoreMissingComposerFileReferences(
  draft: ComposerDraft,
  attachments = draft.attachments,
): ComposerDraft {
  let text = withoutVoiceReferences(draft.text, draft.context, draft.attachments);
  let changed = text !== draft.text;
  const context = changed ? referencedComposerContext(text, draft.context) : draft.context;
  const records = [...(context?.records ?? [])];
  const usedIds = new Set<string>(records.map((record) => record.contextId));
  const referenced = new Set(
    collectComposerContextReferences(text).map(
      (reference) => `${reference.kind}:${reference.contextId}`,
    ),
  );
  for (const attachment of attachments) {
    if (
      attachment.type === "image" ||
      imageMimeType(attachment) !== null ||
      videoMimeType(attachment) !== null ||
      voiceMessageDuration(attachment) !== null
    )
      continue;
    let record = records.find(
      (candidate) =>
        candidate.kind === "file" &&
        "attachmentId" in candidate &&
        candidate.attachmentId === attachment.id,
    );
    if (!record) {
      const baseId = attachment.id.replace(/[^a-z0-9_-]/gi, "_").slice(0, 110) || "file";
      let contextId = baseId;
      for (let suffix = 2; usedIds.has(contextId); suffix += 1) contextId = `${baseId}_${suffix}`;
      usedIds.add(contextId);
      record = attachmentContextRecord(attachment, ComposerContextId.make(contextId));
      records.push(record);
      changed = true;
    }
    const key = `${record.kind}:${record.contextId}`;
    if (referenced.has(key)) continue;
    text += `${leadingBoundary(text, text.length)}${formatComposerContextReference(record)} `;
    referenced.add(key);
    changed = true;
  }
  return changed
    ? { ...draft, text, context: records.length ? { version: 1, records } : undefined }
    : draft;
}

function normalizeDraft(draft: ComposerDraft | undefined): ComposerDraft {
  if (!draft) {
    return EMPTY_DRAFT;
  }
  return {
    ...draft,
    text: draft.text,
    attachments: draft.attachments,
  };
}

export function getComposerDraftSnapshot(draftKey: string): ComposerDraft {
  return normalizeDraft(appAtomRegistry.get(composerDraftsAtom)[draftKey]);
}

export function isComposerDraftEmpty(draft: ComposerDraft): boolean {
  return isEmptyDraft(draft);
}

function isEmptyDraft(draft: ComposerDraft): boolean {
  return (
    draft.text.length === 0 &&
    draft.attachments.length === 0 &&
    draft.modelSelection === undefined &&
    draft.runtimeMode === undefined &&
    draft.interactionMode === undefined &&
    draft.freshContext !== true &&
    draft.workspaceSelection === undefined
  );
}

function withComposerDraft(
  current: Record<string, ComposerDraft>,
  draftKey: string,
  draft: ComposerDraft,
): Record<string, ComposerDraft> {
  if (isEmptyDraft(draft) && draft.project === undefined) {
    if (!(draftKey in current)) return current;
    const next = { ...current };
    delete next[draftKey];
    return next;
  }
  return { ...current, [draftKey]: draft };
}

export { isNewTaskDraftKey, newTaskDraftKey } from "./new-task-draft-key";

function newDraftId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function migrateLegacyNewTaskDraft(
  key: string,
  draft: ComposerDraft,
  now: string,
): readonly [key: string, draft: ComposerDraft] {
  const restored = restoreMissingComposerFileReferences(draft);
  const legacy = draft.project === undefined ? parseLegacyNewTaskDraftKey(key) : null;
  if (legacy === null) {
    return [key, restored];
  }
  return [
    newTaskDraftKey(newDraftId()),
    {
      ...restored,
      project: {
        environmentId: EnvironmentIdSchema.make(legacy.environmentId),
        projectId: ProjectIdSchema.make(legacy.projectId),
        createdAt: now,
      },
    },
  ];
}

function mergeSavedComposerDraft(existing: ComposerDraft, saved: ComposerDraft): ComposerDraft {
  const text = mergeComposerDraftText(existing.text, saved.text);
  return {
    ...saved,
    ...existing,
    text,
    context: mergeReferencedComposerContext(text, saved.context, existing.context),
    // A concurrent import must not lose files, even above the send limit.
    attachments: mergeSavedDraftAttachments(existing.attachments, saved.attachments),
    importedShareIds: [
      ...new Set([...(existing.importedShareIds ?? []), ...(saved.importedShareIds ?? [])]),
    ],
  };
}

function mergeDraftEntries(
  entries: ReadonlyArray<readonly [key: string, draft: ComposerDraft]>,
): Record<string, ComposerDraft> {
  const drafts: Record<string, ComposerDraft> = {};
  for (const [key, draft] of entries) {
    const existing = drafts[key];
    drafts[key] = existing ? mergeSavedComposerDraft(existing, draft) : draft;
  }
  return drafts;
}

function decodeSignedOutDrafts(
  saved: typeof PersistedDraftsSchema.Type & { readonly queuedMessages: ReadonlyArray<unknown> },
  now: string,
): SignedOutDrafts {
  const { drafts, unreadableDrafts } = readSavedDrafts(saved, decodeComposerDraft);
  const queuedMessages: Array<QueuedThreadMessage> = [];
  const unreadableQueuedMessages: Array<unknown> = [];
  for (const message of saved.queuedMessages) {
    const decoded = decodeSavedQueuedMessage(message);
    if (Option.isSome(decoded)) queuedMessages.push(decoded.value);
    else unreadableQueuedMessages.push(message);
  }
  return {
    drafts: mergeDraftEntries(
      drafts.map(([key, draft]) => migrateLegacyNewTaskDraft(key, draft, now)),
    ),
    queuedMessages,
    unreadableDrafts,
    unreadableQueuedMessages,
  };
}

export function decodePersistedComposerState(value: unknown): {
  readonly drafts: Record<string, ComposerDraft>;
  readonly unreadableDrafts: ReadonlyArray<UnreadableSavedDraft>;
  readonly stickyModelSelection: ModelSelection | null;
  readonly modelOptionMemory: ModelOptionMemory;
  readonly cloudDrafts: ComposerCloudDraftState;
} {
  const parsed = decodePersistedComposerDraftsDocument(value);
  const live = readSavedDrafts(parsed, decodeComposerDraft);
  const now = new Date().toISOString();
  return {
    drafts: mergeDraftEntries(
      live.drafts
        .map(([key, draft]) =>
          migrateLegacyNewTaskDraft(
            key,
            isNewTaskDraftKey(key) &&
              draft.modelSelection &&
              draft.text.length === 0 &&
              draft.attachments.length === 0 &&
              draft.runtimeMode === undefined &&
              draft.interactionMode === undefined &&
              draft.workspaceSelection === undefined
              ? { ...draft, modelSelection: undefined }
              : draft,
            now,
          ),
        )
        // Retain contentless drafts with import receipts to prevent re-importing native shares after restart.
        .filter(([, draft]) => !isEmptyDraft(draft) || (draft.importedShareIds?.length ?? 0) > 0)
        // Queued-edit sessions are memory-only; persisted drafts would outlive their run association and become unreachable.
        .filter(([key]) => !isQueuedEditDraftKey(key)),
    ),
    unreadableDrafts: live.unreadableDrafts.filter(({ key }) => !isQueuedEditDraftKey(key)),
    stickyModelSelection: Option.getOrNull(decodeModelSelection(parsed.stickyModelSelection)),
    modelOptionMemory: Option.getOrElse(
      decodeModelOptionMemory(parsed.modelOptionMemory),
      (): ModelOptionMemory => ({}),
    ),
    cloudDrafts: {
      accountId: parsed.cloudAccountId ?? null,
      signedOut: Object.fromEntries(
        Object.entries(parsed.signedOutDrafts ?? {}).map(([id, saved]) => [
          id,
          decodeSignedOutDrafts(saved, now),
        ]),
      ),
    },
  };
}

async function getComposerDraftsFile() {
  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, COMPOSER_DRAFTS_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  return new File(directory, COMPOSER_DRAFTS_FILE);
}

async function loadPersistedComposerState(): Promise<
  ReturnType<typeof decodePersistedComposerState>
> {
  let operation: ComposerDraftPersistenceError["operation"] = "open";
  try {
    const file = await getComposerDraftsFile();
    if (!file.exists) {
      return {
        drafts: {},
        unreadableDrafts: [],
        stickyModelSelection: null,
        modelOptionMemory: {},
        cloudDrafts: { accountId: null, signedOut: {} },
      };
    }
    operation = "read";
    const raw = await file.text();
    operation = "decode";
    return decodePersistedComposerState(JSON.parse(raw) as unknown);
  } catch (cause) {
    throw new ComposerDraftPersistenceError({
      operation,
      directory: COMPOSER_DRAFTS_DIRECTORY,
      fileName: COMPOSER_DRAFTS_FILE,
      cause,
    });
  }
}

async function writePersistedComposerState(
  drafts: Record<string, ComposerDraft>,
  stickyModelSelection: ModelSelection | null,
  cloudDrafts = appAtomRegistry.get(composerCloudDraftsAtom),
): Promise<void> {
  let operation: ComposerDraftPersistenceError["operation"] = "open";
  try {
    const file = await getComposerDraftsFile();
    operation = "encode";
    const nonEmptyDrafts = Object.fromEntries(
      Object.entries(drafts).filter(([, draft]) => !isEmptyDraft(draft)),
    );
    const document = {
      schemaVersion: COMPOSER_DRAFTS_SCHEMA_VERSION,
      drafts: nonEmptyDrafts,
      ...(unreadableDrafts.length > 0 ? { unreadableDrafts } : {}),
      ...(stickyModelSelection ? { stickyModelSelection } : {}),
      ...(Object.keys(appAtomRegistry.get(modelOptionMemoryAtom)).length > 0
        ? { modelOptionMemory: appAtomRegistry.get(modelOptionMemoryAtom) }
        : {}),
      ...(cloudDrafts.accountId ? { cloudAccountId: cloudDrafts.accountId } : {}),
      ...(Object.keys(cloudDrafts.signedOut).length > 0
        ? {
            signedOutDrafts: Object.fromEntries(
              Object.entries(cloudDrafts.signedOut).map(([id, saved]) => [
                id,
                {
                  drafts: saved.drafts,
                  ...(saved.unreadableDrafts?.length
                    ? { unreadableDrafts: saved.unreadableDrafts }
                    : {}),
                  queuedMessages: [
                    ...saved.queuedMessages.map(encodeQueuedThreadMessage),
                    ...(saved.unreadableQueuedMessages ?? []),
                  ],
                },
              ]),
            ),
          }
        : {}),
    } as const;
    const encoded = JSON.stringify(document);
    operation = "write";
    await writeFileAtomically(file, encoded);
  } catch (cause) {
    throw new ComposerDraftPersistenceError({
      operation,
      directory: COMPOSER_DRAFTS_DIRECTORY,
      fileName: COMPOSER_DRAFTS_FILE,
      cause,
    });
  }
}

/** Propagates write failures so callers can decide whether to restart. */
export async function flushComposerDrafts(): Promise<void> {
  // Hydrate before writing or partial atom state would clobber persisted drafts.
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }
  // Edits during writes schedule more debounces; drain until none remain.
  do {
    while (persistTimer !== null || persistRetryNeeded) {
      if (persistTimer !== null) clearTimeout(persistTimer);
      persistTimer = null;
      persistRetryNeeded = false;
      try {
        await persistenceQueue.run(() =>
          writePersistedComposerState(
            appAtomRegistry.get(composerDraftsAtom),
            appAtomRegistry.get(stickyComposerModelSelectionAtom),
          ),
        );
        reportDraftSave(true);
      } catch (error) {
        persistRetryNeeded = true;
        reportDraftSave(false);
        throw error;
      }
    }
    // Draining includes fired debounce writes still awaiting hydration inside the queue.
    await persistenceQueue.run(() => Promise.resolve());
  } while (persistTimer !== null || persistRetryNeeded);
}

function savedAttachmentOwners(): ReadonlyArray<{
  readonly attachments: ReadonlyArray<ComposerAttachmentOwnership>;
}> {
  const signedOut = Object.values(appAtomRegistry.get(composerCloudDraftsAtom).signedOut);
  return [
    ...unreadableDrafts.map(({ draft }) => unreadableOwnership(draft)),
    ...signedOut.flatMap((saved) => [
      ...Object.values(saved.drafts),
      ...saved.queuedMessages,
      ...(saved.unreadableDrafts ?? []).map(({ draft }) => unreadableOwnership(draft)),
      ...(saved.unreadableQueuedMessages ?? []).map(unreadableOwnership),
    ]),
  ];
}

/** Drops matching unreadable drafts and returns their attachments. The caller saves and cleans up. */
export function dropUnreadableComposerDrafts(
  matches: (draftKey: string, draft: ReturnType<typeof unreadableOwnership>) => boolean,
): ReadonlyArray<ComposerAttachmentOwnership> {
  const dropped = unreadableDrafts.filter(({ key, draft }) =>
    matches(key, unreadableOwnership(draft)),
  );
  if (dropped.length === 0) return [];
  unreadableDrafts = unreadableDrafts.filter((entry) => !dropped.includes(entry));
  schedulePersistComposerState();
  return dropped.flatMap(({ draft }) => unreadableOwnership(draft).attachments);
}

export function findLocalComposerClipboardAttachment(
  knownEnvironmentIds: Iterable<EnvironmentId>,
  environmentId: EnvironmentId,
  id: string,
): DraftComposerAttachment | undefined {
  const queuedMessages = Object.values(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  ).flat();
  for (const [key, draft] of Object.entries(appAtomRegistry.get(composerDraftsAtom))) {
    if (
      composerDraftEnvironmentId(key, knownEnvironmentIds, queuedMessages, draft) !== environmentId
    )
      continue;
    const attachment = draft.attachments.find((entry) => entry.id === id);
    if (attachment) return attachment;
  }
  const queued = queuedMessages
    .filter((message) => message.environmentId === environmentId)
    .flatMap((message) => message.attachments)
    .find((attachment) => attachment.id === id);
  if (queued) return queued;
  const uploadKey = composerAttachmentUploadKey(environmentId, id);
  for (const files of contextHistoryFiles) {
    for (const { attachment, uploads } of files.values()) {
      if (attachment.id === id || uploads.has(uploadKey)) return attachment;
    }
  }
  return undefined;
}

function isComposerAttachmentFileReferenced(fileUri: string): boolean {
  if (isComposerAttachmentFileRetained(fileUri)) {
    return true;
  }
  const referenceKey = composerAttachmentFileReferenceKey(fileUri);
  const drafts = Object.values(appAtomRegistry.get(composerDraftsAtom));
  const queuedMessages = Object.values(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  ).flat();
  return [...drafts, ...queuedMessages, ...savedAttachmentOwners()].some((owner) =>
    owner.attachments.some(
      (attachment) =>
        attachment.fileUri !== undefined &&
        composerAttachmentFileReferenceKey(attachment.fileUri) === referenceKey,
    ),
  );
}

function isComposerAttachmentUploadReferenced(
  environmentId: EnvironmentId,
  attachmentId: string,
): boolean {
  const drafts = Object.values(appAtomRegistry.get(composerDraftsAtom));
  const queuedMessages = Object.values(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  ).flat();
  return [...drafts, ...queuedMessages, ...savedAttachmentOwners()].some((owner) =>
    owner.attachments.some(
      (attachment) =>
        attachment.uploadEnvironmentId === environmentId &&
        attachment.uploadedAttachmentId === attachmentId,
    ),
  );
}

export async function releaseUnusedComposerAttachmentFiles(
  attachments: ReadonlyArray<ComposerAttachmentOwnership>,
): Promise<void> {
  const candidates = new Set(
    attachments.flatMap((attachment) =>
      attachment.fileUri !== undefined ? [attachment.fileUri] : [],
    ),
  );
  const uploadCandidates = new Map<EnvironmentId, Set<string>>();
  for (const attachment of attachments) {
    if (
      attachment.uploadEnvironmentId === undefined ||
      attachment.uploadedAttachmentId === undefined
    ) {
      continue;
    }
    const ids = uploadCandidates.get(attachment.uploadEnvironmentId) ?? new Set<string>();
    ids.add(attachment.uploadedAttachmentId);
    uploadCandidates.set(attachment.uploadEnvironmentId, ids);
  }
  if (candidates.size === 0 && uploadCandidates.size === 0) {
    return;
  }

  // Hydrate before scanning references; cold-start atoms would otherwise mark owned files unused.
  await waitForComposerDraftsLoaded();
  await flushComposerDrafts();
  if (!(await threadOutboxManager.load())) {
    // Unreadable outbox stores may still own files; do not treat them as empty.
    return;
  }
  await flushThreadOutbox();

  const allFilesReferenced = [...candidates].every(isComposerAttachmentFileReferenced);
  const allUploadsReferenced = [...uploadCandidates].every(([environmentId, attachmentIds]) =>
    [...attachmentIds].every((attachmentId) =>
      isComposerAttachmentUploadReferenced(environmentId, attachmentId),
    ),
  );
  if (allFilesReferenced && allUploadsReferenced) {
    return;
  }

  let incomingShareFileUris: ReadonlySet<string>;
  try {
    const { loadIncomingShareDrafts } = await import("../features/sharing/incoming-share-storage");
    const incomingShares = await loadIncomingShareDrafts({ strict: true });
    incomingShareFileUris = new Set(
      incomingShares.flatMap((share) =>
        share.attachments.flatMap((attachment) =>
          attachment.fileUri !== undefined
            ? [composerAttachmentFileReferenceKey(attachment.fileUri)]
            : [],
        ),
      ),
    );
  } catch (error) {
    console.warn("[composer-attachments] could not verify incoming share ownership", error);
    return;
  }

  const { removePersistedComposerAttachmentFile } = await import("../lib/composerImages");
  for (const fileUri of candidates) {
    // Re-check immediately before deletion; restores or edits can acquire ownership after scanning.
    if (
      isComposerAttachmentFileReferenced(fileUri) ||
      incomingShareFileUris.has(composerAttachmentFileReferenceKey(fileUri))
    ) {
      continue;
    }
    await removePersistedComposerAttachmentFile(fileUri);
  }

  if (uploadCandidates.size > 0) {
    const { releasePendingAttachmentUploads } = await import("../lib/attachmentUpload");
    for (const [environmentId, attachmentIds] of uploadCandidates) {
      for (const attachmentId of attachmentIds) {
        if (isComposerAttachmentUploadReferenced(environmentId, attachmentId)) {
          continue;
        }
        try {
          await releasePendingAttachmentUploads(environmentId, [attachmentId]);
        } catch (error) {
          // The server expires pending uploads; local discard must survive disconnection or deletion failure.
          console.warn("[composer-attachments] could not remove pending upload", {
            environmentId,
            attachmentId,
            error,
          });
        }
      }
    }
  }
}

export function scheduleUnusedComposerAttachmentCleanup(
  attachments: ReadonlyArray<ComposerAttachmentOwnership>,
): void {
  if (
    !attachments.some(
      (attachment) =>
        attachment.fileUri !== undefined || attachment.uploadedAttachmentId !== undefined,
    )
  ) {
    return;
  }
  void releaseUnusedComposerAttachmentFiles(attachments).catch((error) => {
    console.warn("[composer-attachments] could not remove unused files", error);
  });
}

registerComposerAttachmentUnusedHandler((attachment) => {
  scheduleUnusedComposerAttachmentCleanup([attachment]);
});

export function schedulePersistComposerState(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    // Enqueue before awaiting hydration so flushComposerDrafts cannot drain ahead of this write.
    void persistenceQueue.run(async () => {
      try {
        await waitForComposerDraftsLoaded();
        await writePersistedComposerState(
          appAtomRegistry.get(composerDraftsAtom),
          appAtomRegistry.get(stickyComposerModelSelectionAtom),
        );
        persistRetryNeeded = false;
        reportDraftSave(true);
      } catch (error) {
        // Failed debounces leave no timer; final flush must retry after reading persisted ownership.
        persistRetryNeeded = true;
        console.warn("[composer-drafts] failed to persist drafts", error);
        reportDraftSave(false);
      }
    });
  }, PERSIST_DEBOUNCE_MS);
}

export function ensureComposerDraftsLoaded(): void {
  if (loadPromise !== null) {
    return;
  }
  const loading = loadPersistedComposerState().then((persisted) => {
    appAtomRegistry.set(composerCloudDraftsAtom, persisted.cloudDrafts);
    const edits = preLoadDraftEdits.snapshot();
    const droppedUnreadable: UnreadableSavedDraft[] = [];
    const keptUnreadable: UnreadableSavedDraft[] = [];
    for (const entry of persisted.unreadableDrafts) {
      if (edits.get(entry.key)?.cleared) {
        droppedUnreadable.push(entry);
      } else {
        keptUnreadable.push(entry);
      }
    }
    unreadableDrafts = keptUnreadable;
    if (unreadableDrafts.length > 0) {
      console.warn("[composer-drafts] kept drafts this build cannot read", unreadableDrafts.length);
    }
    let shouldPersist = droppedUnreadable.length > 0;
    const droppedAttachments: ComposerAttachmentOwnership[] = droppedUnreadable.flatMap(
      ({ draft }) => unreadableOwnership(draft).attachments,
    );
    if (Object.keys(persisted.drafts).length > 0) {
      const current = appAtomRegistry.get(composerDraftsAtom);
      const merged = reconcileHydratedDrafts({
        saved: persisted.drafts,
        current,
        edits,
        emptyDraft: EMPTY_DRAFT,
        mergeFields: {
          text: (savedText, currentText) => mergeComposerDraftText(savedText, currentText),
          context: (savedContext, currentContext, { saved, current: live }) =>
            mergeReferencedComposerContext(
              mergeComposerDraftText(saved.text, live.text),
              savedContext,
              currentContext,
            ),
          attachments: (savedAttachments, currentAttachments) =>
            mergeSavedDraftAttachments(currentAttachments, savedAttachments),
        },
        finalize: (draft, { saved, current: live, edits: draftEdits }) => {
          // Document files render only as inline chips; restore chips for saved documents kept
          // alongside text edited before hydration completed.
          const next =
            draftEdits !== undefined &&
            draftEdits.fields.get("attachments") !== "replace" &&
            draftEdits.fields.get("text") === "replace" &&
            saved.attachments.length > 0
              ? restoreMissingComposerFileReferences(
                  draft,
                  saved.attachments.filter(
                    (savedAttachment) =>
                      !(live?.attachments ?? []).some(
                        (liveAttachment) => liveAttachment.id === savedAttachment.id,
                      ),
                  ),
                )
              : draft;
          return isEmptyDraft(next) && next.project === undefined ? undefined : next;
        },
      });
      const mergedFileKeys = new Set(
        Object.values(merged).flatMap((draft) =>
          draft.attachments.flatMap((attachment) =>
            attachment.fileUri !== undefined
              ? [composerAttachmentFileReferenceKey(attachment.fileUri)]
              : [],
          ),
        ),
      );
      const mergedUploadKeys = new Set(
        Object.values(merged).flatMap((draft) =>
          draft.attachments.flatMap((attachment) =>
            attachment.uploadEnvironmentId !== undefined &&
            attachment.uploadedAttachmentId !== undefined
              ? [
                  composerAttachmentUploadKey(
                    attachment.uploadEnvironmentId,
                    attachment.uploadedAttachmentId,
                  ),
                ]
              : [],
          ),
        ),
      );
      for (const [key, savedDraft] of Object.entries(persisted.drafts)) {
        if (!edits.has(key)) continue;
        shouldPersist = true;
        for (const attachment of savedDraft.attachments) {
          const unreferencedFile =
            attachment.fileUri !== undefined &&
            !mergedFileKeys.has(composerAttachmentFileReferenceKey(attachment.fileUri));
          const unreferencedUpload =
            attachment.uploadEnvironmentId !== undefined &&
            attachment.uploadedAttachmentId !== undefined &&
            !mergedUploadKeys.has(
              composerAttachmentUploadKey(
                attachment.uploadEnvironmentId,
                attachment.uploadedAttachmentId,
              ),
            );
          if (unreferencedFile || unreferencedUpload) {
            droppedAttachments.push(attachment);
          }
        }
      }
      appAtomRegistry.set(composerDraftsAtom, merged);
    }
    if (
      persisted.stickyModelSelection !== null &&
      appAtomRegistry.get(stickyComposerModelSelectionAtom) === null
    ) {
      appAtomRegistry.set(stickyComposerModelSelectionAtom, persisted.stickyModelSelection);
    }
    if (Object.keys(persisted.modelOptionMemory).length > 0) {
      const current = appAtomRegistry.get(modelOptionMemoryAtom);
      appAtomRegistry.set(modelOptionMemoryAtom, {
        ...persisted.modelOptionMemory,
        ...Object.fromEntries(
          Object.entries(current).map(([instanceId, models]) => [
            instanceId,
            { ...persisted.modelOptionMemory[instanceId], ...models },
          ]),
        ),
      });
    }
    appAtomRegistry.set(composerDraftsLoadedAtom, true);
    preLoadDraftEdits.reset();
    if (pendingDraftMoves.length > 0) {
      const moves = pendingDraftMoves;
      pendingDraftMoves = [];
      for (const [from, to] of moves) {
        moveComposerDraftContent(from, to);
      }
    }
    if (shouldPersist) {
      schedulePersistComposerState();
    }
    if (droppedAttachments.length > 0) {
      scheduleUnusedComposerAttachmentCleanup(droppedAttachments);
    }
  });
  loadPromise = loading;
  void loading.catch((cause) => {
    if (loadPromise === loading) loadPromise = null;
    console.warn(
      "[composer-drafts] failed to hydrate drafts",
      isComposerDraftPersistenceError(cause)
        ? cause
        : new ComposerDraftPersistenceError({
            operation: "hydrate",
            directory: COMPOSER_DRAFTS_DIRECTORY,
            fileName: COMPOSER_DRAFTS_FILE,
            cause,
          }),
    );
  });
}

export async function waitForComposerDraftsLoaded(): Promise<void> {
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }
}

export async function getComposerCloudAccountId(): Promise<string | null> {
  await waitForComposerDraftsLoaded();
  return appAtomRegistry.get(composerCloudDraftsAtom).accountId;
}

export async function archiveCloudComposerDrafts(
  accountId: string | null,
  environmentIds: ReadonlySet<EnvironmentId>,
  knownEnvironmentIds: Iterable<EnvironmentId>,
): Promise<void> {
  await waitForComposerDraftsLoaded();
  if (!(await threadOutboxManager.load()))
    throw new Error((await getMessages())(msg("Could not preserve queued messages.")));
  await flushThreadOutbox();
  const cloud = appAtomRegistry.get(composerCloudDraftsAtom);
  const owner = accountId ?? cloud.accountId;
  if (owner === null) return;
  const queued = Object.values(
    appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
  ).flat();
  const current = appAtomRegistry.get(composerDraftsAtom);
  const remaining = { ...current };
  const savedDrafts = { ...cloud.signedOut[owner]?.drafts };
  for (const [key, draft] of Object.entries(current)) {
    const environmentId = composerDraftEnvironmentId(key, knownEnvironmentIds, queued, draft);
    if (environmentId !== null && environmentIds.has(environmentId)) {
      savedDrafts[key] = draft;
      delete remaining[key];
    }
  }
  const archivedUnreadable = unreadableDrafts.filter(({ key, draft }) => {
    const environmentId = composerDraftEnvironmentId(
      key,
      knownEnvironmentIds,
      queued,
      unreadableOwnership(draft),
    );
    return environmentId !== null && environmentIds.has(environmentId);
  });
  const savedMessages = new Map(
    (cloud.signedOut[owner]?.queuedMessages ?? []).map((message) => [message.messageId, message]),
  );
  for (const message of queued) {
    if (environmentIds.has(message.environmentId)) savedMessages.set(message.messageId, message);
  }
  unreadableDrafts = unreadableDrafts.filter((entry) => !archivedUnreadable.includes(entry));
  appAtomRegistry.set(composerDraftsAtom, remaining);
  appAtomRegistry.set(composerCloudDraftsAtom, {
    // Retain the owner through removal so cold-start cleanup can retry before another account activates.
    accountId: owner,
    signedOut: {
      ...cloud.signedOut,
      [owner]: {
        ...cloud.signedOut[owner],
        drafts: savedDrafts,
        queuedMessages: [...savedMessages.values()],
        unreadableDrafts: [
          ...(cloud.signedOut[owner]?.unreadableDrafts ?? []),
          ...archivedUnreadable,
        ],
      },
    },
  });
  schedulePersistComposerState();
  await flushComposerDrafts();
}

function sameDraftAttachmentIds(
  left: ReadonlyArray<DraftComposerAttachment>,
  right: ReadonlyArray<DraftComposerAttachment>,
): boolean {
  return (
    left.length === right.length &&
    left.every((attachment, index) => attachment.id === right[index]?.id)
  );
}

/** An in-flight delivery can finish after sign-out took its snapshot. */
export async function removeDeliveredCloudQueuedMessage(
  message: QueuedThreadMessage,
): Promise<void> {
  await waitForComposerDraftsLoaded();
  const cloud = appAtomRegistry.get(composerCloudDraftsAtom);
  const signedOut = { ...cloud.signedOut };
  let changed = false;
  for (const [accountId, saved] of Object.entries(signedOut)) {
    const archived = saved.queuedMessages.find(
      (candidate) =>
        candidate.environmentId === message.environmentId &&
        candidate.messageId === message.messageId,
    );
    if (
      !archived ||
      archived.commandId !== message.commandId ||
      archived.threadId !== message.threadId ||
      archived.text !== message.text ||
      !sameDraftAttachmentIds(archived.attachments, message.attachments)
    )
      continue;
    if (
      JSON.stringify([
        archived.modelSelection,
        archived.runtimeMode,
        archived.interactionMode,
        archived.creation,
      ]) !==
      JSON.stringify([
        message.modelSelection,
        message.runtimeMode,
        message.interactionMode,
        message.creation,
      ])
    )
      continue;
    const editorKey = `pending-task:${message.messageId}`;
    const editor = saved.drafts[editorKey];
    if (
      editor &&
      (editor.text !== message.text ||
        !sameDraftAttachmentIds(editor.attachments, message.attachments) ||
        (editor.modelSelection !== undefined &&
          JSON.stringify(editor.modelSelection) !== JSON.stringify(message.modelSelection)) ||
        (editor.runtimeMode !== undefined && editor.runtimeMode !== message.runtimeMode) ||
        (editor.interactionMode !== undefined &&
          editor.interactionMode !== message.interactionMode) ||
        (editor.workspaceSelection !== undefined &&
          (editor.workspaceSelection.mode !== message.creation?.workspaceMode ||
            editor.workspaceSelection.branch !== message.creation?.branch ||
            editor.workspaceSelection.worktreePath !== message.creation?.worktreePath ||
            editor.workspaceSelection.pullRequestReference !==
              message.creation?.pullRequestReference ||
            (editor.workspaceSelection.startFromOrigin ?? false) !==
              (message.creation?.startFromOrigin ?? false) ||
            JSON.stringify(editor.workspaceSelection.repositories) !==
              JSON.stringify(message.creation?.repositories))))
    )
      continue;
    const drafts = { ...saved.drafts };
    delete drafts[editorKey];
    signedOut[accountId] = {
      ...saved,
      drafts,
      queuedMessages: saved.queuedMessages.filter((candidate) => candidate !== archived),
    };
    changed = true;
  }
  if (!changed) return;
  appAtomRegistry.set(composerCloudDraftsAtom, { ...cloud, signedOut });
  schedulePersistComposerState();
  try {
    await flushComposerDrafts();
  } catch (error) {
    // Keep archive updates pending after failure; live outbox removal can still require a later successful flush.
    schedulePersistComposerState();
    throw error;
  }
}

export async function restoreCloudComposerDrafts(accountId: string): Promise<void> {
  await waitForComposerDraftsLoaded();
  const cloud = appAtomRegistry.get(composerCloudDraftsAtom);
  const saved = cloud.signedOut[accountId];
  if (saved) {
    if (!(await threadOutboxManager.load()))
      throw new Error((await getMessages())(msg("Could not restore queued messages.")));
    for (const message of saved.queuedMessages) {
      const alreadyQueued = Object.values(
        appAtomRegistry.get(threadOutboxManager.queuedMessagesByThreadKeyAtom),
      )
        .flat()
        .some((current) => current.messageId === message.messageId);
      if (!alreadyQueued) await threadOutboxManager.enqueue(message);
    }
    updateComposerDrafts((current) => {
      const restored = { ...current };
      for (const [key, draft] of Object.entries(saved.drafts)) {
        const existing = current[key];
        restored[key] = existing ? mergeSavedComposerDraft(existing, draft) : draft;
      }
      return restored;
    });
  }
  const signedOut = { ...cloud.signedOut };
  delete signedOut[accountId];
  if (saved?.unreadableDrafts?.length) {
    unreadableDrafts = [...unreadableDrafts, ...saved.unreadableDrafts];
  }
  // The outbox cannot hold these, so they stay with their account until a build can read them.
  if (saved?.unreadableQueuedMessages?.length) {
    signedOut[accountId] = {
      drafts: {},
      queuedMessages: [],
      unreadableQueuedMessages: saved.unreadableQueuedMessages,
    };
  }
  appAtomRegistry.set(composerCloudDraftsAtom, { accountId, signedOut });
  schedulePersistComposerState();
  await flushComposerDrafts();
}

function updateComposerDrafts(
  update: (current: Record<string, ComposerDraft>) => Record<string, ComposerDraft>,
): void {
  const current = appAtomRegistry.get(composerDraftsAtom);
  const next = update(current);
  if (next === current) {
    return;
  }
  appAtomRegistry.set(composerDraftsAtom, next);
  schedulePersistComposerState();
}

export function setStickyComposerModelSelection(modelSelection: ModelSelection): void {
  appAtomRegistry.set(stickyComposerModelSelectionAtom, modelSelection);
  schedulePersistComposerState();
}

export function setComposerDraftText(draftKey: string, value: string): void {
  let removed: ReadonlyArray<DraftComposerAttachment> = [];
  updateComposerDrafts((current) => {
    const existing = normalizeDraft(current[draftKey]);
    if (existing.text !== value) {
      recordPreLoadDraftEdits(draftKey, ["text", "context"]);
    }
    const context = referencedComposerContext(value, existing.context);
    const draft = withReferencedContextFiles(existing, value, context);
    removed = existing.attachments.filter((attachment) => !draft.attachments.includes(attachment));
    return withComposerDraft(current, draftKey, draft);
  });
  scheduleUnusedComposerAttachmentCleanup(removed);
}

export function insertComposerCitation(draftKey: string, citation: AssistantCitation) {
  const target = captureComposerDraftInsertion(draftKey);
  const value = `${leadingBoundary(target.text, target.start)}${serializeAssistantCitation(citation)} `;
  const text = target.text.slice(0, target.start) + value + target.text.slice(target.end);
  if (!assistantCitationDraftWithinLimit(text)) return false;
  insertComposerDraftText(draftKey, value, target);
  return true;
}

export function insertComposerDraftText(
  draftKey: string,
  value: string,
  target: ComposerDraftInsertion,
): void {
  const draft = getComposerDraftSnapshot(draftKey);
  const { start, end } = contextInsertionRange(draftKey, draft, target);
  const text = draft.text.slice(0, start) + value + draft.text.slice(end);
  const caret = caretAfterInsertion(draftKey, draft.text, { start, end }, value.length);
  setComposerDraftText(draftKey, text);
  rememberComposerDraftSelection(draftKey, text, caret);
}

export function appendComposerDraftText(draftKey: string, value: string): void {
  if (value.length === 0) {
    return;
  }
  recordPreLoadDraftEdits(draftKey, [["text", "merge"]]);
  updateComposerDrafts((current) => {
    const existing = normalizeDraft(current[draftKey]);
    return {
      ...current,
      [draftKey]: {
        ...existing,
        text: `${existing.text}${value}`,
      },
    };
  });
}

// Pasted images all share one name, so an image's bytes decide whether it is a repeat.
function isSameAttachment(a: DraftComposerAttachment, b: DraftComposerAttachment): boolean {
  if (a.mimeType !== b.mimeType || a.sizeBytes !== b.sizeBytes || a.name !== b.name) return false;
  if (a.type !== "image" || b.type !== "image") return true;
  if (a.contentDigest !== undefined && b.contentDigest !== undefined) {
    return a.contentDigest === b.contentDigest;
  }
  return a.dataUrl === b.dataUrl && a.fileUri === b.fileUri;
}

/**
 * Restore puts back attachments after failed sends, so it skips the duplicate check and the caps.
 * Returns how many attachments the caps rejected.
 */
export function appendComposerDraftAttachments(
  draftKey: string,
  incoming: ReadonlyArray<DraftComposerAttachment>,
  options?: {
    readonly restore?: boolean;
    /** Skips the caps but not the duplicate check; the send guards then ask the user to trim. */
    readonly uncapped?: boolean;
    readonly appendReference?: boolean;
    readonly skipImageReferencesWithoutText?: boolean;
    readonly insertion?: ComposerDraftInsertion;
    readonly maxAttachments?: number | ((retained: ComposerDraft) => number);
    /** Leaves the draft unchanged unless every attachment is accepted. */
    readonly allOrNothing?: boolean;
    /** The work that prepared them, when it took time: keeps them in the order they were added. */
    readonly addition?: AttachmentAddition;
  },
): number {
  if (incoming.length === 0) {
    return 0;
  }
  let rejected: ReadonlyArray<DraftComposerAttachment> = [];
  let removed: ReadonlyArray<DraftComposerAttachment> = [];
  let duplicates: ReadonlyArray<DraftComposerAttachment> = [];
  updateComposerDrafts((current) => {
    const existing = normalizeDraft(current[draftKey]);
    const skipImageReferences =
      options?.skipImageReferencesWithoutText === true &&
      replaceComposerContextReferences(existing.text, () => "").trim().length === 0;
    const needsReference = (attachment: DraftComposerAttachment) =>
      options?.appendReference === true &&
      voiceMessageDuration(attachment) === null &&
      !(skipImageReferences && isImageDraftAttachment(attachment));
    const plan = (retained: ComposerDraft, allowReferences: boolean) => {
      const seen = [...retained.attachments];
      const unique = options?.restore
        ? incoming
        : incoming.filter((attachment) => {
            if (seen.some((other) => isSameAttachment(other, attachment))) return false;
            seen.push(attachment);
            return true;
          });
      if (options?.restore || options?.uncapped) {
        return { unique, accepted: unique };
      }
      const limit = options?.maxAttachments ?? PROVIDER_SEND_TURN_MAX_ATTACHMENTS;
      let slots = Math.max(
        0,
        Math.min(
          PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
          typeof limit === "number" ? limit : limit(retained),
        ) - retained.attachments.length,
      );
      let contextSlots = allowReferences
        ? Math.max(0, COMPOSER_CONTEXT_MAX_RECORDS - (retained.context?.records.length ?? 0))
        : 0;
      const accepted: DraftComposerAttachment[] = [];
      for (const attachment of unique) {
        if (slots === 0) break;
        if (needsReference(attachment)) {
          if (contextSlots === 0) continue;
          contextSlots -= 1;
        }
        slots -= 1;
        accepted.push(attachment);
      }
      return { unique, accepted };
    };
    let planned = incoming.some(needsReference)
      ? plan(draftWithoutInsertionSelection(draftKey, existing, options?.insertion), true)
      : undefined;
    if (!planned?.accepted.some(needsReference)) {
      planned = plan(existing, false);
    }
    const { unique: attachments, accepted } = planned;
    duplicates = incoming.filter((attachment) => !attachments.includes(attachment));
    rejected = attachments.filter((attachment) => !accepted.includes(attachment));
    if (accepted.length === 0 || (options?.allOrNothing && rejected.length > 0)) {
      return current;
    }
    let draft = {
      ...existing,
      attachments: insertInAddedOrder(existing.attachments, accepted, options?.addition),
    };
    const referenced = accepted.filter(needsReference);
    if (referenced.length > 0) {
      const records = referenced.map((attachment) => attachmentContextRecord(attachment));
      const inserted = draftWithInsertedContext(
        draftKey,
        draft,
        {
          text: records.map(formatComposerContextReference).join(" "),
          context: { version: 1, records },
        },
        options?.insertion,
        options?.restore || options?.uncapped ? Infinity : COMPOSER_CONTEXT_MAX_RECORDS,
      );
      if (!inserted) {
        rejected = attachments;
        return current;
      }
      draft = { ...inserted, attachments: [...inserted.attachments] };
      removed = existing.attachments.filter(
        (attachment) => !draft.attachments.includes(attachment),
      );
    }
    recordPreLoadDraftEdits(draftKey, [
      ["attachments", "merge"],
      ...(referenced.length > 0
        ? ([
            ["text", "merge"],
            ["context", "merge"],
          ] as const)
        : []),
    ]);
    return {
      ...current,
      [draftKey]: draft,
    };
  });
  scheduleUnusedComposerAttachmentCleanup([...rejected, ...removed, ...duplicates]);
  return rejected.length;
}

export function replaceComposerDraftAttachments(
  draftKey: string,
  attachments: ReadonlyArray<DraftComposerAttachment>,
): void {
  const previousAttachments = getComposerDraftSnapshot(draftKey).attachments;
  const retainedIds = new Set(attachments.map((attachment) => attachment.id));
  updateComposerDrafts((current) => {
    const existing = normalizeDraft(current[draftKey]);
    const droppedContextIds = new Set(
      existing.context?.records
        .filter((record) => "attachmentId" in record && !retainedIds.has(record.attachmentId))
        .map((record) => record.contextId),
    );
    const text = replaceComposerContextReferences(existing.text, (ref) =>
      droppedContextIds.has(ref.contextId) ? "" : ref.source,
    );
    const context = referencedComposerContext(text, existing.context);
    recordPreLoadDraftEdits(draftKey, [
      ["attachments", "merge"],
      ...(text !== existing.text || context !== existing.context
        ? ([
            ["text", "merge"],
            ["context", "merge"],
          ] as const)
        : []),
    ]);
    const draft = {
      ...existing,
      text,
      context,
      attachments,
    };
    return withComposerDraft(current, draftKey, draft);
  });
  scheduleUnusedComposerAttachmentCleanup(
    previousAttachments.filter((attachment) => !retainedIds.has(attachment.id)),
  );
}

export function removeComposerDraftAttachment(draftKey: string, imageId: string): void {
  const previousAttachments = getComposerDraftSnapshot(draftKey).attachments;
  updateComposerDrafts((current) => {
    const existing = normalizeDraft(current[draftKey]);
    const removedIds = new Set(
      existing.context?.records
        .filter((record) => "attachmentId" in record && record.attachmentId === imageId)
        .map((record) => record.contextId),
    );
    const text = replaceComposerContextReferences(existing.text, (ref) =>
      removedIds.has(ref.contextId) ? "" : ref.source,
    );
    const context = referencedComposerContext(text, existing.context);
    recordPreLoadDraftEdits(draftKey, [
      ["attachments", "merge"],
      ...(text !== existing.text || context !== existing.context
        ? ([
            ["text", "merge"],
            ["context", "merge"],
          ] as const)
        : []),
    ]);
    const draft = {
      ...existing,
      text,
      context,
      attachments: existing.attachments.filter((image) => image.id !== imageId),
    };
    return withComposerDraft(current, draftKey, draft);
  });
  scheduleUnusedComposerAttachmentCleanup(
    previousAttachments.filter((attachment) => attachment.id === imageId),
  );
}

export function setComposerDraftAttachmentUpload(
  draftKey: string,
  attachment: DraftComposerAttachment,
): boolean {
  let previous: DraftComposerAttachment | undefined;
  updateComposerDrafts((current) => {
    const draft = current[draftKey];
    previous = draft?.attachments.find((candidate) => candidate.id === attachment.id);
    if (!draft || !previous) return current;
    if (
      previous.uploadedAttachmentId === attachment.uploadedAttachmentId &&
      previous.uploadEnvironmentId === attachment.uploadEnvironmentId
    )
      return current;
    return {
      ...current,
      [draftKey]: {
        ...draft,
        attachments: draft.attachments.map((candidate) =>
          candidate.id === attachment.id
            ? {
                ...candidate,
                uploadedAttachmentId: attachment.uploadedAttachmentId,
                uploadEnvironmentId: attachment.uploadEnvironmentId,
              }
            : candidate,
        ),
      },
    };
  });
  if (previous) scheduleUnusedComposerAttachmentCleanup([previous]);
  return previous !== undefined;
}

export function updateComposerDraftSettings(
  draftKey: string,
  settings: Partial<ComposerDraftSettingsUpdate>,
): void {
  recordPreLoadDraftEdits(
    draftKey,
    Object.keys(settings) as Array<keyof ComposerDraftSettingsUpdate>,
  );
  updateComposerDrafts((current) => {
    const draft = {
      ...normalizeDraft(current[draftKey]),
      ...settings,
    };
    return withComposerDraft(current, draftKey, draft);
  });
}

/** Lets the thread's model show again once the server accepted this exact pick. */
export function releaseComposerDraftModelSelection(
  draftKey: string,
  modelSelection: ModelSelection,
): void {
  updateComposerDrafts((current) => {
    const existing = current[draftKey];
    // A newer pick, even of the same model, is still waiting for its own reply.
    if (existing?.modelSelection !== modelSelection) return current;
    recordPreLoadDraftEdits(draftKey, ["modelSelection"]);
    const { modelSelection: _modelSelection, ...draft } = existing;
    return withComposerDraft(current, draftKey, draft);
  });
}

export function setFreshSessionPending(draftKey: string, pending: boolean): void {
  if ((getComposerDraftSnapshot(draftKey).freshContext === true) === pending) return;
  updateComposerDraftSettings(draftKey, { freshContext: pending ? true : undefined });
}

export function isFreshSessionPending(draftKey: string): boolean {
  return getComposerDraftSnapshot(draftKey).freshContext === true;
}

export function subscribeComposerDraftModelReconciliation(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadRefsAtom: Atom.Atom<ReadonlyArray<ScopedThreadRef>>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly shellStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<EnvironmentShellState, unknown>>;
  readonly pendingThreadIdsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlySet<ThreadId>>;
}): () => void {
  const draftsAtom = Atom.make(appAtomRegistry.get(composerDraftsAtom));
  const unsubscribeDrafts = appAtomRegistry.subscribe(composerDraftsAtom, (drafts) =>
    input.registry.set(draftsAtom, drafts),
  );
  const threadKeysAtom = Atom.map(input.threadRefsAtom, lazyScopedThreadKeySet);
  const matchesAtom = Atom.make((get) => {
    const threadKeys = get(threadKeysAtom);
    const matches: Array<readonly [string, ComposerDraft]> = [];
    for (const [key, draft] of Object.entries(get(draftsAtom))) {
      if (!draft.modelSelection || isNewTaskDraftKey(key) || isQueuedEditDraftKey(key)) continue;
      const ref = parseScopedThreadKey(key);
      if (!ref || !threadKeys.has(key)) continue;
      const thread = get(input.threadShellAtom(ref));
      if (!thread || !draftModelPickMatchesThread(draft.modelSelection, thread.modelSelection))
        continue;
      // The pick can match an old model while an earlier pick in flight still replaces it.
      if (get(input.pendingThreadIdsAtom(ref.environmentId)).has(ref.threadId)) continue;
      // Status and selection must come from the same emission; derived atoms can update apart.
      const shell = AsyncResult.getOrElse(get(input.shellStateAtom(ref.environmentId)), () => null);
      if (shell?.status !== "live") continue;
      const authoritativeThread = Option.getOrNull(shell.snapshot)?.threads.find(
        (candidate) => candidate.id === ref.threadId,
      );
      if (
        authoritativeThread &&
        draftModelPickMatchesThread(draft.modelSelection, authoritativeThread.modelSelection)
      ) {
        matches.push([key, draft]);
      }
    }
    return matches;
  });
  const unsubscribeMatches = input.registry.subscribe(
    matchesAtom,
    (matches) => {
      if (matches.length === 0) return;
      updateComposerDrafts((current) => {
        let next = current;
        for (const [key, matchedDraft] of matches) {
          if (next[key] !== matchedDraft) continue;
          recordPreLoadDraftEdits(key, ["modelSelection"]);
          const { modelSelection: _modelSelection, ...draft } = matchedDraft;
          next = withComposerDraft(next, key, draft);
        }
        return next;
      });
    },
    { immediate: true },
  );
  return () => {
    unsubscribeMatches();
    unsubscribeDrafts();
  };
}

/** Drafts holding something the user wrote, which a thread's move takes along. */
export const unsentComposerDraftKeysAtom = Atom.make((get) => {
  if (!get(composerDraftsLoadedAtom)) return [];
  const keys = new Set(get(composerAttachmentImportKeysAtom));
  for (const [key, draft] of Object.entries(get(composerDraftsAtom))) {
    if (draft.text.length > 0 || draft.attachments.length > 0) keys.add(key);
  }
  return [...keys];
});

/**
 * Moves `from`'s unsent text, attachments and context to `to`, unless `to` has its own. An
 * attachment uploaded to `from`'s machine uploads again when sent from `to`.
 */
export function moveComposerDraftContent(from: string, to: string): void {
  if (!appAtomRegistry.get(composerDraftsLoadedAtom)) {
    pendingDraftMoves.push([from, to]);
    ensureComposerDraftsLoaded();
    return;
  }
  const existing = getComposerDraftSnapshot(to);
  if (
    existing.text.length > 0 ||
    existing.attachments.length > 0 ||
    hasComposerAttachmentImports(to)
  ) {
    return;
  }
  // First: each write below re-runs the thread-move subscription, which would start this move again
  // for as long as `from` had imports and `to` had nothing.
  moveComposerAttachmentImports(from, to);
  updateComposerDrafts((current) => {
    const source = current[from];
    const destination = normalizeDraft(current[to]);
    if (!source) return current;
    const moved = withComposerDraft(current, to, {
      ...destination,
      text: source.text,
      attachments: source.attachments,
      ...(source.context === undefined ? {} : { context: source.context }),
    });
    return clearComposerDraftContentState(moved, from);
  });
}

export function clearComposerDraftContentState(
  current: Record<string, ComposerDraft>,
  draftKey: string,
  options?: {
    readonly clearModelSelection?: boolean;
    readonly clearWorkspaceSelection?: boolean;
  },
): Record<string, ComposerDraft> {
  const existing = current[draftKey];
  if (!existing) {
    return current;
  }
  const {
    importedShareIds: _importedShareIds,
    context: _context,
    modelSelection,
    workspaceSelection,
    project: _project,
    group: _group,
    ...retained
  } = existing;
  const draft = {
    ...retained,
    ...(options?.clearModelSelection || modelSelection === undefined ? {} : { modelSelection }),
    ...(options?.clearWorkspaceSelection || workspaceSelection === undefined
      ? {}
      : { workspaceSelection }),
    text: "",
    attachments: [],
  };
  if (isEmptyDraft(draft)) {
    const next = { ...current };
    delete next[draftKey];
    return next;
  }
  return {
    ...current,
    [draftKey]: draft,
  };
}

export function restoreComposerDraftSnapshotState(
  current: Record<string, ComposerDraft>,
  draftKey: string,
  snapshot: ComposerDraft,
): Record<string, ComposerDraft> {
  const next = { ...current };
  if (isEmptyDraft(snapshot)) {
    delete next[draftKey];
  } else {
    next[draftKey] = snapshot;
  }
  return next;
}

function stripAttachmentUploadReference(
  attachment: DraftComposerAttachment,
): DraftComposerAttachment {
  const { uploadedAttachmentId: _id, uploadEnvironmentId: _environmentId, ...rest } = attachment;
  return rest;
}

function mergeComposerDraftText(existing: string, incoming: string): string {
  if (incoming.length === 0) {
    return existing;
  }
  if (existing.length === 0) {
    return incoming;
  }
  if (existing === incoming || existing.endsWith(`\n\n${incoming}`)) {
    return existing;
  }
  return `${existing}\n\n${incoming}`;
}

function mergeReferencedComposerContext(
  text: string,
  first?: OrchestrationMessageContext,
  second?: OrchestrationMessageContext,
) {
  const records = new Map((first?.records ?? []).map((record) => [record.contextId, record]));
  for (const record of second?.records ?? []) records.set(record.contextId, record);
  if (records.size === 0) return undefined;
  return referencedComposerContext(text, { version: 1, records: [...records.values()] });
}

export function mergeComposerDraftContentState(
  current: Record<string, ComposerDraft>,
  draftKey: string,
  content: ComposerDraftContent,
): Record<string, ComposerDraft> {
  const existing = normalizeDraft(current[draftKey]);
  if (content.sourceShareId && existing.importedShareIds?.includes(content.sourceShareId)) {
    return current;
  }
  const attachmentIds = new Set(existing.attachments.map((attachment) => attachment.id));
  const incomingAttachments = content.attachments.filter((attachment) => {
    if (attachmentIds.has(attachment.id)) {
      return false;
    }
    attachmentIds.add(attachment.id);
    return true;
  });
  const attachments = [...existing.attachments, ...incomingAttachments].slice(
    0,
    PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  );
  const text = mergeComposerDraftText(existing.text, content.text);
  const context = mergeReferencedComposerContext(text, existing.context, content.context);
  const importedShareIds = content.sourceShareId
    ? [...(existing.importedShareIds ?? []), content.sourceShareId]
    : existing.importedShareIds;
  if (
    text === existing.text &&
    attachments.length === existing.attachments.length &&
    content.context === undefined &&
    importedShareIds === existing.importedShareIds
  ) {
    return current;
  }
  return {
    ...current,
    // The composer shows documents only as inline chips, so a shared file
    // merged without one would be attached but invisible until sent. Other
    // merges carry their own text, and appending chips to it would defeat
    // mergeComposerDraftText's duplicate check on a retried merge.
    [draftKey]: restoreMissingComposerFileReferences(
      {
        ...existing,
        text,
        attachments,
        context,
        ...(importedShareIds ? { importedShareIds } : {}),
      },
      content.sourceShareId ? attachments.slice(existing.attachments.length) : [],
    ),
  };
}

/** Persists before the share inbox item can be acknowledged. */
export async function mergeComposerDraftContent(
  draftKey: string,
  content: ComposerDraftContent,
): Promise<{ readonly skippedAttachmentCount: number }> {
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const current = appAtomRegistry.get(composerDraftsAtom);
  const next = mergeComposerDraftContentState(current, draftKey, content);
  const currentAttachmentIds = new Set(
    normalizeDraft(current[draftKey]).attachments.map((attachment) => attachment.id),
  );
  const nextAttachmentIds = new Set(
    normalizeDraft(next[draftKey]).attachments.map((attachment) => attachment.id),
  );
  const skippedAttachmentCount = content.attachments.filter(
    (attachment) =>
      !currentAttachmentIds.has(attachment.id) && !nextAttachmentIds.has(attachment.id),
  ).length;
  // Publish content and receipt before awaiting disk; concurrent typing then preserves the receipt in later serialized writes.
  if (next !== current) {
    appAtomRegistry.set(composerDraftsAtom, next);
  }
  await persistenceQueue.run(() =>
    writePersistedComposerState(next, appAtomRegistry.get(stickyComposerModelSelectionAtom)),
  );
  return { skippedAttachmentCount };
}

export function sameComposerDraftState(a: ComposerDraft, b: ComposerDraft): boolean {
  return (
    a.text === b.text &&
    a.attachments === b.attachments &&
    a.context === b.context &&
    a.importedShareIds === b.importedShareIds &&
    a.modelSelection === b.modelSelection &&
    a.runtimeMode === b.runtimeMode &&
    a.interactionMode === b.interactionMode &&
    a.freshContext === b.freshContext &&
    a.workspaceSelection === b.workspaceSelection
  );
}

/** Restore untouched drafts exactly; after concurrent edits, remove only merged text and attachments. */
export function undoComposerDraftMergeState(
  current: Record<string, ComposerDraft>,
  draftKey: string,
  snapshot: ComposerDraft,
  merged: ComposerDraft,
): Record<string, ComposerDraft> {
  const existing = normalizeDraft(current[draftKey]);
  if (sameComposerDraftState(existing, merged)) {
    return restoreComposerDraftSnapshotState(current, draftKey, snapshot);
  }
  const insertedText = merged.text.startsWith(snapshot.text)
    ? merged.text.slice(snapshot.text.length)
    : "";
  const snapshotAttachmentIds = new Set(snapshot.attachments.map((attachment) => attachment.id));
  const insertedAttachmentIds = new Set(
    merged.attachments
      .filter((attachment) => !snapshotAttachmentIds.has(attachment.id))
      .map((attachment) => attachment.id),
  );
  const undoSetting = <
    K extends
      | "modelSelection"
      | "runtimeMode"
      | "interactionMode"
      | "freshContext"
      | "workspaceSelection",
  >(
    key: K,
  ): ComposerDraft[K] => (existing[key] === merged[key] ? snapshot[key] : existing[key]);
  const text =
    insertedText.length > 0 && existing.text.startsWith(merged.text)
      ? snapshot.text + existing.text.slice(merged.text.length)
      : insertedText.length > 0 && existing.text.endsWith(insertedText)
        ? existing.text.slice(0, existing.text.length - insertedText.length)
        : existing.text;
  const draft = {
    ...existing,
    text,
    context: referencedComposerContext(text, existing.context),
    attachments: existing.attachments.filter(
      (attachment) => !insertedAttachmentIds.has(attachment.id),
    ),
    modelSelection: undoSetting("modelSelection"),
    runtimeMode: undoSetting("runtimeMode"),
    interactionMode: undoSetting("interactionMode"),
    freshContext: undoSetting("freshContext"),
    workspaceSelection: undoSetting("workspaceSelection"),
  };
  return withComposerDraft(current, draftKey, draft);
}

export async function undoComposerDraftMerge(
  draftKey: string,
  snapshot: ComposerDraft,
  merged: ComposerDraft,
): Promise<void> {
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  const next = undoComposerDraftMergeState(
    appAtomRegistry.get(composerDraftsAtom),
    draftKey,
    snapshot,
    merged,
  );
  appAtomRegistry.set(composerDraftsAtom, next);
  await persistenceQueue.run(() =>
    writePersistedComposerState(next, appAtomRegistry.get(stickyComposerModelSelectionAtom)),
  );
}

export function clearComposerDraftContent(
  draftKey: string,
  options?: {
    readonly clearModelSelection?: boolean;
    readonly clearWorkspaceSelection?: boolean;
    // Defer sweeping during enqueue; rollback can briefly remove ownership before restoring attachments.
    readonly deferAttachmentCleanup?: boolean;
  },
): void {
  const previousAttachments = getComposerDraftSnapshot(draftKey).attachments;
  markComposerDraftReset(draftKey);
  recordPreLoadClearContent(draftKey, options);
  updateComposerDrafts((current) => clearComposerDraftContentState(current, draftKey, options));
  if (!options?.deferAttachmentCleanup) {
    scheduleUnusedComposerAttachmentCleanup(previousAttachments);
  }
}

export function clearComposerDraft(
  draftKey: string,
  options?: { readonly deferAttachmentCleanup?: boolean },
): void {
  abortComposerDraftOperations(draftKey);
  markComposerDraftReset(draftKey);
  if (!appAtomRegistry.get(composerDraftsLoadedAtom)) {
    preLoadDraftEdits.clearDraft(draftKey);
  }
  const previousAttachments = getComposerDraftSnapshot(draftKey).attachments;
  updateComposerDrafts((current) => {
    if (!current[draftKey]) {
      return current;
    }
    const next = { ...current };
    delete next[draftKey];
    return next;
  });
  if (!options?.deferAttachmentCleanup) {
    scheduleUnusedComposerAttachmentCleanup(previousAttachments);
  }
}

export function removeComposerDraftsForEnvironment(
  drafts: Record<string, ComposerDraft>,
  environmentId: EnvironmentId,
): Record<string, ComposerDraft> {
  const environmentPrefix = `${environmentId}:`;
  return Object.fromEntries(
    Object.entries(drafts).filter(
      ([draftKey, draft]) =>
        !draftKey.startsWith(environmentPrefix) && draft.project?.environmentId !== environmentId,
    ),
  );
}

export function createNewTaskDraft(
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  group?: ThreadGroup,
): string {
  const draftKey = newTaskDraftKey(newDraftId());
  const stamp: ComposerDraftProject = {
    environmentId: project.environmentId,
    projectId: project.projectId,
    createdAt: new Date().toISOString(),
  };
  updateComposerDrafts((current) => ({
    ...current,
    [draftKey]: { ...EMPTY_DRAFT, project: stamp, ...(group ? { group } : {}) },
  }));
  return draftKey;
}

/** The branch a new worktree starts from, when the draft chose one. */
export function newWorktreeBase(selection: ComposerDraftWorkspaceSelection | undefined) {
  return selection?.mode === "worktree" &&
    selection.worktreePath === null &&
    selection.pullRequestReference === undefined
    ? selection.branch
    : null;
}

/** A saved secret's reference names a file only that machine has. While a save runs, the text does not hold it yet. */
export function isDraftTiedToMachine(draftKey: string): boolean {
  return (
    appAtomRegistry.get(composerContextImportsAtom)[draftKey] === true ||
    pastedSecretReferenceFiles(getComposerDraftSnapshot(draftKey).text).length > 0
  );
}

/** Returns false, leaving the draft as it was, when it is tied to another machine. */
export function retargetNewTaskDraft(
  draftKey: string,
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  options?: { readonly keepPullRequestWorkspace?: boolean; readonly keepWorktreeBase?: boolean },
): boolean {
  const source = getComposerDraftSnapshot(draftKey).project;
  if (
    source !== undefined &&
    source.environmentId !== project.environmentId &&
    isDraftTiedToMachine(draftKey)
  ) {
    return false;
  }
  updateComposerDrafts((current) => {
    const existing = current[draftKey];
    const stamp = existing?.project;
    if (
      stamp !== undefined &&
      stamp.environmentId === project.environmentId &&
      stamp.projectId === project.projectId
    ) {
      return current;
    }
    const { workspaceSelection, ...retained } = normalizeDraft(existing);
    // The PR checkout is recreated on the target machine, so only the old local path is dropped.
    const base = options?.keepWorktreeBase ? newWorktreeBase(workspaceSelection) : null;
    const keptWorkspaceSelection =
      options?.keepPullRequestWorkspace && workspaceSelection?.pullRequestReference !== undefined
        ? { ...workspaceSelection, worktreePath: null }
        : base !== null
          ? // Tracked repositories are paths on the old machine, so only the base goes along.
            {
              mode: "worktree" as const,
              branch: base,
              worktreePath: null,
              ...(workspaceSelection?.startFromOrigin !== undefined
                ? { startFromOrigin: workspaceSelection.startFromOrigin }
                : {}),
            }
          : undefined;
    // Keep bytes across environment moves but drop server-specific upload stamps.
    const attachments = retained.attachments.map((attachment) =>
      attachment.uploadEnvironmentId !== undefined &&
      attachment.uploadEnvironmentId !== project.environmentId
        ? stripAttachmentUploadReference(attachment)
        : attachment,
    );
    recordPreLoadDraftEdits(draftKey, ["project", "workspaceSelection", ["attachments", "merge"]]);
    return {
      ...current,
      [draftKey]: {
        ...retained,
        ...(keptWorkspaceSelection ? { workspaceSelection: keptWorkspaceSelection } : {}),
        attachments,
        project: {
          environmentId: project.environmentId,
          projectId: project.projectId,
          createdAt: stamp?.createdAt ?? new Date().toISOString(),
        },
      },
    };
  });
  return true;
}

/** Retargets a saved draft after loading. Returns false if absent, cancelled or tied to its machine. */
export async function retargetSavedNewTaskDraft(
  draftKey: string,
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
  signal?: AbortSignal,
): Promise<boolean> {
  await waitForComposerDraftsLoaded();
  if (signal?.aborted || appAtomRegistry.get(composerDraftsAtom)[draftKey] === undefined)
    return false;
  return retargetNewTaskDraft(draftKey, project);
}

export function findNewTaskDraftKeys(
  drafts: Readonly<Record<string, ComposerDraft>>,
  project: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId },
): ReadonlyArray<string> {
  return Object.entries(drafts)
    .filter(
      ([key, draft]) =>
        isNewTaskDraftKey(key) &&
        draft.project?.environmentId === project.environmentId &&
        draft.project.projectId === project.projectId,
    )
    .sort(([, left], [, right]) =>
      (right.project?.createdAt ?? "").localeCompare(left.project?.createdAt ?? ""),
    )
    .map(([key]) => key);
}

export async function clearComposerDraftsEnvironment(environmentId: EnvironmentId): Promise<void> {
  ensureComposerDraftsLoaded();
  if (loadPromise !== null) {
    await loadPromise;
  }

  const current = appAtomRegistry.get(composerDraftsAtom);
  const next = removeComposerDraftsForEnvironment(current, environmentId);
  // Keys with no stored draft yet (an empty thread composer) can still have a pick running.
  const environmentPrefix = `${environmentId}:`;
  const removedAttachments = [
    ...Object.entries(current)
      .filter(([draftKey]) => next[draftKey] === undefined)
      .flatMap(([, draft]) => draft.attachments),
    ...dropUnreadableComposerDrafts(
      (draftKey, { project }) =>
        draftKey.startsWith(environmentPrefix) ||
        (project?.environmentId ?? parseLegacyNewTaskDraftKey(draftKey)?.environmentId) ===
          environmentId,
    ),
  ];
  abortComposerDraftOperationsWhere(
    (draftKey) =>
      draftKey.startsWith(environmentPrefix) ||
      (current[draftKey] !== undefined && next[draftKey] === undefined),
  );

  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  appAtomRegistry.set(composerDraftsAtom, next);
  await persistenceQueue.run(() =>
    writePersistedComposerState(next, appAtomRegistry.get(stickyComposerModelSelectionAtom)),
  );
  await releaseUnusedComposerAttachmentFiles(removedAttachments);
}

const composerDraftAtom = Atom.family((draftKey: string) =>
  Atom.make((get) => get(composerDraftsAtom)[draftKey] ?? EMPTY_DRAFT),
);
const EMPTY_DRAFT_ATOM = Atom.make(EMPTY_DRAFT);

type ComposerDraftsByKey = Readonly<Record<string, ComposerDraft>>;
const EMPTY_DRAFTS: ComposerDraftsByKey = {};
function sameDrafts(a: ComposerDraftsByKey, b: ComposerDraftsByKey): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}
export const questionAttachmentDraftsAtom = Atom.family((prefix: string) =>
  Atom.make((get): ComposerDraftsByKey => {
    if (prefix === "") return EMPTY_DRAFTS;
    const matching = Object.entries(get(composerDraftsAtom)).filter(([key]) =>
      key.startsWith(prefix),
    );
    return matching.length === 0 ? EMPTY_DRAFTS : Object.fromEntries(matching);
  }).pipe(Atom.withEquality(sameDrafts)),
);

export const newTaskComposerDraftsAtom = Atom.make((get): ComposerDraftsByKey => {
  const matching = Object.entries(get(composerDraftsAtom)).filter(([key]) =>
    isNewTaskDraftKey(key),
  );
  return matching.length === 0 ? EMPTY_DRAFTS : Object.fromEntries(matching);
}).pipe(Atom.withEquality(sameDrafts));

type ComposerDraftUploadSource = Pick<ComposerDraft, "attachments" | "project">;
type ComposerDraftUploadSources = Readonly<Record<string, ComposerDraftUploadSource>>;
export const composerDraftUploadSourcesAtom = Atom.make((get): ComposerDraftUploadSources =>
  Object.fromEntries(
    Object.entries(get(composerDraftsAtom)).map(([key, draft]) => [
      key,
      { attachments: draft.attachments, project: draft.project },
    ]),
  ),
).pipe(
  Atom.withEquality((a: ComposerDraftUploadSources, b: ComposerDraftUploadSources) => {
    const keys = Object.keys(a);
    return (
      keys.length === Object.keys(b).length &&
      keys.every(
        (key) => a[key]?.attachments === b[key]?.attachments && a[key]?.project === b[key]?.project,
      )
    );
  }),
);

type ComposerDraftSettings = Pick<
  ComposerDraft,
  "modelSelection" | "runtimeMode" | "interactionMode" | "freshContext"
>;
const EMPTY_DRAFT_SETTINGS: ComposerDraftSettings = {};
const composerDraftSettingsAtom = Atom.family((draftKey: string) =>
  Atom.make((get): ComposerDraftSettings => {
    const draft = get(composerDraftAtom(draftKey));
    return {
      modelSelection: draft.modelSelection,
      runtimeMode: draft.runtimeMode,
      interactionMode: draft.interactionMode,
      freshContext: draft.freshContext,
    };
  }).pipe(
    Atom.withEquality(
      (a: ComposerDraftSettings, b: ComposerDraftSettings) =>
        a.modelSelection === b.modelSelection &&
        a.runtimeMode === b.runtimeMode &&
        a.interactionMode === b.interactionMode &&
        a.freshContext === b.freshContext,
    ),
  ),
);
const EMPTY_DRAFT_SETTINGS_ATOM = Atom.make(EMPTY_DRAFT_SETTINGS);

export function useComposerDraftSettings(draftKey: string | null): ComposerDraftSettings {
  const settings = useAtomValue(
    draftKey ? composerDraftSettingsAtom(draftKey) : EMPTY_DRAFT_SETTINGS_ATOM,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts loading persisted composer drafts from native storage on first use
  useEffect(() => {
    ensureComposerDraftsLoaded();
  }, []);
  return settings;
}

export function useComposerDraft(draftKey: string | null): ComposerDraft {
  const draft = useAtomValue(draftKey ? composerDraftAtom(draftKey) : EMPTY_DRAFT_ATOM);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts loading persisted composer drafts from native storage on first use
  useEffect(() => {
    ensureComposerDraftsLoaded();
  }, []);
  return draft;
}

export function useStickyComposerModelSelection(): ModelSelection | null {
  const selection = useAtomValue(stickyComposerModelSelectionAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts loading persisted composer drafts from native storage on first use
  useEffect(() => {
    ensureComposerDraftsLoaded();
  }, []);
  return selection;
}
