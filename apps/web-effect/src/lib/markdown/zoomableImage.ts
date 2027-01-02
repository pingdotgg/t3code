import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { isPressMove } from "../pressPointer.ts";

// apps/web ZoomableImage, drawn into the node `ImageLightbox`'s `ZoomableImage` mount gives it.
// Loaded on the first image the lightbox shows.

const MAX_ZOOM = 8;

const PAN_STEPS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowLeft: [-40, 0],
  ArrowRight: [40, 0],
  ArrowUp: [0, -40],
  ArrowDown: [0, 40],
};

export type ZoomableImageEvent =
  | { readonly _tag: "failed" }
  | { readonly _tag: "navigate"; readonly direction: -1 | 1 };

interface KeptView {
  readonly src: string;
  readonly zoom: number;
  readonly left: number;
  readonly top: number;
}

/**
 * apps/web keeps the zoom and pan while an image is drawn on. Drawing unmounts this image, so a
 * zoomed one leaves its view with its dialog, and the same image back in that dialog takes it.
 */
const keptViews = new WeakMap<Element, KeptView>();

function viewerSize() {
  return { width: window.innerWidth, height: window.innerHeight };
}

/**
 * Draws the zoomable image into `node`. Arrow keys anywhere in the dialog pan a zoomed image, and
 * otherwise report `navigate` when `navigable`. Returns what removes the dialog's key listener and
 * cancels the image's download if it has not finished.
 */
