import { canvasBounds, type CanvasFrame } from "@t3tools/shared/canvas";

import { observeResize } from "~/lib/observeResize";

export const FRAME_HEADER_HEIGHT = 36;
export const CANVAS_ZOOM_PROPERTY = "--canvas-zoom";
const VIEWPORT_MARGIN = 160;
const FIT_PADDING = 24;
const MAX_LIVE_FRAMES = 6;
// Below this zoom the default gap between stacked frames is shorter than a full frame header.
const COMPACT_LABEL_ZOOM = 0.3;
const MOVING_SETTLE_MS = 200;
const EMPTY_FILES: ReadonlySet<string> = new Set();

export interface CanvasCamera {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

function fittedCamera(frames: ReadonlyArray<CanvasFrame>, size: ViewportSize): CanvasCamera | null {
  const bounds = canvasBounds(frames);
  if (!bounds || !size.width || !size.height) return null;
  const zoom = Math.min(
    1,
    Math.max(size.width - FIT_PADDING * 2, 1) / bounds.width,
    Math.max(size.height - FIT_PADDING * 2 - FRAME_HEADER_HEIGHT, 1) / bounds.height,
  );
  return {
    x: size.width / 2 - (bounds.x + bounds.width / 2) * zoom,
    y: (size.height + FRAME_HEADER_HEIGHT) / 2 - (bounds.y + bounds.height / 2) * zoom,
    zoom,
  };
}

function visibleFrames(
  frames: ReadonlyArray<CanvasFrame>,
  camera: CanvasCamera,
  size: ViewportSize,
  current: ReadonlySet<string>,
): ReadonlySet<string> {
  const { x, y, zoom } = camera;
  const candidates = [];
  for (const frame of frames) {
    const left = x + frame.x * zoom;
    const top = y + frame.y * zoom;
    const right = left + frame.width * zoom;
    const bottom = top + frame.height * zoom;
    const retained = current.has(frame.file);
    if (
      !retained &&
      (right <= -VIEWPORT_MARGIN ||
        bottom <= -VIEWPORT_MARGIN ||
        left >= size.width + VIEWPORT_MARGIN ||
        top >= size.height + VIEWPORT_MARGIN)
    )
      continue;
    candidates.push({
      file: frame.file,
      visible: right > 0 && bottom > 0 && left < size.width && top < size.height,
      retained,
      distance: (left + right - size.width) ** 2 + (top + bottom - size.height) ** 2,
    });
  }
  candidates.sort(
    (a, b) =>
      Number(b.visible) - Number(a.visible) ||
      Number(b.retained) - Number(a.retained) ||
      a.distance - b.distance,
  );
  return new Set(candidates.slice(0, MAX_LIVE_FRAMES).map(({ file }) => file));
}

export function attachCanvasCamera(input: {
  readonly viewport: HTMLDivElement;
  readonly layer: HTMLDivElement;
  readonly zoomLabel: HTMLElement;
  readonly locale: string;
  readonly initialCamera: CanvasCamera | undefined;
  readonly onVisibleFrames: (files: ReadonlySet<string>) => void;
}) {
  const { viewport, layer, zoomLabel } = input;
  const formatZoom = new Intl.NumberFormat(input.locale, {
    style: "percent",
    maximumFractionDigits: 0,
  });
  let camera = input.initialCamera;
  let frames: ReadonlyArray<CanvasFrame> = [];
  let size: ViewportSize = { width: viewport.clientWidth, height: viewport.clientHeight };
  let fitted: CanvasCamera | null = null;
  let liveFiles: ReadonlySet<string> | undefined;
  let paintedZoom: number | undefined;
  let request: number | null = null;
  let drag: { id: number; x: number; y: number } | null = null;
  let lastGestureScale = 1;
  let pointerOrigin: DOMRect | null = null;

  const paint = () => {
    request = null;
    pointerOrigin = null;
    if (!camera || !size.width || !size.height) return;
    const { x, y, zoom } = camera;
    layer.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    if (paintedZoom !== zoom) {
      paintedZoom = zoom;
      layer.style.setProperty(CANVAS_ZOOM_PROPERTY, String(zoom));
      layer.toggleAttribute("data-compact", zoom < COMPACT_LABEL_ZOOM);
      zoomLabel.textContent = formatZoom.format(zoom);
    }
    const previous = liveFiles ?? EMPTY_FILES;
    const files = visibleFrames(frames, camera, size, previous);
    if (liveFiles && files.size === previous.size && [...files].every((file) => previous.has(file)))
      return;
    liveFiles = files;
    input.onVisibleFrames(files);
  };
  const schedulePaint = () => {
    if (request === null) request = requestAnimationFrame(paint);
  };
  const updateFit = () => {
    fitted = fittedCamera(frames, size);
    camera ??= fitted ?? undefined;
    schedulePaint();
  };
  const stopObserving = observeResize(viewport, ([entry]) => {
    if (!entry) return;
    const { width, height } = entry.contentRect;
    if (size.width === width && size.height === height) return;
    if (camera && size.width && size.height && width && height) {
      camera = {
        ...camera,
        x: camera.x + (width - size.width) / 2,
        y: camera.y + (height - size.height) / 2,
      };
    }
    size = { width, height };
    updateFit();
  });

  // Promoted while moving so frames are not repainted; dropped when idle so text re-rasters crisply.
  let settle: ReturnType<typeof setTimeout> | null = null;
  const markMoving = () => {
    if (settle === null) layer.style.willChange = "transform";
    else clearTimeout(settle);
    settle = setTimeout(() => {
      settle = null;
      layer.style.willChange = "";
    }, MOVING_SETTLE_MS);
  };
  const pan = (dx: number, dy: number) => {
    if (!camera) return;
    camera = { ...camera, x: camera.x + dx, y: camera.y + dy };
    markMoving();
    schedulePaint();
  };
  const zoomTo = (target: number, x = size.width / 2, y = size.height / 2) => {
    if (!camera) return;
    const zoom = Math.min(4, Math.max(Math.min(0.05, fitted?.zoom ?? 0.05), target));
    const ratio = zoom / camera.zoom;
    camera = { x: x - (x - camera.x) * ratio, y: y - (y - camera.y) * ratio, zoom };
    markMoving();
    schedulePaint();
  };
  const zoomAtPointer = (factor: number, clientX: number, clientY: number) => {
    if (!camera || !Number.isFinite(factor) || factor <= 0) return;
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) {
      zoomTo(camera.zoom * factor);
      return;
    }
    const { left, top } = (pointerOrigin ??= viewport.getBoundingClientRect());
    zoomTo(camera.zoom * factor, clientX - left, clientY - top);
  };
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size.height : 1;
    if (event.ctrlKey || event.metaKey) {
      zoomAtPointer(
        Math.exp(Math.max(-2, Math.min(2, -event.deltaY * unit * 0.01))),
        event.clientX,
        event.clientY,
      );
    } else {
      pan(-event.deltaX * unit, -event.deltaY * unit);
    }
  };
  const onGestureStart = (event: Event) => {
    event.preventDefault();
    lastGestureScale = 1;
  };
  const onGestureChange = (event: Event) => {
    event.preventDefault();
    const { scale, clientX, clientY } = event as Event & {
      readonly scale: number;
      readonly clientX: number;
      readonly clientY: number;
    };
    zoomAtPointer(scale / lastGestureScale, clientX, clientY);
    lastGestureScale = scale;
  };
  const onPointerDown = (event: PointerEvent) => {
    if (
      event.button !== 0 ||
      drag ||
      (event.target instanceof Element && event.target.closest("button"))
    )
      return;
    viewport.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    viewport.dataset.panning = "";
  };
  const onPointerMove = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    pan(event.clientX - drag.x, event.clientY - drag.y);
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  const endDrag = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    drag = null;
    delete viewport.dataset.panning;
  };
  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (
      !(target instanceof Element) ||
      !layer.contains(target) ||
      !target.matches(":focus-visible")
    )
      return;
    const bounds = target.getBoundingClientRect();
    const view = viewport.getBoundingClientRect();
    const marginX = Math.max(0, Math.min(FIT_PADDING, (view.width - bounds.width) / 2));
    const marginY = Math.max(0, Math.min(FIT_PADDING, (view.height - bounds.height) / 2));
    const dx =
      bounds.left < view.left
        ? view.left + marginX - bounds.left
        : bounds.right > view.right
          ? view.right - marginX - bounds.right
          : 0;
    const dy =
      bounds.top < view.top
        ? view.top + marginY - bounds.top
        : bounds.bottom > view.bottom
          ? view.bottom - marginY - bounds.bottom
          : 0;
    if (dx || dy) pan(dx, dy);
  };
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  viewport.addEventListener("focusin", onFocusIn, options);
  viewport.addEventListener("wheel", onWheel, { ...options, passive: false });
  viewport.addEventListener("gesturestart", onGestureStart, { ...options, passive: false });
  viewport.addEventListener("gesturechange", onGestureChange, { ...options, passive: false });
  viewport.addEventListener("pointerdown", onPointerDown, options);
  viewport.addEventListener("pointermove", onPointerMove, options);
  viewport.addEventListener("lostpointercapture", endDrag, options);

  return {
    setFrames(next: ReadonlyArray<CanvasFrame>) {
      if (frames === next) return;
      frames = next;
      updateFit();
    },
    zoomBy(factor: number) {
      if (camera) zoomTo(camera.zoom * factor);
    },
    resetZoom() {
      zoomTo(1);
    },
    fit() {
      if (!fitted) return;
      camera = fitted;
      schedulePaint();
    },
    dispose() {
      listeners.abort();
      stopObserving();
      if (request !== null) cancelAnimationFrame(request);
      if (settle !== null) clearTimeout(settle);
      if (drag && viewport.hasPointerCapture(drag.id)) viewport.releasePointerCapture(drag.id);
      delete viewport.dataset.panning;
      layer.style.willChange = "";
      return camera;
    },
  };
}
