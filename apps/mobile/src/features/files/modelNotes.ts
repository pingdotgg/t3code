import {
  formatModelNotes,
  markModelNotesStale,
  modelAnnotationUrl,
  modelNotesFit,
  type ModelCameraView,
  type ModelNote,
} from "@t3tools/client-runtime/model-preview/annotations";
import type { ModelCapture } from "@t3tools/client-runtime/model-preview/scene";
import type {
  ComposerContextRecord,
  ImageContextRecord,
  PreviewAnnotationContextRecord,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
  sanitizeComposerContextLabel,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { msg } from "gt-react-native";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { estimateBase64ByteSize } from "../../lib/base64";
import type { DraftComposerImageAttachment } from "../../lib/composerImages";
import { referencedComposerContext } from "../../lib/composerContext";
import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerDraftSnapshot,
  insertComposerDraftContext,
  updateComposerDraftContext,
  useComposerDraft,
  type ComposerDraft,
  type ComposerDraftModelNotes,
} from "../../state/use-composer-drafts";

/**
 * The pins one composer draft holds for one model file, at the revision they were placed on. The
 * draft persists them beside the annotation that carries their lines, so they outlive a restart.
 */
export type ModelNotesEntry = ComposerDraftModelNotes;

/** Workspace notes follow the path; an attachment's follow its own identity, not its name. */
export const modelNotesFile = (file: {
  readonly path: string | null;
  readonly attachmentKey: string;
}) => file.path ?? `attachment:${file.attachmentKey}`;

const annotationContextId = (annotationId: string) =>
  toKindScopedComposerContextId("preview-annotation", annotationId);

/** The model annotation a context record carries, or null for any other record. */
export function modelAnnotationRecord(
  record: ComposerContextRecord | undefined,
): PreviewAnnotationContextRecord | null {
  return record?.kind === "preview-annotation" &&
    "annotationId" in record &&
    (record.elements?.length ?? 0) === 0 &&
    (record.pageUrl.startsWith("model-attachment:") || record.pageUrl.includes("#view="))
    ? record
    : null;
}

function draftAnnotation(draft: ComposerDraft, annotationId: string) {
  const contextId = annotationContextId(annotationId);
  return modelAnnotationRecord(draft.context?.records.find((r) => r.contextId === contextId));
}

/** The notes a draft holds for this file; null once it sent or dropped their annotation. */
export function draftModelNotes(draft: ComposerDraft, file: string): ModelNotesEntry | null {
  return (
    draft.modelNotes?.find(
      (entry) => entry.file === file && draftAnnotation(draft, entry.annotationId) !== null,
    ) ?? null
  );
}

/** The notes behind one of the draft's annotations, so its lines stay editable. */
export function draftModelNotesByAnnotation(
  draft: ComposerDraft,
  annotationId: string,
): ModelNotesEntry | null {
  return draft.modelNotes?.find((entry) => entry.annotationId === annotationId) ?? null;
}

export function useModelNotes(draftKey: string | null, file: string | null) {
  const draft = useComposerDraft(draftKey);
  return file === null ? null : draftModelNotes(draft, file);
}

/** The draft's entries with `entry` in place, dropping any whose annotation the draft lost. */
function withEntry(draft: ComposerDraft, entry: ModelNotesEntry | null, drop?: string) {
  const kept = (draft.modelNotes ?? []).filter(
    (candidate) =>
      candidate.annotationId !== entry?.annotationId &&
      candidate.annotationId !== drop &&
      draftAnnotation(draft, candidate.annotationId) !== null,
  );
  return entry ? [...kept, entry] : kept;
}

/** The model annotations a draft holds, each with its capture. */
export function draftModelAnnotations(draft: Pick<ComposerDraft, "context" | "attachments">) {
  const records = draft.context?.records ?? [];
  return records.flatMap((candidate) => {
    const record = modelAnnotationRecord(candidate);
    if (!record) return [];
    const image = records.find((other) => other.contextId === record.screenshotContextId);
    const screenshot =
      image && "attachmentId" in image
        ? draft.attachments.find((attachment) => attachment.id === image.attachmentId)
        : undefined;
    return [{ record, screenshot: screenshot?.type === "image" ? screenshot : null }];
  });
}

const PNG_PREFIX = "data:image/png;base64,";

/** A capture's file name, which survives upload, so a sent message can tell it apart. */
const modelCaptureName = (annotationId: string) => `preview-annotation-${annotationId}.png`;

/** The file names of the captures a message's model annotations carry. */
export function modelCaptureNames(
  context: { readonly records: ReadonlyArray<ComposerContextRecord> } | undefined,
) {
  return new Set(
    (context?.records ?? []).flatMap((record) => {
      const annotation = modelAnnotationRecord(record);
      return annotation ? [modelCaptureName(annotation.annotationId)] : [];
    }),
  );
}