export function attachZoomableImage(
  node: HTMLElement,
  item: { readonly src: string; readonly name: string; readonly navigable: boolean },
  resolve: M,
  report: (event: ZoomableImageEvent) => void,
): () => void {
  const viewport = document.createElement("div");
  viewport.setAttribute("role", "region");
  viewport.setAttribute("aria-label", resolve(msg`${{ name: item.name }}, zoomable image`));
  viewport.setAttribute(
    "aria-description",
    resolve(
      msg(
        "Click to zoom in or return to fit. Pinch or Ctrl+scroll to zoom, scroll or drag to pan. Use Enter to toggle zoom, plus or minus to zoom, and 0 to fit.",
      ),
    ),
  );
  viewport.tabIndex = 0;
  viewport.className =
    "max-w-[92vw] overflow-auto overscroll-contain rounded-lg bg-background shadow-2xl ring-1 ring-border/70 outline-none focus-visible:outline-2 focus-visible:outline-ring";
  const img = document.createElement("img");
  img.src = item.src;
  img.alt = item.name;
  img.draggable = false;
  img.className = "block max-w-none select-none";
  const live = document.createElement("span");
  live.className = "sr-only";
  live.setAttribute("aria-live", "polite");
  viewport.append(img);
  node.replaceChildren(viewport, live);

  let natural = { width: 0, height: 0 };
  let zoom = 1;
  const layout = () => {
    const size = viewerSize();
    const maxHeight = Math.max(1, Math.min(size.height * 0.86, size.height - 160));
    viewport.style.maxHeight = `${maxHeight}px`;
    if (natural.width === 0) {
      img.style.maxWidth = "92vw";
      img.style.maxHeight = `${maxHeight}px`;
      return;
    }
    const fit = Math.min(
      item.src.toLowerCase().includes(".svg") ? Infinity : 1,
      (size.width * 0.92 - (size.width >= 640 ? 96 : 0)) / natural.width,
      maxHeight / natural.height,
    );
    const width = natural.width * fit * zoom;
    const height = natural.height * fit * zoom;
    img.style.maxWidth = "";
    img.style.maxHeight = "";
    img.style.width = `${width}px`;
    img.style.height = `${height}px`;
    viewport.style.width = `${Math.min(width, size.width * 0.92)}px`;
    viewport.style.height = `${Math.min(height, maxHeight)}px`;
    viewport.style.cursor = zoom > 1 ? "grab" : "zoom-in";
  };
  const changeZoom = (next: number, point?: { readonly x: number; readonly y: number }) => {
    const clamped = Math.min(MAX_ZOOM, Math.max(1, next));
    if (clamped === zoom) return;
    const bounds = viewport.getBoundingClientRect();
    const x = point ? point.x - bounds.left : viewport.clientWidth / 2;
    const y = point ? point.y - bounds.top : viewport.clientHeight / 2;
    const anchorX = (viewport.scrollLeft + x) / zoom;
    const anchorY = (viewport.scrollTop + y) / zoom;
    zoom = clamped;
    layout();
    viewport.scrollLeft = anchorX * zoom - x;
    viewport.scrollTop = anchorY * zoom - y;
    live.textContent = resolve(msg`${{ percent: Math.round(zoom * 100) }}% zoom`);
  };
  const pan = (key: string) => {
    if (zoom <= 1) return false;
    if (
      (key === "ArrowLeft" || key === "ArrowRight") &&
      viewport.scrollWidth <= viewport.offsetWidth
    )
      return false;
    const step = PAN_STEPS[key];
    if (step === undefined) return false;
    viewport.scrollLeft += step[0];
    viewport.scrollTop += step[1];
    return true;
  };

  const dialog = node.closest<HTMLElement>('[role="dialog"]') ?? node;
  const kept = keptViews.get(dialog);
  keptViews.delete(dialog);
  img.addEventListener("load", () => {
    natural = { width: img.naturalWidth, height: img.naturalHeight };
    if (kept?.src === item.src) zoom = kept.zoom;
    layout();
    if (kept?.src === item.src) viewport.scrollTo({ left: kept.left, top: kept.top });
  });
  img.addEventListener("error", () => report({ _tag: "failed" }));
  // Trackpad pinch arrives as a ctrlKey wheel; plain wheels pan through native overflow.
  viewport.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey || event.deltaY === 0) return;
      event.preventDefault();
      const delta =
        event.deltaY *
        (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientHeight : 1);
      changeZoom(zoom * Math.exp(-delta * 0.01), { x: event.clientX, y: event.clientY });
    },
    { passive: false },
  );
  let drag: {
    pointerId: number;
    pointerType: string;
    x: number;
    y: number;
    left: number;
    top: number;
  } | null = null;
  let dragged = false;
  viewport.addEventListener("pointerdown", (event) => {
    dragged = false;
    if (drag || event.pointerType !== "mouse" || event.button !== 0 || zoom <= 1) return;
    drag = {
      pointerId: event.pointerId,
      pointerType: event.pointerType,
      x: event.clientX,
      y: event.clientY,
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
    };
    viewport.setPointerCapture(event.pointerId);
    viewport.style.cursor = "grabbing";
  });
  viewport.addEventListener("pointermove", (event) => {
    if (drag === null || !isPressMove(drag, event)) return;
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) dragged = true;
    viewport.scrollLeft = drag.left - (event.clientX - drag.x);
    viewport.scrollTop = drag.top - (event.clientY - drag.y);
  });
  const endDrag = (event: PointerEvent) => {
    if (drag?.pointerId !== event.pointerId) return;
    drag = null;
    layout();
  };
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("lostpointercapture", endDrag);
  viewport.addEventListener("click", (event) => {
    // Pointer capture emits a click after dragging; that keeps the zoom.
    if (dragged || event.detail > 1) return;
    changeZoom(zoom > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
  });
  viewport.addEventListener("dblclick", (event) => {
    changeZoom(zoom > 1 ? 1 : 2, { x: event.clientX, y: event.clientY });
  });
  viewport.addEventListener("keydown", (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const next =
      event.key === "Enter" || event.key === " "
        ? zoom > 1
          ? 1
          : 2
        : event.key === "+" || event.key === "="
          ? zoom * 1.5
          : event.key === "-"
            ? zoom / 1.5
            : event.key === "0"
              ? 1
              : null;
    if (next === null) return;
    event.preventDefault();
    if (!event.repeat || (event.key !== "Enter" && event.key !== " ")) changeZoom(next);
  });
  layout();

  // The lightbox's own arrow handler stands down while an image shows: panning comes first.
  const onDialogKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (pan(event.key)) {
      event.preventDefault();
      return;
    }
    if (!item.navigable || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    report({ _tag: "navigate", direction: event.key === "ArrowLeft" ? -1 : 1 });
  };
  dialog.addEventListener("keydown", onDialogKey);
  return () => {
    dialog.removeEventListener("keydown", onDialogKey);
    if (zoom > 1) {
      keptViews.set(dialog, {
        src: item.src,
        zoom,
        left: viewport.scrollLeft,
        top: viewport.scrollTop,
      });
    }
    // apps/web: leaving a slide cancels its unfinished download; the next slide replaces the img.
    if (!img.complete) img.removeAttribute("src");
  };
}
