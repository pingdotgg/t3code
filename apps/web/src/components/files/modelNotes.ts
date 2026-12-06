import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  type EnvironmentId,
  type PreviewAnnotationPayload,
} from "@t3tools/contracts";
import {
  formatModelNotes,
  markModelNotesStale,
  modelAnnotationUrl,
  modelNotesFit,
  type ModelCameraView,
  type ModelNote,
} from "@t3tools/client-runtime/model-preview/annotations";
import type { ModelCapture } from "@t3tools/client-runtime/model-preview/scene";
import { msg } from "gt-react";
import { createContext } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import {
  composerTargetKey,
  useComposerDraftStore,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
} from "~/composerDraftStore";
import { readComposerImageBytes } from "~/components/chat/composerAttachmentFiles";
import {
  addPreparingComposerImages,
  isPreparingComposerImage,
  joinPreparedImagesToDraft,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { releaseAttachmentUpload } from "~/lib/attachmentUploadQueue";
import { dataUrlToFile } from "~/lib/imageCompression";
import { resolveStorage } from "~/lib/storage";
import { randomUUID } from "~/lib/utils";

/** The pins one composer holds for one model file, at the file revision they were placed on. */
export interface ModelNotesEntry {
  /** The composer's preview annotation that carries these notes; sending it ends the entry. */
  readonly annotationId: string;
  readonly name: string;
  /** Workspace path, or null for a chat attachment, which gets no `Open view` link. */
  readonly path: string | null;
  readonly revision: string;
  readonly view: ModelCameraView;
  readonly notes: ReadonlyArray<ModelNote>;
  readonly nextNumber: number;
  readonly createdAt: string;
}

/** Where the open model viewer writes its notes; absent where nothing can receive them. */
export const ModelNotesTargetContext = createContext<{
  readonly composerTarget: ComposerThreadTarget;
  /** `image` is the annotation's picture when the draft does not hold it yet. */
  readonly onSend: (
    annotation: PreviewAnnotationPayload,
    image?: ComposerImageAttachment | null,
  ) => void;
} | null>(null);

// Bounds what a long session keeps; the oldest entry drops out first.
const MAX_ENTRIES = 20;

interface ModelNotesStore {
  readonly entries: Readonly<Record<string, ModelNotesEntry>>;
  /** Cameras requested by `Open view` links, applied by the viewer that shows the file. */
  readonly viewRequests: Readonly<Record<string, ModelCameraView>>;
  /** Annotations whose newest capture is still being staged in the composer. */
  readonly capturing: Readonly<Record<string, true>>;
}

const useModelNotesStore = create<ModelNotesStore>()(
  persist((): ModelNotesStore => ({ entries: {}, viewRequests: {}, capturing: {} }), {
    name: "t3code:model-notes:v1",
    storage: createJSONStorage(() =>
      resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
    ),
    partialize: (state) => ({ entries: state.entries }),
  }),
);

/** Workspace notes follow the path; an attachment's follow its own identity, not its name. */
export const modelNotesKey = (
  target: ComposerThreadTarget,
  file: { readonly path: string | null; readonly attachmentKey: string },
) => JSON.stringify([composerTargetKey(target), file.path ?? `attachment:${file.attachmentKey}`]);

const viewRequestKey = (environmentId: EnvironmentId | null, path: string) =>
  JSON.stringify([environmentId, path]);

function annotationInDraft(
  target: ComposerThreadTarget,
  annotationId: string,
  drafts = useComposerDraftStore.getState(),
): boolean {
  return (
    drafts
      .getComposerDraft(target)
      ?.previewAnnotations.some((annotation) => annotation.id === annotationId) ?? false
  );
}

/**
 * The notes the composer holds for this file, or whose first capture it is still staging. Once
 * the composer sends or drops their annotation the entry is spent, and the next pin starts a
 * fresh one.
 */
export function useModelNotes(target: ComposerThreadTarget | null, key: string | null) {
  const entry = useModelNotesStore((state) => (key ? state.entries[key] : undefined));
  const staging = useModelNotesStore((state) =>
    entry ? state.capturing[entry.annotationId] === true : false,
  );
  const live = useComposerDraftStore((state) =>
    target && entry ? annotationInDraft(target, entry.annotationId, state) : false,
  );
  return live || staging ? (entry ?? null) : null;
}

/** The entry behind a composer annotation, so the composer can edit its note lines. */
export function useModelNotesByAnnotation(annotationId: string) {
  const key = useModelNotesStore((state) =>
    Object.keys(state.entries).find((name) => state.entries[name]?.annotationId === annotationId),
  );
  const entry = useModelNotesStore((state) => (key ? state.entries[key] : undefined));
  return key && entry ? { key, entry } : null;
}

export function modelNotesAnnotation(
  entry: ModelNotesEntry,
  screenshot: PreviewAnnotationPayload["screenshot"],
): PreviewAnnotationPayload {
  return {
    id: entry.annotationId,
    pageUrl: modelAnnotationUrl(entry),
    pageTitle: entry.name,
    comment: formatModelNotes(entry.notes),
    elements: [],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot,
    createdAt: entry.createdAt,
  };
}

const screenshotOf = (capture: ModelCapture): PreviewAnnotationPayload["screenshot"] => ({
  dataUrl: capture.dataUrl,
  width: capture.width,
  height: capture.height,
  cropRect: { x: 0, y: 0, width: capture.width, height: capture.height },
});

function storeEntry(key: string, entry: ModelNotesEntry | null) {
  useModelNotesStore.setState((state) => {
    const { [key]: _previous, ...rest } = state.entries;
    if (!entry) return { entries: rest };
    const keys = Object.keys(rest);
    const kept =
      keys.length < MAX_ENTRIES
        ? rest
        : Object.fromEntries(keys.slice(1 - MAX_ENTRIES).map((name) => [name, rest[name]!]));
    return { entries: { ...kept, [key]: entry } };
  });
}

function draftAnnotation(target: ComposerThreadTarget, annotationId: string) {
  return useComposerDraftStore
    .getState()
    .getComposerDraft(target)
    ?.previewAnnotations.find((annotation) => annotation.id === annotationId);
}

/**
 * Writes the entry to the composer, keeping the capture the annotation already has. Notes whose
 * first capture is still staging stay in the entry, and reach the composer with that capture.
 */
function publish(target: ComposerThreadTarget, key: string, entry: ModelNotesEntry) {
  storeEntry(key, entry);
  const annotation = draftAnnotation(target, entry.annotationId);
  if (!annotation) return;
  useComposerDraftStore
    .getState()
    .addPreviewAnnotation(target, modelNotesAnnotation(entry, annotation.screenshot));
}

/** Whether the annotation's newest capture is still being staged; sending waits for it. */
export function useModelCapturePending(annotationId: string | null) {
  return useModelNotesStore((state) =>
    annotationId === null ? false : state.capturing[annotationId] === true,
  );
}

function setCapturing(annotationId: string, capturing: boolean) {
  useModelNotesStore.setState((state) => {
    const { [annotationId]: _previous, ...rest } = state.capturing;
    return { capturing: capturing ? { ...rest, [annotationId]: true } : rest };
  });
}

// Each capture's number, so a slower, older capture never replaces a newer one.
let captureSequence = 0;
const latestCaptures = new Map<string, number>();

/**
 * Stages a capture as the annotation's image, then moves the annotation's camera to the view it
 * was taken from, so a sent message never pairs a camera with another view's picture. Until
 * then the image holds a preparing slot, which makes a composer send wait for it. A first
 * capture joins the draft with its annotation, so a draft never holds notes without their PNG.
 */
async function stageCapture(
  target: ComposerThreadTarget,
  key: string,
  annotationId: string,
  capture: ModelCapture,
  view: ModelCameraView,
) {
  const sequence = ++captureSequence;
  latestCaptures.set(annotationId, sequence);
  const first = !draftAnnotation(target, annotationId);
  const targetKey = composerTargetKey(target);
  const file = dataUrlToFile(
    capture.dataUrl,
    `preview-annotation-${annotationId}.png`,
    "image/png",
  );
  setCapturing(annotationId, true);
  if (!isPreparingComposerImage(targetKey, annotationId)) {
    addPreparingComposerImages(targetKey, [
      { id: annotationId, name: file.name, file, hidden: true },
    ]);
  }
  const read = await readComposerImageBytes(file).then(
    () => true,
    () => false,
  );
  if (latestCaptures.get(annotationId) !== sequence) return;
  latestCaptures.delete(annotationId);
  const staged = read && finishCapture(target, key, annotationId, first, capture, view, file);
  // A send held for this capture would otherwise go without it.
  removePreparingComposerImages(targetKey, new Set([annotationId]), {
    cancelSubmission: !staged,
  });
  setCapturing(annotationId, false);
  if (
    !staged &&
    first &&
    useModelNotesStore.getState().entries[key]?.annotationId === annotationId
  ) {
    storeEntry(key, null);
  }
}

function finishCapture(
  target: ComposerThreadTarget,
  key: string,
  annotationId: string,
  first: boolean,
  capture: ModelCapture,
  view: ModelCameraView,
  file: File,
): boolean {
  const store = useComposerDraftStore.getState();
  const entry = useModelNotesStore.getState().entries[key];
  // Sent or removed while the capture was staging.
  if (entry?.annotationId !== annotationId || (!first && !draftAnnotation(target, annotationId))) {
    return false;
  }
  return joinPreparedImagesToDraft(() => {
    if (store.getComposerDraft(target)?.images.some((image) => image.id === annotationId)) {
      // The new capture keeps the old one's id, so an upload of the old bytes is stale.
      releaseAttachmentUpload(annotationId);
      store.replaceImageFile(target, annotationId, file);
    } else {
      const image: ComposerImageAttachment = {
        type: "image",
        id: annotationId,
        name: file.name,
        mimeType: file.type,
        sizeBytes: file.size,
        previewUrl: capture.dataUrl,
        file,
      };
      if (!store.addImage(target, image)) {
        toastManager.add({
          type: "error",
          title: m(msg("Could not attach the 3D capture")),
          description: m(
            msg`You can attach up to ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} files per message.`,
          ),
        });
        return false;
      }
    }
    const captured = { ...entry, view };
    storeEntry(key, captured);
    // Appended rather than inserted at the caret, so the reference lands in this same update and
    // a send held for the capture still counts the draft as unedited.
    store.addPreviewAnnotation(target, modelNotesAnnotation(captured, screenshotOf(capture)), {
      insertAtCaret: false,
    });
    return true;
  });
}

/**
 * Saves the notes and writes them to the composer as one preview annotation: numbered lines and
 * an `Open view` link. A new capture replaces the image and camera together once it is staged;
 * notes that have no annotation yet reach the composer only with their first capture.
 */
export function writeModelNotes(
  target: ComposerThreadTarget,
  key: string,
  entry: ModelNotesEntry,
  capture: { readonly image: ModelCapture; readonly view: ModelCameraView } | null,
): Promise<void> {
  publish(target, key, entry);
  if (!capture) return Promise.resolve();
  return stageCapture(target, key, entry.annotationId, capture.image, capture.view);
}

/**
 * Sends a model's annotation from the viewer. The send handler holds it, with the thread and draft
 * it was clicked in, until every image the draft is still preparing joins it.
 */
export function sendModelAnnotation(
  target: ComposerThreadTarget,
  annotationId: string,
  send: (annotation: PreviewAnnotationPayload) => void,
) {
  const annotation = draftAnnotation(target, annotationId);
  if (annotation) send(annotation);
}

/** Says why a note was not saved: every note together must fit in one message. */
export function fitModelNotes(notes: ReadonlyArray<ModelNote>): boolean {
  if (modelNotesFit(notes)) return true;
  toastManager.add({
    type: "warning",
    title: m(msg("These notes are too long to send")),
    description: m(msg("Shorten or remove a note, then save this one again.")),
  });
  return false;
}

/** Takes a preview annotation out of the composer with its capture and, for a model, its pins. */
export function removeModelAnnotation(target: ComposerThreadTarget, annotationId: string) {
  latestCaptures.delete(annotationId);
  removePreparingComposerImages(composerTargetKey(target), new Set([annotationId]));
  setCapturing(annotationId, false);
  releaseAttachmentUpload(annotationId);
  useComposerDraftStore.getState().removePreviewAnnotation(target, annotationId);
  const { entries } = useModelNotesStore.getState();
  const key = Object.keys(entries).find((name) => entries[name]?.annotationId === annotationId);
  if (key) storeEntry(key, null);
}

/** A fresh entry for a model the composer holds no notes for yet. */
export function newModelNotesEntry(input: {
  readonly name: string;
  readonly path: string | null;
  readonly revision: string;
  readonly view: ModelCameraView;
}): ModelNotesEntry {
  return {
    ...input,
    annotationId: randomUUID(),
    notes: [],
    nextNumber: 1,
    createdAt: new Date().toISOString(),
  };
}

/** The file changed under its pins: keep every note, but mark the ones placed before as stale. */
export function reviseModelNotes(
  target: ComposerThreadTarget,
  key: string,
  entry: ModelNotesEntry,
  revision: string,
) {
  if (entry.revision === revision) return;
  publish(target, key, { ...entry, revision, notes: markModelNotesStale(entry.notes) });
}

/** Edits a note line from the composer without touching the capture; false when it is refused. */
export function editModelNote(
  target: ComposerThreadTarget,
  key: string,
  entry: ModelNotesEntry,
  noteId: string,
  text: string | null,
): boolean {
  const notes =
    text === null
      ? entry.notes.filter((note) => note.id !== noteId)
      : entry.notes.map((note) => (note.id === noteId ? { ...note, text } : note));
  if (text !== null && !fitModelNotes(notes)) return false;
  publish(target, key, { ...entry, notes });
  return true;
}

/** Asks the viewer showing `path` to move its camera to `view`. */
export function requestModelView(
  environmentId: EnvironmentId | null,
  path: string,
  view: ModelCameraView,
) {
  const key = viewRequestKey(environmentId, path);
  useModelNotesStore.setState((state) => ({
    viewRequests: { ...state.viewRequests, [key]: view },
  }));
}

export function useModelViewRequest(environmentId: EnvironmentId | null, path: string | null) {
  return useModelNotesStore((state) =>
    path === null ? undefined : state.viewRequests[viewRequestKey(environmentId, path)],
  );
}

export function consumeModelViewRequest(environmentId: EnvironmentId | null, path: string) {
  const key = viewRequestKey(environmentId, path);
  useModelNotesStore.setState((state) => {
    const { [key]: _consumed, ...viewRequests } = state.viewRequests;
    return { viewRequests };
  });
}