function captureAttachment(annotationId: string, capture: ModelCapture) {
  const screenshot: DraftComposerImageAttachment = {
    id: uuidv4(),
    type: "image",
    name: modelCaptureName(annotationId),
    mimeType: "image/png",
    sizeBytes: estimateBase64ByteSize(capture.dataUrl.slice(PNG_PREFIX.length)),
    dataUrl: capture.dataUrl,
    previewUri: capture.dataUrl,
  };
  const record: ImageContextRecord = {
    version: 1,
    kind: "image",
    contextId: toKindScopedComposerContextId("image", screenshot.id),
    label: sanitizeComposerContextLabel(screenshot.name, "image"),
    attachmentId: screenshot.id,
    name: screenshot.name,
    mimeType: screenshot.mimeType,
    sizeBytes: screenshot.sizeBytes,
  };
  return { screenshot, record };
}

function annotationRecord(
  entry: ModelNotesEntry,
  screenshotContextId: PreviewAnnotationContextRecord["screenshotContextId"],
): PreviewAnnotationContextRecord {
  return {
    version: 1,
    kind: "preview-annotation",
    contextId: annotationContextId(entry.annotationId),
    label: sanitizeComposerContextLabel(entry.name, "preview-annotation"),
    annotationId: entry.annotationId,
    pageUrl: modelAnnotationUrl(entry),
    pageTitle: entry.name,
    comment: formatModelNotes(entry.notes),
    targetSummary: "",
    styleChanges: [],
    styleChangeDetails: [],
    ...(screenshotContextId ? { screenshotContextId } : {}),
  };
}

/**
 * Applies `change` to the notes the draft holds now and writes them back with the annotation's
 * lines, keeping its capture. Changes always land on the latest notes, so a capture or another
 * editor finishing in between never undoes them. False when the draft no longer holds them.
 */
export function updateModelNotes(
  draftKey: string,
  annotationId: string,
  change: (entry: ModelNotesEntry) => ModelNotesEntry,
): boolean {
  return updateComposerDraftContext(draftKey, (draft) => {
    const entry = draftModelNotesByAnnotation(draft, annotationId);
    const existing = draftAnnotation(draft, annotationId);
    if (!entry || !existing) return null;
    const next = change(entry);
    if (next === entry) return null;
    const record = annotationRecord(next, existing.screenshotContextId);
    return {
      context: {
        version: 1,
        records: (draft.context?.records ?? []).map((r) =>
          r.contextId === record.contextId ? record : r,
        ),
      },
      attachments: draft.attachments,
      modelNotes: withEntry(draft, next),
    };
  });
}

/**
 * Writes a capture: the image and the camera it was taken from replace the old pair together.
 * A first capture brings `pending`, the notes that waited for it, into the draft. False when the
 * draft has no room, or when the notes were sent or removed while the capture ran.
 */
export function writeModelCapture(
  draftKey: string,
  annotationId: string,
  pending: ModelNotesEntry | null,
  capture: { readonly image: ModelCapture; readonly view: ModelCameraView },
): boolean {
  const draft = getComposerDraftSnapshot(draftKey);
  if (draftAnnotation(draft, annotationId)) {
    return updateComposerDraftContext(draftKey, (latest) => {
      const entry = draftModelNotesByAnnotation(latest, annotationId);
      const existing = draftAnnotation(latest, annotationId);
      if (!entry || !existing) return null;
      const records = latest.context?.records ?? [];
      const previousImage = records.find((r) => r.contextId === existing.screenshotContextId);
      const image = captureAttachment(annotationId, capture.image);
      const next = { ...entry, view: capture.view };
      const record = annotationRecord(next, image.record.contextId);
      return {
        context: {
          version: 1,
          records: [
            ...records
              .filter((r) => r.contextId !== previousImage?.contextId)
              .map((r) => (r.contextId === record.contextId ? record : r)),
            image.record,
          ],
        },
        attachments: [
          ...latest.attachments.filter(
            (attachment) =>
              !previousImage ||
              !("attachmentId" in previousImage) ||
              attachment.id !== previousImage.attachmentId,
          ),
          image.screenshot,
        ],
        modelNotes: withEntry(latest, next),
      };
    });
  }
  if (pending?.annotationId !== annotationId) return false;
  const next = { ...pending, view: capture.view };
  const image = captureAttachment(annotationId, capture.image);
  const record = annotationRecord(next, image.record.contextId);
  const inserted = insertComposerDraftContext(
    draftKey,
    {
      text: formatComposerContextReference(record),
      context: { version: 1, records: [record, image.record] },
      attachments: [image.screenshot],
    },
    { text: draft.text, start: draft.text.length, end: draft.text.length },
  );
  if (!inserted) {
    Dialog.alert(
      m(msg("Could not attach the 3D capture")),
      m(msg("Remove some attachments or context from the draft and try again.")),
    );
    return false;
  }
  updateComposerDraftContext(draftKey, (latest) => ({
    context: latest.context,
    attachments: latest.attachments,
    modelNotes: withEntry(latest, next),
  }));
  return true;
}

