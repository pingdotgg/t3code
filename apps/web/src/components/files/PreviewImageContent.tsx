import { useMessages, useGT } from "gt-react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { MaximizeIcon, MinusIcon, PlusIcon, ScanIcon } from "lucide-react";
import { ExpandedImageDialog } from "~/components/chat/ExpandedImageDialog";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { observeResize } from "~/lib/observeResize";
import { AttachmentImage } from "../media/AttachmentImage";
import { cancelDetachedImage } from "../media/cancelDetachedImage";
import type { MediaActionSource } from "../media/MediaActions";
import { FileSurfaceAction, FileSurfaceFailure } from "./fileSurfaceChrome";
import { previewDownloadFailure, type PreviewFailure } from "./previewFailure";
import { previewErrorText } from "./previewFailureMessages";

const MIN_ZOOM = 0.05;

export default function PreviewImageContent(props: {
  readonly src: string;
  readonly name: string;
  readonly mimeType?: string;
  readonly onError?: (message: string) => void;
  readonly isLocalFile?: boolean;
  /** Lets the expanded image's Save reach the file by identity instead of the loaded URL. */
  readonly asset?: MediaActionSource["asset"];
}) {
  const m = useMessages();
  const gt = useGT();
  const sizeFormat = new Intl.NumberFormat(useFormattingLocale());
  const [error, setError] = useState<string | null>(null);
  const [downloadTooLarge, setDownloadTooLarge] = useState<PreviewFailure | null>(null);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway || props.src.startsWith("blob:");
  const [expanded, setExpanded] = useState(false);
  const [natural, setNatural] = useState({ width: 0, height: 0, src: props.src });
  const [viewport, setViewport] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the image viewport before paint and observe resizes to keep fit-to-view scaling accurate.
  useLayoutEffect(() => {
    if (error) return;
    const node = ref.current;
    if (!node) return;
    // clientWidth rounds a fractional pane size up, and an image fitted to it overflows the pane.
    // The computed size keeps the fraction; it reads "auto" while an ancestor is display:none.
    const update = () => {
      const size = getComputedStyle(node);
      setViewport({
        width: Math.floor(Number.parseFloat(size.width) || 0),
        height: Math.floor(Number.parseFloat(size.height) || 0),
      });
    };
    update();
    return observeResize(node, update);
  }, [error]);
  const fit =
    natural.width && viewport
      ? Math.min(
          1,
          Math.max(1, viewport.width - 32) / natural.width,
          Math.max(1, viewport.height - 32) / natural.height,
        )
      : 1;
  const scale = zoom ?? fit;
  // Several pinch events can land before a render, so each one scales the pending zoom.
  const changeZoom = (factor: number) =>
    setZoom((current) => {
      const from = current ?? fit;
      // Fit can be below the manual minimum. Zooming out must not enlarge the image or leave fit.
      if (factor === 1 || (factor < 1 && from <= MIN_ZOOM)) return current;
      return Math.max(MIN_ZOOM, Math.min(8, from * factor));
    });
  // A trackpad pinch arrives as a ctrl wheel (Chromium, Electron) or as gesture events with a
  // cumulative scale (Safari). Without these the browser zooms the whole app instead of the image.
  const gestureScale = useRef(1);
  const wheelZoom = useEffectEvent((event: WheelEvent) => {
    if (!event.ctrlKey || !natural.width) return;
    event.preventDefault();
    changeZoom(Math.exp(-Math.max(-25, Math.min(25, event.deltaY)) / 100));
  });
  const gestureZoom = useEffectEvent((event: Event) => {
    if (!natural.width) return;
    event.preventDefault();
    const next = (event as Event & { scale?: number }).scale;
    if (typeof next !== "number" || !Number.isFinite(next) || next <= 0) return;
    if (event.type === "gesturechange") changeZoom(next / gestureScale.current);
    gestureScale.current = next;
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- React wheel listeners are passive and React has no gesture events, so only native listeners can stop a pinch from zooming the page.
  useEffect(() => {
    if (error) return;
    const node = ref.current;
    if (!node) return;
    const onWheel = (event: WheelEvent) => wheelZoom(event);
    const onGesture = (event: Event) => gestureZoom(event);
    node.addEventListener("wheel", onWheel, { passive: false });
    node.addEventListener("gesturestart", onGesture, { passive: false });
    node.addEventListener("gesturechange", onGesture, { passive: false });
    return () => {
      node.removeEventListener("wheel", onWheel);
      node.removeEventListener("gesturestart", onGesture);
      node.removeEventListener("gesturechange", onGesture);
    };
  }, [error]);
  if (error)
    return (
      <FileSurfaceFailure
        message={error}
        downloadSize={{ src: props.src, sizeBytes: downloadTooLarge?.sizeBytes }}
        onLoadAnyway={
          downloadTooLarge && !allowLargeFile
            ? () => {
                setError(null);
                setDownloadTooLarge(null);
                setLoadAnyway(true);
              }
            : undefined
        }
      />
    );
  return (
    <>
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-1 text-xs text-muted-foreground">
        <span className="tabular-nums">
          {natural.width
            ? `${sizeFormat.format(natural.width)} × ${sizeFormat.format(natural.height)}`
            : gt`Loading image…`}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          <FileSurfaceAction
            label={gt`Zoom out`}
            disabled={!natural.width || scale <= MIN_ZOOM}
            onPress={() => changeZoom(1 / 1.25)}
          >
            <MinusIcon className="size-3.5" />
          </FileSurfaceAction>
          <span className="min-w-10 text-center tabular-nums">{Math.round(scale * 100)}%</span>
          <FileSurfaceAction
            label={gt`Zoom in`}
            disabled={!natural.width || scale >= 8}
            onPress={() => changeZoom(1.25)}
          >
            <PlusIcon className="size-3.5" />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt`Fit image`}
            pressed={zoom === null}
            onPress={() => setZoom(null)}
          >
            <ScanIcon className="size-3.5" />
          </FileSurfaceAction>
          <FileSurfaceAction
            label={gt`Actual image size`}
            pressed={zoom === 1}
            onPress={() => setZoom(1)}
          >
            <MaximizeIcon className="size-3.5" />
          </FileSurfaceAction>
        </div>
      </div>
      <div ref={ref} className="min-h-0 flex-1 overflow-auto">
        <div
          className="flex min-h-full min-w-full items-center justify-center p-4"
          style={{
            width: natural.width ? natural.width * scale + 32 : undefined,
            height: natural.height ? natural.height * scale + 32 : undefined,
          }}
        >
          <button
            type="button"
            aria-label={gt`Zoom ${{ name: props.name }}`}
            className="shrink-0 cursor-zoom-in"
            onClick={() => setExpanded(true)}
          >
            <AttachmentImage
              ref={cancelDetachedImage}
              name={props.name}
              mimeType={props.mimeType}
              // A discarded render never mounts, so it cannot cancel a download it started.
              src={viewport ? props.src : undefined}
              allowLargeFile={allowLargeFile}
              alt={props.name}
              className="block max-w-none"
              // A cached image has its natural size before onLoad runs, so it stays at 0x0 until the
              // fit scale is known instead of painting at full size for a frame.
              style={
                natural.width
                  ? { width: natural.width * scale, height: natural.height * scale }
                  : { width: 0, height: 0 }
              }
              onLoad={(event) =>
                setNatural({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                  src: event.currentTarget.currentSrc,
                })
              }
              onError={() => {
                const message = gt`Unable to load image.`;
                setError(message);
                props.onError?.(message);
              }}
              onDecodeError={(cause) => {
                const tooLarge = previewDownloadFailure(cause);
                const message = previewErrorText(cause, gt`Unable to load image.`, m);
                setDownloadTooLarge(tooLarge);
                setError(message);
                if (!tooLarge) props.onError?.(message);
              }}
            />
          </button>
        </div>
      </div>
      {expanded ? (
        <ExpandedImageDialog
          preview={{
            images: [
              {
                src: natural.src,
                name: props.name,
                ...(props.mimeType ? { mimeType: props.mimeType } : {}),
                actionsSource: {
                  kind: "image",
                  name: props.name,
                  src: props.src,
                  copyImageSrc: natural.src,
                  ...(props.asset ? { asset: props.asset } : {}),
                },
              },
            ],
            index: 0,
          }}
          onClose={() => setExpanded(false)}
        />
      ) : null}
    </>
  );
}
