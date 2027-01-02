import type { PreviewViewportSetting, ScopedThreadRef } from "@t3tools/contracts";
import { useState } from "react";

import { cn } from "~/lib/utils";

import { BrowserDeviceToolbar } from "./BrowserDeviceToolbar";
import { lockedViewportAspectRatio } from "./browserDeviceToolbarState";
import { useBrowserSurfaceStore } from "./browserSurfaceStore";
import { BrowserViewportResizeHandles } from "./BrowserViewportResizeHandles";
import { PopoutBrowserCanvas } from "./PopoutBrowserCanvas";
import { useBrowserViewportResize } from "./useBrowserViewportResize";

export interface PopoutBrowserDeviceEmulation {
  readonly threadRef: ScopedThreadRef;
  readonly tabId: string;
  readonly viewport: PreviewViewportSetting;
  readonly zoomFactor: number;
}

export function PopoutBrowserViewport(props: {
  readonly runtimeTabId: string;
  readonly visible: boolean;
  readonly deviceEmulation: PopoutBrowserDeviceEmulation;
}) {
  const { runtimeTabId, visible, deviceEmulation } = props;
  const { threadRef, tabId, viewport, zoomFactor } = deviceEmulation;
  const [aspectRatio, setAspectRatio] = useState<number | null>(null);
  const slotRect = useBrowserSurfaceStore((state) => state.byTabId[runtimeTabId]?.rect ?? null);

  const lockedAspectRatio = lockedViewportAspectRatio(aspectRatio, viewport);
  if (viewport._tag !== "fill" && lockedAspectRatio !== aspectRatio) {
    setAspectRatio(lockedAspectRatio);
  }

  const containerSize = slotRect ?? { width: 800, height: 600 };
  const {
    activeDrag,
    commitViewportChange,
    effectiveViewport,
    handleResizeKeyDown,
    handleResizePointerDown,
    layout,
  } = useBrowserViewportResize({
    target: { threadRef, tabId, runtimeTabId },
    viewport,
    zoomFactor,
    containerSize,
    deviceToolbarVisible: true,
    aspectRatio: lockedAspectRatio,
  });

  if (effectiveViewport._tag === "fill") {
    return <PopoutBrowserCanvas tabId={runtimeTabId} visible={visible} />;
  }

  return (
    <div
      className="h-full w-full overflow-auto bg-muted/35"
      style={{ overscrollBehavior: "contain" }}
    >
      <div className="relative" style={{ width: layout.canvasWidth, height: layout.canvasHeight }}>
        <BrowserDeviceToolbar
          setting={effectiveViewport}
          width={Math.max(1, Math.round(containerSize.width))}
          aspectRatio={lockedAspectRatio}
          onAspectRatioChange={setAspectRatio}
          onChange={commitViewportChange}
        />
        <div
          className="absolute"
          style={{
            left: layout.viewportX,
            top: layout.viewportY,
            width: layout.viewportWidth,
            height: layout.viewportHeight,
          }}
        >
          <PopoutBrowserCanvas
            tabId={runtimeTabId}
            visible={visible}
            className={cn(!layout.fillsPanel && "bg-white ring-1 ring-border/70 shadow-sm")}
          />
        </div>
        <BrowserViewportResizeHandles
          layout={layout}
          activeDirection={activeDrag?.direction ?? null}
          onPointerDown={handleResizePointerDown}
          onKeyDown={handleResizeKeyDown}
        />
        {activeDrag ? (
          <div
            className="pointer-events-none absolute z-40 -translate-x-1/2 rounded-md border border-border/80 bg-background/95 px-2 py-1 text-2xs font-medium tabular-nums text-foreground shadow-md backdrop-blur-sm"
            style={{
              left: layout.viewportX + layout.viewportWidth / 2,
              top: layout.viewportY + 10,
            }}
            aria-hidden="true"
          >
            {activeDrag.width} × {activeDrag.height}
          </div>
        ) : null}
      </div>
    </div>
  );
}
