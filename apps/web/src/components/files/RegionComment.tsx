// Adapted from Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import {
  regionBox,
  regionAnnotation,
  type RegionSelection,
} from "@t3tools/client-runtime/region-comment";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { readEnvironmentScope } from "~/state/session";
import { FILE_PREVIEW_CAPTURE_METHOD } from "@t3tools/shared/htmlRender";
import { Button } from "../ui/button";
import { postMessageFrom } from "./BrowserDocumentFrame";
import { Scan } from "lucide-react";
import { nextFileCommentId } from "./fileCommentAnnotations";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PreviewAnnotationPayload, PreviewAnnotationRect } from "@t3tools/contracts/ipc";
import { useRef, useState, type PointerEvent } from "react";
import { useGT } from "gt-react";
import {
  type ComposerImageAttachment,
  type DraftId,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { capturePreviewAnnotationScreenshot } from "~/lib/previewAnnotation";
import { readComposerImageBytes } from "../chat/composerAttachmentFiles";

import {
  AssistantCitationCommentEditor,
  type AssistantCitationCommentEditorHandle,
} from "../chat/AssistantCitationCommentEditor";
import { Kbd } from "../ui/kbd";
import { Popover, PopoverPopup } from "../ui/popover";

const ink = "rgba(25,25,25,.75)";
type Point = { x: number; y: number };
export type SendAnnotation = (
  annotation: PreviewAnnotationPayload,
  image: ComposerImageAttachment | null,
) => void;

function frameCrop(frame: HTMLIFrameElement, crop: PreviewAnnotationRect, scale: number) {
  const view = frame.ownerDocument.defaultView;
  const page = frame.contentWindow;
  if (!view || !page) return null;
  return new Promise<ImageBitmap | null>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (image: ImageBitmap | null) => {
      clearTimeout(timer);
      port1.close();
      resolve(image);
    };
    const timer = setTimeout(() => finish(null), 1500);
    port1.onmessage = ({ data }) => finish(data instanceof ImageBitmap ? data : null);
    postMessageFrom(
      view,
      page,
      { method: FILE_PREVIEW_CAPTURE_METHOD, params: { ...crop, scale } },
      [port2],
    );
  });
}

type Source = HTMLCanvasElement | HTMLImageElement | HTMLVideoElement | HTMLIFrameElement;

