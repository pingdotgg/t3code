import type { ScopedThreadRef } from "@t3tools/contracts";
import { lazy, Suspense } from "react";

import type { PreviewMiniPlayerState } from "~/previewMiniPlayerStore";

export { useThreadPreviewCanvasSource } from "./threadPreviewMiniPlayerState";

const ThreadPreviewMiniPlayerContent = lazy(() =>
  import("./ThreadPreviewMiniPlayerContent").then((module) => ({
    default: module.ThreadPreviewMiniPlayerContent,
  })),
);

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
