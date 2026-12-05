import type { ScopedThreadRef } from "@t3tools/contracts";
import { lazy, Suspense } from "react";

import type { PreviewMiniPlayerState } from "~/previewMiniPlayerStore";
import { RenderErrorBoundary } from "../RenderErrorBoundary";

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
    <RenderErrorBoundary fallback={null}>
      <Suspense fallback={null}>
        <ThreadPreviewMiniPlayerContent threadRef={threadRef} miniPlayer={miniPlayer} />
      </Suspense>
    </RenderErrorBoundary>
  );
}