async function cropRegion(
  source: Source,
  { rect, bounds }: RegionSelection,
): Promise<PreviewAnnotationPayload["screenshot"]> {
  const pad = 64;
  const cropRect = regionBox(
    { x: rect.x - pad, y: rect.y - pad },
    { x: rect.x + rect.width + pad, y: rect.y + rect.height + pad },
    bounds,
  );
  const scale = Math.min(2, 1440 / Math.max(cropRect.width, cropRect.height));
  const canvas = source.ownerDocument.createElement("canvas");
  canvas.width = Math.ceil(cropRect.width * scale);
  canvas.height = Math.ceil(cropRect.height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (source instanceof HTMLIFrameElement) {
    const bitmap = await frameCrop(source, cropRect, scale);
    if (!bitmap) return null;
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
  }
  ctx.scale(scale, scale);
  ctx.translate(-cropRect.x, -cropRect.y);
  if (!(source instanceof HTMLIFrameElement))
    ctx.drawImage(source, 0, 0, bounds.width, bounds.height);
  ctx.beginPath();
  ctx.roundRect(
    rect.x + 1 / scale,
    rect.y + 1 / scale,
    rect.width - 2 / scale,
    rect.height - 2 / scale,
    5,
  );
  ctx.strokeStyle = "#fff";
  ctx.lineWidth = 4 / scale;
  ctx.stroke();
  ctx.strokeStyle = ink;
  ctx.lineWidth = 2 / scale;
  ctx.stroke();
  return { dataUrl: canvas.toDataURL(), width: canvas.width, height: canvas.height, cropRect };
}

function contentBounds(node: Source) {
  const bounds = node.getBoundingClientRect();
  if (!(node instanceof HTMLVideoElement) || !node.videoWidth || !node.videoHeight) return bounds;
  const scale = Math.min(bounds.width / node.videoWidth, bounds.height / node.videoHeight);
  const width = node.videoWidth * scale;
  const height = node.videoHeight * scale;
  return new DOMRect(
    bounds.left + (bounds.width - width) / 2,
    bounds.top + (bounds.height - height) / 2,
    width,
    height,
  );
}

function capture(root: HTMLElement, box: PreviewAnnotationRect) {
  const panel = root.getBoundingClientRect();
  const x = panel.left + box.x;
  const y = panel.top + box.y;
  const sources = root.parentElement?.querySelectorAll<Source>("canvas, img, iframe, video") ?? [];
  const source = Array.from(sources).find((node) => {
    if (node.closest("[inert]") || !node.checkVisibility()) return false;
    const r = contentBounds(node);
    return (
      r.left <= x + box.width / 2 &&
      r.right >= x + box.width / 2 &&
      r.top <= y + box.height / 2 &&
      r.bottom >= y + box.height / 2
    );
  });
  const bounds = source ? contentBounds(source) : panel;
  const start = { x: x - bounds.left, y: y - bounds.top };
  const rect = regionBox(start, { x: start.x + box.width, y: start.y + box.height }, bounds);
  const frame = source instanceof HTMLIFrameElement;
  const selection: RegionSelection = {
    rect,
    bounds,
    surface: frame || !source ? "viewport" : "rendered content",
    label:
      source instanceof HTMLCanvasElement
        ? source.getAttribute("aria-label")
        : source instanceof HTMLVideoElement
          ? source.currentTime.toFixed(2) + "s"
          : null,
    ...(frame && source.dataset.scrollY !== undefined
      ? { scroll: { x: Number(source.dataset.scrollX), y: Number(source.dataset.scrollY) } }
      : {}),
  };
  // Read video pixels at pointer-up. Cross-origin assets may permit coordinates only.
  const screenshot = source ? cropRegion(source, selection).catch(() => null) : null;
  return { selection, screenshot, id: nextFileCommentId() };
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
  const dragStart = useRef<(Point & { pointerId: number }) | null>(null);
  const editor = useRef<AssistantCitationCommentEditorHandle>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [box, setBox] = useState<PreviewAnnotationRect | null>(null);
  const [pick, setPick] = useState<ReturnType<typeof capture> | null>(null);

  const [setup, setSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  function point(e: PointerEvent<HTMLDivElement>, bounds: DOMRect) {
    return { x: e.clientX - bounds.left, y: e.clientY - bounds.top };
  }
  function drag(e: PointerEvent<HTMLDivElement>) {
    const start = dragStart.current;
    if (start?.pointerId !== e.pointerId) return;
    const bounds = e.currentTarget.getBoundingClientRect();
    const selection = regionBox(start, point(e, bounds), bounds);
    setBox(selection);
    return selection;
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
    if (!anchor.current) return;
    const annotation = regionAnnotation({
      id,
      path,
      comment: text,
      selection: pick.selection,
      screenshot,
      createdAt: new Date().toISOString(),
    });
    const store = useComposerDraftStore.getState();
    let image: ComposerImageAttachment | null = null;
    try {
      const result = capturePreviewAnnotationScreenshot(annotation);
      if (result.status === "captured" && screenshot) {
        const file = result.file;
        await readComposerImageBytes(file);
        if (!anchor.current) return;
        image = {
          id,
          type: "image",
          file,
          name: file.name,
          mimeType: file.type,
          sizeBytes: file.size,
          previewUrl: screenshot.dataUrl,
        };
        if (!store.addImages(target, [image], { allowDuplicates: true }).includes(id))
          return rejected();
      } else if (result.status === "failed") return rejected();
      store.addPreviewAnnotation(target, annotation);
      if (send && readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
        onSend?.(annotation, image);
      close();
    } catch {
      rejected();
    }
  }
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
        ref={(node) => {
          if (node && !pick) node.focus({ preventScroll: true });
        }}
        className="absolute inset-0 touch-none cursor-crosshair outline-none"
        onPointerDown={(e) => {
          if (e.button !== 0 || !e.isPrimary || busy || editor.current?.confirmDiscard()) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          const start = point(e, e.currentTarget.getBoundingClientRect());
          dragStart.current = { ...start, pointerId: e.pointerId };
          setBox({ ...start, width: 0, height: 0 });
          setPick(null);
          setError(false);
        }}
        onLostPointerCapture={(event) => {
          if (dragStart.current?.pointerId === event.pointerId && event.buttons !== 0)
            event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={drag}
        onPointerCancel={() => {
          dragStart.current = null;
          setBox(null);
        }}
        onPointerUp={(e) => {
          const b = drag(e);
          if (!b) return;
          dragStart.current = null;
          if (b.width < 5 || b.height < 5) {
            setBox(null);
            return;
          }
          if (e.currentTarget.parentElement) setPick(capture(e.currentTarget.parentElement, b));
        }}
      />
      {box && (
        <div
          ref={anchor}
          className="pointer-events-none absolute rounded-md"
          style={{
            left: box.x,
            top: box.y,
            width: box.width,
            height: box.height,
            boxShadow: `0 0 0 1px ${ink}, 0 0 0 3px #ffffffdc, 0 0 0 9999px rgb(0 0 0 / 24%)`,
          }}
        />
      )}
      {pick && box ? (
        <Popover open={!setup}>
          <PopoverPopup
            inert={busy}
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
              editorRef={editor}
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
        !box && (
          <div className="absolute top-3 left-1/2 -translate-x-1/2">
            <Button variant="glass" size="sm-pill" onClick={close}>
              <Scan className="size-3.5 text-muted-foreground" />
              {gt`Drag to select`}
              <Kbd>Esc</Kbd>
            </Button>
          </div>
        )
      )}
    </div>
  );
}
