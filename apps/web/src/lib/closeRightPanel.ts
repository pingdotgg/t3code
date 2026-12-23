import type { ScopedThreadRef } from "@t3tools/contracts";

import { closeDesktopTabDevTools } from "../browser/desktopTabLifetime";
import { previewRuntimeTabId } from "../browser/previewRuntimeTabId";
import {
  floatPanelSurfaceOnClose,
  panelSurfaceMiniPlayerSource,
} from "../components/preview/agentOpenedPreviews";
import { getClientSettings } from "../hooks/useSettings";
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
  const source = panelSurfaceMiniPlayerSource(activeSurface);
  if (source) {
    floatPanelSurfaceOnClose(threadRef, source, {
      autoShowFloatingPreview: getClientSettings().browserAutoShowFloatingPreview,
      previewState: readThreadPreviewState(threadRef),
      deviceState: source.kind === "device" ? readLoadedDeviceState(threadRef.environmentId) : null,
    });
  }
  const { serverEpoch, sessions } = readThreadPreviewState(threadRef);
  for (const tabId of Object.keys(sessions)) {
    closeDesktopTabDevTools(previewRuntimeTabId(threadRef, serverEpoch, tabId));
  }
  const panels = useRightPanelStore.getState();
  panels.setMaximized(threadRef, false);
  panels.close(threadRef);
}
