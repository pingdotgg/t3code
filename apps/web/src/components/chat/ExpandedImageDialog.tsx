import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { lazy, Suspense } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import type { AttachPreviewFile } from "../media/mediaContent";
import type { ExpandedImageDialogProps } from "./ExpandedImageDialogContent";
import { expandedImageKey, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { registerThreadOverlay } from "./threadOverlayRetention";

const LazyExpandedImageDialogContent = lazy(() => import("./ExpandedImageDialogContent"));

export function ExpandedImageDialog(props: ExpandedImageDialogProps) {
  return (
    <Suspense fallback={null}>
      <LazyExpandedImageDialogContent {...props} />
    </Suspense>
  );
}

// Keep preview state outside ChatView to isolate dialog renders.
type ExpandedImagePreviewState = {
  readonly threadKey: string;
  readonly preview: ExpandedImagePreview;
  readonly fromTimeline: boolean;
} | null;

const expandedImagePreviewAtom = Atom.make<ExpandedImagePreviewState>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat:expanded-image-preview"),
);

function ownedSrc(state: ExpandedImagePreviewState): string | null {
  const item = state?.preview.images[state.preview.index];
  return item?.ownsSrc === true ? item.src : null;
}

// The preview owns a blob URL made for it, so whatever replaces it releases that URL.
function setExpandedImagePreview(next: ExpandedImagePreviewState): void {
  const previous = ownedSrc(appAtomRegistry.get(expandedImagePreviewAtom));
  appAtomRegistry.set(expandedImagePreviewAtom, next);
  if (previous !== null && previous !== ownedSrc(next)) URL.revokeObjectURL(previous);
}

export function openExpandedImagePreview(
  threadKey: string,
  preview: ExpandedImagePreview,
  fromTimeline = false,
): void {
  setExpandedImagePreview({ threadKey, preview, fromTimeline });
}

function closeExpandedImagePreview(): void {
  setExpandedImagePreview(null);
}

// Leaving the thread's route (or the chat view) drops its preview.
registerThreadOverlay((threadKey) => {
  const current = appAtomRegistry.get(expandedImagePreviewAtom);
  if (current !== null && current.threadKey !== threadKey) closeExpandedImagePreview();
});

export function ExpandedImageDialogHost({
  threadKey,
  onAttachFile,
}: {
  readonly threadKey: string;
  readonly onAttachFile?: AttachPreviewFile | undefined;
}) {
  const state = useAtomValue(expandedImagePreviewAtom);
  if (state?.threadKey !== threadKey) return null;
  const { preview, fromTimeline } = state;
  return (
    <Suspense fallback={null}>
      <LazyExpandedImageDialogContent
        key={expandedImageKey(preview)}
        preview={preview}
        onClose={closeExpandedImagePreview}
        onAttachFile={fromTimeline ? onAttachFile : undefined}
      />
    </Suspense>
  );
}
