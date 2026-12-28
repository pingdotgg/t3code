import { Scan, XIcon } from "lucide-react";
import { nextFileCommentId } from "./fileCommentAnnotations";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload, PreviewAnnotationRect } from "@t3tools/contracts/ipc";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { useGT } from "gt-react";
import {
  type ComposerImageAttachment,
  type DraftId,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { capturePreviewAnnotationScreenshot } from "~/lib/previewAnnotation";
import { readableImage } from "~/lib/readableImage";
import { readComposerImageBytes } from "../chat/composerAttachmentFiles";

import { AssistantCitationCommentEditor } from "../chat/AssistantCitationCommentEditor";
import { Kbd } from "../ui/kbd";
import { Popover, PopoverPopup } from "../ui/popover";

// The crop sent to the agent is an image, not themed UI, so its outline keeps fixed colors.
const ink = "rgba(25,25,25,.75)";
type Point = { x: number; y: number };
const KEY_STEP_PX = 10;
const MIN_KEY_SIZE_PX = 16;
// A touch smaller than this is a tap or a slip, not a selection.
const MIN_DRAG_PX: Record<string, number> = { mouse: 5, pen: 5, touch: 12 };

const ARROWS: Record<string, readonly [x: number, y: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** Moves the selection with the arrow keys, or resizes it with Shift, inside the surface. */
function nudge(
  box: PreviewAnnotationRect,
  [dx, dy]: readonly [number, number],
  resize: boolean,
  bounds: { width: number; height: number },
): PreviewAnnotationRect {
  if (resize) {
    const width = Math.min(
      bounds.width - box.x,
      Math.max(MIN_KEY_SIZE_PX, box.width + dx * KEY_STEP_PX),
    );
    const height = Math.min(
      bounds.height - box.y,
      Math.max(MIN_KEY_SIZE_PX, box.height + dy * KEY_STEP_PX),
    );
    return { ...box, width, height };
  }
  return {
    ...box,
    x: Math.min(bounds.width - box.width, Math.max(0, box.x + dx * KEY_STEP_PX)),
    y: Math.min(bounds.height - box.height, Math.max(0, box.y + dy * KEY_STEP_PX)),
  };
}
export type SendAnnotation = (
  annotation: PreviewAnnotationPayload,
  image: ComposerImageAttachment | null,
) => void;

type Screenshot = PreviewAnnotationPayload["screenshot"];

/** Draws the region with some of what surrounds it, and outlines it. */
function crop(
  source: CanvasImageSource,
  bounds: { width: number; height: number },
  rect: PreviewAnnotationRect,
): Screenshot {
  const pad = 64;
  const sx = Math.max(0, rect.x - pad),
    sy = Math.max(0, rect.y - pad);
  const w = Math.min(bounds.width - sx, rect.x + rect.width + pad - sx),
    h = Math.min(bounds.height - sy, rect.y + rect.height + pad - sy);
  const scale = Math.min(2, 1440 / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(w * scale);
  canvas.height = Math.ceil(h * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  try {
    ctx.scale(scale, scale);
    ctx.drawImage(source, -sx, -sy, bounds.width, bounds.height);
    ctx.strokeStyle = "#fff";
    ctx.beginPath();
    ctx.roundRect(
      rect.x - sx + 1 / scale,
      rect.y - sy + 1 / scale,
      rect.width - 2 / scale,
      rect.height - 2 / scale,
      5,
    );
    ctx.lineWidth = 4 / scale;
    ctx.stroke();
    ctx.strokeStyle = ink;
    ctx.lineWidth = 2 / scale;
    ctx.stroke();
    return {
      dataUrl: canvas.toDataURL(),
      width: canvas.width,
      height: canvas.height,
      cropRect: { x: sx, y: sy, width: w, height: h },
    };
  } catch {
    /* Cross-origin assets may prohibit pixel access. Keep the coordinates. */
    return null;
  }
}

function capture(root: HTMLElement, box: PreviewAnnotationRect) {
  const panel = root.getBoundingClientRect();
  const x = panel.left + box.x,
    y = panel.top + box.y;
  const preview = root.parentElement!;
  const source = Array.from(
    preview.querySelectorAll<
      HTMLCanvasElement | HTMLImageElement | HTMLIFrameElement | HTMLVideoElement
    >("canvas, img, iframe, video"),
  ).find((node) => {
    // Hidden documents the panel keeps mounted sit under the shown one, inside an inert wrapper.
    const hidden = node.closest("[inert]");
    if (hidden && preview.contains(hidden)) return false;
    const r = node.getBoundingClientRect();
    return (
      r.left <= x + box.width / 2 &&
      r.right >= x + box.width / 2 &&
      r.top <= y + box.height / 2 &&
      r.bottom >= y + box.height / 2
    );
  });
  const bounds = source?.getBoundingClientRect() ?? panel;
  const left = Math.max(0, x - bounds.left),
    top = Math.max(0, y - bounds.top);
  const rect = {
    x: left,
    y: top,
    width: Math.min(bounds.width - left, x + box.width - bounds.left - left),
    height: Math.min(bounds.height - top, y + box.height - bounds.top - top),
  };
  const round = Math.round;
  const frame = source instanceof HTMLIFrameElement;
  const scroll =
    frame && source.dataset.scrollY !== undefined
      ? ", scroll " + source.dataset.scrollX + ", " + source.dataset.scrollY
      : "";
  const label =
    source instanceof HTMLCanvasElement
      ? source.getAttribute("aria-label")
      : source instanceof HTMLVideoElement
        ? source.currentTime.toFixed(2) + "s"
        : null;
  const surface = frame || !source ? "viewport" : "rendered content";
  const location = [
    label,
    `top-left (${round(left)}, ${round(top)}), size ${round(rect.width)}×${round(rect.height)} in ${round(bounds.width)}×${round(bounds.height)} ${surface}${scroll}`,
  ]
    .filter(Boolean)
    .join(", ");
  let screenshot: Promise<Screenshot> = Promise.resolve(null);
  if (source && !frame) {
    screenshot =
      source instanceof HTMLImageElement
        ? readableImage(source).then((image) => image && crop(image, bounds, rect))
        : // Drawn now, since a video plays on.
          Promise.resolve(crop(source, bounds, rect));
  }
  return { rect, location, screenshot, id: nextFileCommentId() };
}

export function RegionComment({
  environmentId,
  projectId,
  path,
  target,
  onSend,
  close,
}: {
  environmentId: EnvironmentId;
  projectId?: ProjectId | undefined;
  path: string;
  target: ScopedThreadRef | DraftId;
  /** Sends the comment as its own message; left out where nothing can be sent. */
  onSend?: SendAnnotation | undefined;
  close: () => void;
}) {
  const gt = useGT();
  const instructionsId = useId();
  const dragStart = useRef<(Point & { pointerId: number; pointerType: string }) | null>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [box, setBox] = useState<PreviewAnnotationRect | null>(null);
  const [keyboardBox, setKeyboardBox] = useState(false);
  const [pick, setPick] = useState<ReturnType<typeof capture> | null>(null);

  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- returns DOM focus to the control that opened the overlay once it unmounts
  useEffect(
    () => () => {
      const opener = returnFocus.current;
      const active = opener?.ownerDocument.activeElement;
      if (opener?.isConnected && (!active || active === opener.ownerDocument.body)) {
        opener.focus({ preventScroll: true });
      }
    },
    [],
  );
  function point(e: PointerEvent<HTMLDivElement>) {
    const r = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.min(r.width, Math.max(0, e.clientX - r.left)),
      y: Math.min(r.height, Math.max(0, e.clientY - r.top)),
    };
  }
  function drag(e: PointerEvent<HTMLDivElement>) {
    const start = dragStart.current;
    if (start?.pointerId !== e.pointerId) return;
    const p = point(e);
    const selection = {
      x: Math.min(start.x, p.x),
      y: Math.min(start.y, p.y),
      width: Math.abs(start.x - p.x),
      height: Math.abs(start.y - p.y),
    };
    setBox(selection);
    return selection;
  }
  function cancelDrag() {
    dragStart.current = null;
    setBox(null);
  }
  function onSurfaceKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (busy || e.altKey || e.metaKey || e.ctrlKey) return;
    const direction = ARROWS[e.key];
    const confirm = e.key === "Enter" || e.key === " ";
    if (!direction && !confirm) return;
    e.preventDefault();
    const bounds = e.currentTarget.getBoundingClientRect();
    if (!box || !keyboardBox) {
      // The first key starts a selection in the middle third, ready to move.
      const width = Math.max(MIN_KEY_SIZE_PX, Math.round(bounds.width / 3));
      const height = Math.max(MIN_KEY_SIZE_PX, Math.round(bounds.height / 3));
      setBox({
        x: Math.round((bounds.width - width) / 2),
        y: Math.round((bounds.height - height) / 2),
        width,
        height,
      });
      setKeyboardBox(true);
      setPick(null);
      setError(false);
      return;
    }
    if (direction) {
      setBox(nudge(box, direction, e.shiftKey, bounds));
      return;
    }
    setPick(capture(e.currentTarget.parentElement!, box));
  }
  function rejected() {
    setBusy(false);
    setError(true);
  }
  async function add(text: string, send = false) {
    if (!pick || busy) return;
    setBusy(true);
    const id = pick.id;
    const screenshot = await pick.screenshot;
    const annotation: PreviewAnnotationPayload = {
      id,
      pageUrl: path,
      pageTitle: path.split("/").pop() ?? path,
      comment: text.trim() + "\n[" + pick.location + "]",
      regions: [{ id, rect: pick.rect }],
      elements: [],
      strokes: [],
      styleChanges: [],
      createdAt: new Date().toISOString(),
      screenshot,
    };
    const store = useComposerDraftStore.getState();
    let image: ComposerImageAttachment | null = null;
    try {
      const result = capturePreviewAnnotationScreenshot(annotation);
      if (result.status === "captured") {
        const file = result.file;
        await readComposerImageBytes(file);
        image = {
          id,
          type: "image",
          file,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: screenshot!.dataUrl,
        };
        if (!store.addImage(target, image)) return rejected();
      } else if (result.status === "failed") return rejected();
      store.addPreviewAnnotation(target, annotation);
      if (send) onSend?.(annotation, image);
      close();
    } catch {
      rejected();
    }
  }
  const selectingByKeyboard = keyboardBox && box !== null;
  return (
    <div
      className="absolute inset-0 z-50 overflow-hidden"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div
        tabIndex={0}
        role="application"
        aria-label={gt`Select a region to comment on`}
        aria-describedby={instructionsId}
        ref={(node) => {
          if (!node || pick) return;
          if (returnFocus.current === null) {
            const active = node.ownerDocument.activeElement;
            returnFocus.current = active instanceof HTMLElement && active !== node ? active : null;
          }
          node.focus({ preventScroll: true });
        }}
        // One finger draws the selection; pinching still zooms the page.
        className="absolute inset-0 touch-pinch-zoom cursor-crosshair outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        onKeyDown={onSurfaceKeyDown}
        onPointerDown={(e) => {
          if (busy) return;
          // A second finger means a pinch or a slip, never a selection.
          if (!e.isPrimary) {
            if (dragStart.current) cancelDrag();
            return;
          }
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          dragStart.current = { ...point(e), pointerId: e.pointerId, pointerType: e.pointerType };
          setBox({ ...point(e), width: 0, height: 0 });
          setKeyboardBox(false);
          setPick(null);
          setError(false);
        }}
        onLostPointerCapture={(event) => {
          if (dragStart.current?.pointerId === event.pointerId && event.buttons !== 0)
            event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={drag}
        onPointerCancel={cancelDrag}
        onPointerUp={(e) => {
          const b = drag(e);
          if (!b) return;
          const minimum = MIN_DRAG_PX[dragStart.current?.pointerType ?? "mouse"] ?? 5;
          dragStart.current = null;
          if (b.width < minimum || b.height < minimum) {
            setBox(null);
            return;
          }
          setPick(capture(e.currentTarget.parentElement!, b));
        }}
      />
      <span id={instructionsId} className="sr-only">
        {gt`Drag to select a region, or press an arrow key to start a selection. Arrow keys move it, Shift with an arrow key resizes it, and Enter comments on it. Escape cancels.`}
      </span>
      {box && (
        // Forced colors drop the shadows and paint the transparent outline in a system color.
        <div
          ref={anchor}
          className="pointer-events-none absolute rounded-md outline-2 outline-transparent outline-solid"
          style={{
            left: box.x,
            top: box.y,
            width: box.width,
            height: box.height,
            boxShadow:
              "0 0 0 1px var(--foreground), 0 0 0 2px color-mix(in srgb, var(--background) 70%, transparent), 0 0 0 9999px color-mix(in srgb, var(--background) 45%, transparent)",
          }}
        />
      )}
      <span aria-live="polite" className="sr-only">
        {selectingByKeyboard && !pick
          ? gt`Selection ${{ width: Math.round(box.width) }} by ${{ height: Math.round(box.height) }} pixels`
          : null}
      </span>
      {pick && box ? (
        <Popover open={!setup}>
          <PopoverPopup
            keepMounted
            anchor={anchor}
            width="md"
            padding="compact"
            sideOffset={10}
            initialFocus={inputRef}
            aria-label={gt`Region comment`}
          >
            <AssistantCitationCommentEditor
              key={pick.id}
              onVoiceSetupOpenChange={setSetup}
              citation={{ regionId: pick.id, environmentId, projectId, comment: "" }}
              inputRef={inputRef}
              onSubmit={(text) => {
                void add(text);
                return true;
              }}
              {...(onSend
                ? {
                    onSubmitAndSend: (text: string) => {
                      void add(text, true);
                      return true;
                    },
                  }
                : {})}
              onCancel={close}
            />
            {error && (
              <span
                role="alert"
                className="text-xs text-destructive"
              >{gt`Could not attach crop`}</span>
            )}
          </PopoverPopup>
        </Popover>
      ) : (
        (!box || selectingByKeyboard) && (
          <div className="absolute top-3 left-1/2 flex max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-full border border-border/60 bg-popover py-1 ps-3 pe-1 text-xs text-popover-foreground shadow-sm">
            <Scan aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span aria-hidden className="min-w-0 truncate">
              {selectingByKeyboard ? gt`Enter to comment` : gt`Drag to select`}
            </span>
            <button
              type="button"
              aria-label={gt`Cancel region comment`}
              className="flex h-6 shrink-0 cursor-pointer items-center justify-center rounded-full px-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:size-9"
              onClick={close}
            >
              <Kbd className="pointer-coarse:hidden">Esc</Kbd>
              <XIcon aria-hidden className="hidden size-4 pointer-coarse:block" />
            </button>
          </div>
        )
      )}
    </div>
  );
}
