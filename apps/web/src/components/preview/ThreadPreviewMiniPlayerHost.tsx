import type { ScopedThreadRef } from "@t3tools/contracts";
import { lazy, Suspense } from "react";

import { preloadChunk, trackRequiredChunkLoad } from "~/lib/chunkReloadGuard";
import type { PreviewMiniPlayerState } from "~/previewMiniPlayerStore";
import type { ComputerUsePreview } from "./computerUsePreview";

const loadThreadPreviewMiniPlayer = () =>
  import("./ThreadPreviewMiniPlayer").then((module) => ({
    default: module.ThreadPreviewMiniPlayer,
  }));

const LazyThreadPreviewMiniPlayer = lazy(() => trackRequiredChunkLoad(loadThreadPreviewMiniPlayer));

export function preloadThreadPreviewMiniPlayer(): void {
  preloadChunk(loadThreadPreviewMiniPlayer);
}

interface Props {
  readonly threadRef: ScopedThreadRef;
  readonly miniPlayer: PreviewMiniPlayerState;
  readonly computerUse: ComputerUsePreview | null;
}

export function ThreadPreviewMiniPlayerHost({ threadRef, miniPlayer, computerUse }: Props) {
  return (
    <Suspense fallback={null}>
      <LazyThreadPreviewMiniPlayer
        threadRef={threadRef}
        miniPlayer={miniPlayer}
        computerUse={computerUse}
      />
    </Suspense>
  );
}
