import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { ChevronLeft, ChevronRight, createElement, X, type IconNode } from "lucide";

// apps/web ExpandedImageDialog + ZoomableImage, drawn into a native modal <dialog>, which owns the
// top layer, focus trap, Escape and focus return. Loaded on the first image click.

export interface LightboxItem {
  /** Null when the file could not be loaded. */
  readonly src: string | null;
  readonly name: string;
  readonly kind: "image" | "video";
  /** A web image, which fails as "could not be loaded" rather than as a missing file. */
  readonly remote: boolean;
}

const MAX_ZOOM = 8;

const BUTTON =
  "absolute z-20 inline-flex size-9 items-center justify-center rounded-full bg-black/60 text-white outline-none hover:bg-black/80 focus-visible:ring-2 focus-visible:ring-white";

function iconButton(label: string, icon: IconNode, className: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `${BUTTON} ${className}`;
  button.setAttribute("aria-label", label);
  button.title = label;
  button.append(createElement(icon, { width: 20, height: 20, "aria-hidden": "true" }));
  return button;
}

function viewerSize() {
  return { width: window.innerWidth, height: window.innerHeight };
}

interface Zoomable {
  readonly element: HTMLElement;
  /** Arrow keys pan a zoomed image; false when the key is the gallery's. */
  readonly pan: (key: string) => boolean;
}

function zoomableImage(
  item: LightboxItem & { readonly src: string },
  resolve: MFunctionType,
  onError: () => void,
): Zoomable {
  const wrapper = document.createElement("div");
  wrapper.className = "min-w-0";
  const viewport = document.createElement("div");
  viewport.setAttribute("role", "region");
  viewport.setAttribute("aria-label", resolve(msg("{name}, zoomable image", { name: item.name })));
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
  wrapper.append(viewport, live);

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
    live.textContent = resolve(msg("{percent}% zoom", { percent: Math.round(zoom * 100) }));
  };

  img.addEventListener("load", () => {
    natural = { width: img.naturalWidth, height: img.naturalHeight };
    layout();
  });
  img.addEventListener("error", onError);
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
  let drag: { id: number; x: number; y: number; left: number; top: number } | null = null;
  let dragged = false;
  viewport.addEventListener("pointerdown", (event) => {
    dragged = false;
    if (drag || event.pointerType !== "mouse" || event.button !== 0 || zoom <= 1) return;
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      left: viewport.scrollLeft,
      top: viewport.scrollTop,
    };
    viewport.setPointerCapture(event.pointerId);
    viewport.style.cursor = "grabbing";
  });
  viewport.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) > 4) dragged = true;
    viewport.scrollLeft = drag.left - (event.clientX - drag.x);
    viewport.scrollTop = drag.top - (event.clientY - drag.y);
  });
  const endDrag = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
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

  return {
    element: wrapper,
    pan: (key) => {
      if (zoom <= 1) return false;
      if (
        (key === "ArrowLeft" || key === "ArrowRight") &&
        viewport.scrollWidth <= viewport.offsetWidth
      )
        return false;
      const step = {
        ArrowLeft: [-40, 0],
        ArrowRight: [40, 0],
        ArrowUp: [0, -40],
        ArrowDown: [0, 40],
      }[key];
      if (step === undefined) return false;
      viewport.scrollLeft += step[0]!;
      viewport.scrollTop += step[1]!;
      return true;
    },
  };
}

function failure(item: LightboxItem, resolve: MFunctionType): HTMLElement {
  const box = document.createElement("div");
  box.setAttribute("role", "alert");
  box.className =
    "flex h-48 w-[min(92vw,32rem)] flex-col items-center justify-center gap-3 rounded-lg border border-border/70 bg-black p-6 text-center text-sm text-white shadow-2xl";
  const text = document.createElement("p");
  text.textContent = item.remote
    ? resolve(msg("This image could not be loaded."))
    : resolve(msg("Image unavailable. The file may have been moved or deleted."));
  box.append(text);
  return box;
}

