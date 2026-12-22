import {
  type ImageChange,
  imageChangeBetween,
  NativeImageHistories,
  type NativeImageUndoState,
  NO_IMAGE_UNDO,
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

const statesAtom = Atom.make<Readonly<Record<string, NativeImageUndoState>>>({}).pipe(
  Atom.keepAlive,
);
export const composerImageUndoAtom = Atom.family((draftKey: string) =>
  Atom.map(statesAtom, (states) => states[draftKey] ?? NO_IMAGE_UNDO),
);

export const composerImageHistories = new NativeImageHistories<
  DraftComposerAttachment,
  ComposerImageStep
>({
  hold: (image) =>
    isFileBackedComposerAttachment(image)
      ? retainComposerAttachmentFileForPreview(image)
      : () => {},
  publish: (draftKey, state) => {
    const { [draftKey]: _previous, ...rest } = appAtomRegistry.get(statesAtom);
    appAtomRegistry.set(statesAtom, state ? { ...rest, [draftKey]: state } : rest);
  },
});

export function recordComposerImageChange(
  draftKey: string,
  before: DraftContent,
  after: DraftContent,
  isImage: (attachment: DraftComposerAttachment) => boolean,
): void {
  const change = imageChangeBetween(before.attachments, after.attachments);
  if (change && [...change.removed, ...change.added].some(isImage))
    composerImageHistories.record(draftKey, { change, before, after });
}
