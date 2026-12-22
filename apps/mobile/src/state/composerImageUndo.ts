import {
  type ImageChange,
  imageChangeBetween,
  NativeImageHistory,
  type NativeImageUndoState,
} from "@t3tools/client-runtime/composer-editor/image-undo";
import type { OrchestrationMessageContext } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { retainComposerAttachmentFileForPreview } from "../lib/composerAttachmentPreviewRetention";
import {
  type DraftComposerAttachment,
  isFileBackedComposerAttachment,
} from "../lib/composerImages";
import { appAtomRegistry } from "./atom-registry";

interface DraftContent {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
}

export interface ComposerImageStep {
  readonly change: ImageChange<DraftComposerAttachment>;
  /** The text on both sides, since an image's chip comes and goes with it. */
  readonly before: DraftContent;
  readonly after: DraftContent;
}

type History = NativeImageHistory<DraftComposerAttachment, ComposerImageStep>;

const histories = new Map<string, History>();

export const composerImageUndoAtom = Atom.family((_draftKey: string) =>
  Atom.make<NativeImageUndoState | null>(null),
);

function startHistory(draftKey: string): History {
  const history: History = new NativeImageHistory((image) =>
    isFileBackedComposerAttachment(image)
      ? retainComposerAttachmentFileForPreview(image)
      : () => {},
  );
  histories.get(draftKey)?.dispose();
  histories.set(draftKey, history);
  appAtomRegistry.set(composerImageUndoAtom(draftKey), history.state);
  return history;
}

/** Records the draft's image changes while an editor shows it. */
export function watchComposerImageUndo(draftKey: string): () => void {
  startHistory(draftKey);
  return () => {
    histories.get(draftKey)?.dispose();
    histories.delete(draftKey);
    appAtomRegistry.set(composerImageUndoAtom(draftKey), null);
  };
}

/** A sent or discarded draft's images stay gone. */
export function resetComposerImageUndo(draftKey: string): void {
  if (histories.has(draftKey)) startHistory(draftKey);
}

export function getComposerImageHistory(draftKey: string): History | undefined {
  return histories.get(draftKey);
}

export function recordComposerImageChange(
  draftKey: string,
  before: DraftContent,
  after: DraftContent,
  isImage: (attachment: DraftComposerAttachment) => boolean,
): void {
  const history = histories.get(draftKey);
  const change = history && imageChangeBetween(before.attachments, after.attachments);
  if (!change || ![...change.removed, ...change.added].some(isImage)) return;
  history.record({ change, before, after });
  appAtomRegistry.set(composerImageUndoAtom(draftKey), history.state);
}