/** Takes a model annotation out of the draft with its capture and pins. */
export function removeModelAnnotation(draftKey: string, annotationId: string) {
  const contextId = annotationContextId(annotationId);
  updateComposerDraftContext(draftKey, (draft) => {
    const record = draftAnnotation(draft, annotationId);
    if (!record) return null;
    const image = draft.context?.records.find((r) => r.contextId === record.screenshotContextId);
    const text = replaceComposerContextReferences(draft.text, (reference) =>
      reference.contextId === contextId ? "" : formatComposerContextReference(reference),
    );
    const context = referencedComposerContext(text, draft.context);
    return {
      context,
      attachments: draft.attachments.filter(
        (attachment) =>
          !image || !("attachmentId" in image) || attachment.id !== image.attachmentId,
      ),
      text,
      modelNotes: withEntry({ ...draft, context }, null, annotationId),
    };
  });
}

/** Says why a note was not saved: every note together must fit in one message. */
export function fitModelNotes(notes: ReadonlyArray<ModelNote>): boolean {
  if (modelNotesFit(notes)) return true;
  Dialog.alert(
    m(msg("These notes are too long to send")),
    m(msg("Shorten or remove a note, then save this one again.")),
  );
  return false;
}

/** A fresh entry for a model the draft holds no notes for yet. */
export function newModelNotesEntry(input: {
  readonly file: string;
  readonly name: string;
  readonly path: string | null;
  readonly revision: string;
  readonly view: ModelCameraView;
}): ModelNotesEntry {
  return {
    ...input,
    annotationId: uuidv4(),
    notes: [],
    nextNumber: 1,
    createdAt: new Date().toISOString(),
  };
}

/** The file changed under its pins: keep every note, but mark the ones placed before as stale. */
export function staleModelNotes(entry: ModelNotesEntry, revision: string): ModelNotesEntry {
  return entry.revision === revision
    ? entry
    : { ...entry, revision, notes: markModelNotesStale(entry.notes) };
}

/** Adds a pin to the notes; the entry unchanged when every note would no longer fit. */
export function addModelPin(entry: ModelNotesEntry, note: ModelNote): ModelNotesEntry {
  const notes = [...entry.notes, { ...note, number: entry.nextNumber }];
  return fitModelNotes(notes) ? { ...entry, notes, nextNumber: entry.nextNumber + 1 } : entry;
}

/** Edits or (`text: null`) removes a note line; the entry unchanged when it is refused. */
export function editModelNoteText(
  entry: ModelNotesEntry,
  noteId: string,
  text: string | null,
): ModelNotesEntry {
  if (text === null) {
    const notes = entry.notes.filter((note) => note.id !== noteId);
    return notes.length === entry.notes.length ? entry : { ...entry, notes };
  }
  const notes = entry.notes.map((note) => (note.id === noteId ? { ...note, text } : note));
  return fitModelNotes(notes) ? { ...entry, notes } : entry;
}

/** Edits or (`text: null`) removes a line of the draft's notes; false when it is refused. */
export function editModelNote(
  draftKey: string,
  annotationId: string,
  noteId: string,
  text: string | null,
): boolean {
  return updateModelNotes(draftKey, annotationId, (entry) =>
    editModelNoteText(entry, noteId, text),
  );
}

// The thread composer that owns a draft sends it, so a model viewer on another screen asks it to.
const composerSenders = new Map<string, () => void>();
const composerSendableAtom = Atom.make<Readonly<Record<string, boolean>>>({}).pipe(Atom.keepAlive);

/** Lets a mounted thread composer send its draft, and say whether it can, for a model viewer. */
export function registerComposerSender(draftKey: string, send: () => void, sendable: boolean) {
  composerSenders.set(draftKey, send);
  appAtomRegistry.set(composerSendableAtom, {
    ...appAtomRegistry.get(composerSendableAtom),
    [draftKey]: sendable,
  });
  return () => {
    if (composerSenders.get(draftKey) !== send) return;
    composerSenders.delete(draftKey);
    const { [draftKey]: _removed, ...rest } = appAtomRegistry.get(composerSendableAtom);
    appAtomRegistry.set(composerSendableAtom, rest);
  };
}

/** Whether the draft's thread composer can send it now; null when none is mounted. */
export function useComposerSendable(draftKey: string | null): boolean | null {
  return useAtomValue(composerSendableAtom)[draftKey ?? ""] ?? null;
}

/** Sends the draft through its thread composer; false when no composer for it is mounted. */
export function sendComposerDraft(draftKey: string): boolean {
  const send = composerSenders.get(draftKey);
  send?.();
  return send !== undefined;
}
