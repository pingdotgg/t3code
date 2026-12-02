import { useGT } from "gt-react";
import {
  createContext,
  type ReactNode,
  type Ref,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";

import {
  onWindowControlsOverlayGeometryChange,
  windowControlsOverlayHeight,
} from "../../lib/windowControlsOverlay";

import { cn } from "~/lib/utils";
import { AttachmentImage } from "../media/AttachmentImage";

const MAX_ZOOM = 8;
const ZOOM_STEP = 1.5;
/** Room the expanded-media dialog keeps for its header bar and thumbnail strip. */
const EXPANDED_MEDIA_RESERVED_HEIGHT = 200;

// Subtract the caption strip, matching dialog CSS's --native-titlebar-height.
function readViewerSize() {
  return { width: window.innerWidth, height: window.innerHeight - windowControlsOverlayHeight() };
}

let viewerSize: ReturnType<typeof readViewerSize> | null = null;

// Cached so an unchanged size keeps its identity: a new one resets the zoom.
function getViewerSize() {
  const next = readViewerSize();
  if (next.width !== viewerSize?.width || next.height !== viewerSize.height) viewerSize = next;
  return viewerSize;
}

function subscribeViewerSize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  // Fullscreen caption-strip changes may not emit resize.
  const stopOverlayListener = onWindowControlsOverlayGeometryChange(onChange);
  return () => {
    window.removeEventListener("resize", onChange);
    stopOverlayListener();
  };
}

/** The shown image's natural size, for an overlay drawn in its pixel space. */
export const ZoomableImageNaturalSize = createContext({ width: 0, height: 0 });

export interface ZoomableImageHandle {
  pan: (key: string) => boolean;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
}

export interface ZoomableImageView {
  /** Rendered pixels per source pixel, so 1 is the image's natural size. */
  readonly scale: number;
  readonly canZoomIn: boolean;
  readonly canZoomOut: boolean;
}

