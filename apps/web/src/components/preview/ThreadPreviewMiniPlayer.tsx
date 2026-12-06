import type { ScopedThreadRef } from "@t3tools/contracts";
import { lazy, Suspense } from "react";

import type { PreviewMiniPlayerState } from "~/previewMiniPlayerStore";

const loadThreadPreviewMiniPlayerContent = () =>
  import("./ThreadPreviewMiniPlayerContent").then((module) => ({
    default: module.ThreadPreviewMiniPlayerContent,
  }));

const ThreadPreviewMiniPlayerContent = lazy(loadThreadPreviewMiniPlayerContent);

export function preloadThreadPreviewMiniPlayer(): void {
  void loadThreadPreviewMiniPlayerContent().catch(() => {});
}

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly miniPlayer: PreviewMiniPlayerState;
}

export function ThreadPreviewMiniPlayer({ threadRef, miniPlayer }: Props) {
  return (
    <Suspense fallback={null}>
      <ThreadPreviewMiniPlayerContent threadRef={threadRef} miniPlayer={miniPlayer} />
    </Suspense>
  );
}
