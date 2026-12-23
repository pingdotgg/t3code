import type { ScopedThreadRef } from "@t3tools/contracts";

import { closeThreadDevTools } from "../browser/desktopTabLifetime";
import { floatPanelSurfaceOnClose } from "../components/preview/agentOpenedPreviews";
import { getClientSettings } from "../hooks/useSettings";
import { browserMiniPlayerSource } from "../previewMiniPlayerStore";
import { readThreadPreviewState } from "../previewStateStore";
import { type RightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { readLoadedDeviceState } from "../state/device";

/**
 * Closes the thread's panel and its tabs' DevTools, floating the browser or device that
 * `activeSurface` shows.
 */
export function closeRightPanel(
  threadRef: ScopedThreadRef,
  activeSurface: RightPanelSurface | null,
): void {
  const source =
    activeSurface?.kind === "preview" && activeSurface.resourceId
      ? browserMiniPlayerSource(activeSurface.resourceId)
      : activeSurface?.kind === "device" && activeSurface.target
        ? ({ kind: "device", ...activeSurface.target } as const)
        : null;
  if (source) {
    floatPanelSurfaceOnClose(threadRef, source, {
      autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      previewState: readThreadPreviewState(threadRef),
      deviceState: source.kind === "device" ? readLoadedDeviceState(threadRef.environmentId) : null,
    });
  }
  closeThreadDevTools(threadRef);
  const panels = useRightPanelStore.getState();
  panels.setMaximized(threadRef, false);
  panels.close(threadRef);
}