export function ZoomableImage({
  src,
  name,
  mimeType,
  onError,
  onNaturalSize,
  onViewChange,
  overlay,
  ref,
}: {
  src: string;
  name: string;
  mimeType?: string | undefined;
  onError: () => void;
  onNaturalSize?: (size: { width: number; height: number }) => void;
  onViewChange?: (view: ZoomableImageView) => void;
  /** Covers the image at its fitted size; zoom and pan are off while it is shown. */
  overlay?: ReactNode;
  ref?: Ref<ZoomableImageHandle>;
}) {
  const gt = useGT();
  const viewportRef = useRef<HTMLDivElement>(null);
  const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
  const viewerSize = useSyncExternalStore(subscribeViewerSize, getViewerSize);
  const [zoomState, setZoom] = useState(1);
  const zoom = overlay ? 1 : zoomState;
  // A resized viewer refits the image.
  const [zoomViewerSize, setZoomViewerSize] = useState(viewerSize);
  if (zoomViewerSize !== viewerSize) {
    setZoomViewerSize(viewerSize);
    setZoom(1);
  }
  const dragRef = useRef<{
    pointerId: number;
    x: number;
    y: number;
    left: number;
    top: number;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [dragging, setDragging] = useState(false);
  // In short windows, move the image down to make room for the toolbar without shrinking it as much.
  const toolbarSpace = overlay && viewerSize.width < 768 ? 128 : 0;
  const availableHeight = viewerSize.height - EXPANDED_MEDIA_RESERVED_HEIGHT - toolbarSpace;
  const toolbarOffset = Math.min(toolbarSpace, Math.max(0, 100 - availableHeight));
  const fittedHeight = Math.min(viewerSize.height * 0.86, availableHeight + toolbarOffset);
  const maxHeight = Math.max(1, fittedHeight);
  // A vector scales without loss, and an SVG without width and height reports a tiny default size.
  const fit = Math.min(
    mimeType === "image/svg+xml" ? Infinity : 1,
    (viewerSize.width * 0.92 - (viewerSize.width >= 640 ? 96 : 0)) / (naturalSize.width || 1),
    maxHeight / (naturalSize.height || 1),
  );
  const width = naturalSize.width * fit * zoom;
  const height = naturalSize.height * fit * zoom;

  const changeZoom = (next: number, point?: { x: number; y: number }) => {
    const viewport = viewportRef.current;
    const clamped = Math.min(MAX_ZOOM, Math.max(1, next));
    if (!viewport || overlay || zoom === clamped) return;
    const bounds = viewport.getBoundingClientRect();
    const x = point ? point.x - bounds.left : viewport.clientWidth / 2;
    const y = point ? point.y - bounds.top : viewport.clientHeight / 2;
    const anchorX = (viewport.scrollLeft + x) / zoom;
    const anchorY = (viewport.scrollTop + y) / zoom;
    const clientX = bounds.left + x;
    const clientY = bounds.top + y;
    // The new size must be laid out before the scroll position can keep the anchor in place.
    flushSync(() => setZoom(clamped));
    const resized = viewport.getBoundingClientRect();
    viewport.scrollLeft = anchorX * clamped - (clientX - resized.left);
    viewport.scrollTop = anchorY * clamped - (clientY - resized.top);
  };

  useImperativeHandle(
    ref,
    () => ({
      pan(key) {
        const viewport = viewportRef.current;
        if (!viewport || zoom <= 1) return false;
        // A vertical scrollbar alone must not swallow gallery navigation.
        if (
          (key === "ArrowLeft" || key === "ArrowRight") &&
          viewport.scrollWidth <= viewport.offsetWidth
        )
          return false;
        switch (key) {
          case "ArrowLeft":
            viewport.scrollLeft -= 40;
            break;
          case "ArrowRight":
            viewport.scrollLeft += 40;
            break;
          case "ArrowUp":
            viewport.scrollTop -= 40;
            break;
          case "ArrowDown":
            viewport.scrollTop += 40;
            break;
          default:
            return false;
        }
        return true;
      },
      zoomIn: () => changeZoom(zoom * ZOOM_STEP),
      zoomOut: () => changeZoom(zoom / ZOOM_STEP),
      resetZoom: () => changeZoom(1),
    }),
    [changeZoom, zoom],
  );

  const scale = fit * zoom;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps the expanded-media toolbar in step with committed image scale after image load, viewport resize and zoom
  useEffect(() => {
    if (!naturalSize.width) return;
    onViewChange?.({ scale, canZoomIn: zoom < MAX_ZOOM, canZoomOut: zoom > 1 });
  }, [naturalSize.width, onViewChange, scale, zoom]);

  const attachViewport = (viewport: HTMLDivElement) => {
    viewportRef.current = viewport;
    // Trackpad pinch arrives as a ctrlKey wheel; plain wheels pan through native overflow scrolling.
    // React's onWheel is passive and cannot stop the browser's own page zoom.
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      const delta =
        event.deltaY *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      changeZoom(zoom * Math.exp(-delta * 0.01), {
        x: event.clientX,
        y: event.clientY,
      });
    };
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => {
      viewport.removeEventListener("wheel", wheel);
      viewportRef.current = null;
    };
  };

  return (
    <div className={cn("min-w-0", overlay && "relative")} style={{ marginTop: toolbarOffset }}>
      <div
        ref={attachViewport}
        role="region"
        aria-label={gt("{name}, zoomable image", { name })}
        aria-description={gt(
          "Click to zoom in or return to fit. Pinch or Ctrl+scroll to zoom, scroll or drag to pan. Use Enter to toggle zoom, plus or minus to zoom, and 0 to fit.",
        )}
        tabIndex={0}
        className="max-w-[var(--media-width)] overflow-auto overscroll-contain rounded-card bg-background shadow-dialog ring-1 ring-border outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:-outline-offset-2 focus-visible:outline-ring"
        style={{
          width: width || undefined,
          height: height || undefined,
          maxHeight,
          cursor: zoom > 1 ? (dragging ? "grabbing" : "grab") : "zoom-in",
        }}
        onClick={(event) => {
          // Pointer capture emits a click after dragging; preserve zoom.
          if (suppressClickRef.current || event.detail > 1) return;
          changeZoom(zoom > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
        }}
        onKeyDown={(event) => {
          if (event.ctrlKey || event.metaKey || event.altKey) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (!event.repeat) changeZoom(zoom > 1 ? 1 : 2);
          } else if (event.key === "+" || event.key === "=") {
            event.preventDefault();
            changeZoom(zoom * ZOOM_STEP);
          } else if (event.key === "-") {
            event.preventDefault();
            changeZoom(zoom / ZOOM_STEP);
          } else if (event.key === "0") {
            event.preventDefault();
            changeZoom(1);
          }
        }}
        onPointerDown={(event) => {
          if (dragRef.current) return;
          suppressClickRef.current = false;
          if (event.pointerType !== "mouse" || event.button !== 0 || zoom <= 1) return;
          const viewport = event.currentTarget;
          const bounds = viewport.getBoundingClientRect();
          if (
            event.clientX - bounds.left >= viewport.clientWidth ||
            event.clientY - bounds.top >= viewport.clientHeight
          )
            return;
          dragRef.current = {
            pointerId: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            left: viewport.scrollLeft,
            top: viewport.scrollTop,
          };
          viewport.setPointerCapture(event.pointerId);
          setDragging(true);
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) {
            suppressClickRef.current = true;
          }
          event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x);
          event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y);
        }}
        onPointerUp={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          dragRef.current = null;
          setDragging(false);
        }}
        onLostPointerCapture={(event) => {
          if (dragRef.current?.pointerId !== event.pointerId) return;
          dragRef.current = null;
          setDragging(false);
        }}
      >
        <AttachmentImage
          name={name}
          mimeType={mimeType}
          src={src}
          alt={name}
          draggable={false}
          className="block max-w-none select-none"
          style={
            naturalSize.width ? { width, height } : { maxWidth: "var(--media-width)", maxHeight }
          }
          onLoad={(event) => {
            const size = {
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            };
            setNaturalSize(size);
            onNaturalSize?.(size);
          }}
          onError={onError}
        />
      </div>
      <span className="sr-only" aria-live="polite">
        {gt("{percent}% zoom", { percent: Math.round(zoom * 100) })}
      </span>
      {overlay && naturalSize.width ? (
        <ZoomableImageNaturalSize value={naturalSize}>{overlay}</ZoomableImageNaturalSize>
      ) : null}
    </div>
  );
}