/** Opens the gallery at `index`; Escape, the close button or a press on the backdrop close it. */
export function openLightbox(
  items: ReadonlyArray<LightboxItem>,
  startIndex: number,
  resolve: MFunctionType,
): void {
  if (items.length === 0 || typeof document === "undefined") return;
  let index = Math.min(Math.max(0, startIndex), items.length - 1);
  const failed = new Set<number>();
  let zoomable: Zoomable | null = null;

  const dialog = document.createElement("dialog");
  dialog.className =
    "fixed inset-0 m-0 flex h-full max-h-none w-full max-w-none items-center justify-center bg-transparent p-0 text-white outline-none backdrop:bg-black/80";
  const isVideo = () => items[index]?.kind === "video";
  const close = iconButton(
    isVideo() ? resolve(msg("Close video preview")) : resolve(msg("Close image preview")),
    X,
    "end-4 top-4",
  );
  const title = document.createElement("h2");
  title.className = "sr-only";
  const stage = document.createElement("div");
  stage.className = "relative isolate z-10 flex max-h-full max-w-[92vw] flex-col items-center";
  const caption = document.createElement("span");
  caption.className = "mt-2 block max-w-[92vw] truncate text-center text-xs text-white/80";
  caption.setAttribute("aria-live", "polite");
  caption.setAttribute("aria-atomic", "true");
  const media = document.createElement("div");
  stage.append(media, caption);
  dialog.append(title, close, stage);
  if (items.length > 1) {
    const previous = iconButton(
      resolve(msg("Previous media")),
      ChevronLeft,
      "start-4 top-1/2 -translate-y-1/2",
    );
    const next = iconButton(
      resolve(msg("Next media")),
      ChevronRight,
      "end-4 top-1/2 -translate-y-1/2",
    );
    previous.addEventListener("click", () => navigate(-1));
    next.addEventListener("click", () => navigate(1));
    dialog.append(previous, next);
  }

  const show = () => {
    const item = items[index]!;
    title.textContent =
      item.kind === "video"
        ? resolve(msg("Expanded video preview"))
        : resolve(msg("Expanded image preview"));
    const closeLabel =
      item.kind === "video"
        ? resolve(msg("Close video preview"))
        : resolve(msg("Close image preview"));
    close.setAttribute("aria-label", closeLabel);
    close.title = closeLabel;
    caption.textContent =
      items.length > 1 ? `${item.name} (${index + 1}/${items.length})` : item.name;
    zoomable = null;
    if (item.src === null || failed.has(index)) {
      media.replaceChildren(failure(item, resolve));
    } else if (item.kind === "video") {
      const video = document.createElement("video");
      video.src = item.src;
      video.controls = true;
      video.autoplay = true;
      video.preload = "metadata";
      video.setAttribute("aria-label", item.name);
      video.className = "max-h-[86vh] max-w-[92vw] rounded-lg border border-border/70 shadow-2xl";
      const current = index;
      video.addEventListener("error", () => {
        failed.add(current);
        if (index === current) show();
      });
      media.replaceChildren(video);
    } else {
      const current = index;
      zoomable = zoomableImage({ ...item, src: item.src }, resolve, () => {
        failed.add(current);
        if (index === current) show();
      });
      media.replaceChildren(zoomable.element);
    }
  };
  const navigate = (direction: -1 | 1) => {
    index = (index + direction + items.length) % items.length;
    show();
  };

  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.target instanceof HTMLVideoElement) return;
    if (zoomable?.pan(event.key)) {
      event.preventDefault();
      return;
    }
    if (items.length <= 1 || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    navigate(event.key === "ArrowLeft" ? -1 : 1);
  });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });

  show();
  document.body.append(dialog);
  dialog.showModal();
  close.focus({ preventScroll: true });
}
