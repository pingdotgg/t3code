import type { TeamRelayAttachment } from "@t3tools/contracts/teamRelayChat";
import { useGT } from "gt-react";
import { FileIcon, FileImageIcon, FileTextIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import type { ExpandedImageItem } from "../chat/ExpandedImagePreview";
import { Skeleton } from "../ui/skeleton";
import {
  fitPreview,
  isPreviewableImage,
  type TeamRelayImagePreview,
} from "./teamRelayImagePreview.logic";

export interface TeamRelayImagePreviewSource {
  /** Downloads, checks and decodes an image once per session; null when it can't be shown. */
  readonly load: (attachment: TeamRelayAttachment) => Promise<TeamRelayImagePreview | null>;
  /** What an earlier load settled on, so a row scrolled back into view keeps its size. */
  readonly cached: (attachment: TeamRelayAttachment) => TeamRelayImagePreview | null | undefined;
}

type Shown = { readonly url: string; readonly width: number; readonly height: number } | "failed";

/** One image: its own aspect within 360×360. Several: square tiles, two to a row. */
const SINGLE_SKELETON = { width: 320, height: 240 };
const TILE = 178;

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileKind(attachment: TeamRelayAttachment) {
  const extension = attachment.name.includes(".") ? attachment.name.split(".").at(-1)! : "";
  return extension.toUpperCase().slice(0, 6) || attachment.mime.split("/").at(-1)!.toUpperCase();
}

/** True once the element comes near the viewport; it stays true. */
function useNearViewport(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Only an IntersectionObserver knows when a virtualized row scrolls near the viewport; it is disconnected on unmount or once seen.
  useEffect(() => {
    const element = ref.current;
    if (!enabled || near || !element) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: "400px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [enabled, near]);
  return { ref, near };
}

/** Object URLs for this row's images, made from the session cache and revoked on unmount. */
function useImageUrls(
  images: ReadonlyArray<TeamRelayAttachment>,
  near: boolean,
  source: TeamRelayImagePreviewSource | undefined,
) {
  const [shown, setShown] = useState<Readonly<Record<string, Shown>>>({});
  // Reads the latest files and loader; a re-render with the same files must not refetch.
  const start = useEffectEvent((isLive: () => boolean, urls: string[]) => {
    for (const attachment of images) {
      void (source ? source.load(attachment) : Promise.resolve(null)).then((preview) => {
        if (!isLive()) return;
        let next: Shown = "failed";
        if (preview) {
          const url = URL.createObjectURL(preview.blob);
          urls.push(url);
          next = { url, width: preview.width, height: preview.height };
        }
        setShown((current) => ({ ...current, [attachment.sha256]: next }));
      });
    }
  });
  const imageKey = images.map((image) => image.sha256).join(",");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Image bytes arrive from an async download once the row is near the viewport; the object URLs made for them must be revoked when the row unmounts.
  useEffect(() => {
    if (!near || imageKey === "") return;
    let live = true;
    const urls: string[] = [];
    start(() => live, urls);
    return () => {
      live = false;
      for (const url of urls) URL.revokeObjectURL(url);
      setShown({});
    };
  }, [near, imageKey]);
  return shown;
}

function AttachmentCard({
  attachment,
  onDownload,
}: {
  readonly attachment: TeamRelayAttachment;
  readonly onDownload: (attachment: TeamRelayAttachment) => void;
}) {
  const gt = useGT();
  const Icon = attachment.mime.startsWith("image/")
    ? FileImageIcon
    : attachment.mime.startsWith("text/") || attachment.mime === "application/pdf"
      ? FileTextIcon
      : FileIcon;
  return (
    <button
      type="button"
      aria-label={gt`Download ${{ name: attachment.name }}`}
      className="flex w-72 max-w-full items-center gap-3 rounded-lg border bg-messaging-elevated px-3 py-2 text-start outline-none hover:border-input hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      onClick={() => onDownload(attachment)}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-info/10 text-info-foreground">
        <Icon aria-hidden className="size-5" />
      </span>
      <span className="grid min-w-0">
        <span className="truncate font-semibold text-sm">{attachment.name}</span>
        <span className="text-messaging-muted text-xs">
          {fileKind(attachment)} · {formatSize(attachment.size)}
        </span>
      </span>
    </button>
  );
}

function saveObjectUrl(url: string, name: string) {
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
}

export function TeamRelayAttachments({
  attachments,
  onDownload,
  previews,
}: {
  readonly attachments: ReadonlyArray<TeamRelayAttachment>;
  readonly onDownload: (attachment: TeamRelayAttachment) => void;
  readonly previews?: TeamRelayImagePreviewSource | undefined;
}) {
  const gt = useGT();
  const candidates = previews ? attachments.filter(isPreviewableImage) : [];
  const { ref, near } = useNearViewport(candidates.length > 0);
  const shown = useImageUrls(candidates, near, previews);
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  const state = (attachment: TeamRelayAttachment) => {
    const current = shown[attachment.sha256];
    if (current !== undefined) return current;
    const cached = previews?.cached(attachment);
    return cached === null ? ("failed" as const) : (cached ?? null);
  };
  const images = candidates.filter((attachment) => state(attachment) !== "failed");
  const cards = attachments.filter((attachment) => !images.includes(attachment));
  const ready = images.flatMap((attachment) => {
    const current = shown[attachment.sha256];
    return current && current !== "failed" ? [{ attachment, url: current.url }] : [];
  });
  const lightbox: ExpandedImageItem[] = ready.map(({ attachment, url }) => ({
    src: url,
    name: attachment.name,
    mimeType: attachment.mime,
  }));
  const single = images.length === 1;

  return (
    <>
      {images.length > 0 ? (
        <div
          ref={ref}
          className={cn("mt-1 grid w-fit max-w-full gap-1", single ? "grid-cols-1" : "grid-cols-2")}
        >
          {images.map((attachment) => {
            const current = state(attachment);
            const size =
              current && current !== "failed"
                ? single
                  ? fitPreview(current.width, current.height)
                  : { width: TILE, height: TILE }
                : single
                  ? SINGLE_SKELETON
                  : { width: TILE, height: TILE };
            const url = current && current !== "failed" && "url" in current ? current.url : null;
            const box = { width: size.width, height: size.height, maxWidth: "100%" };
            if (url === null) {
              return (
                <Skeleton
                  key={attachment.sha256}
                  shape="card"
                  role="img"
                  aria-label={gt`Loading image ${{ name: attachment.name }}`}
                  style={box}
                />
              );
            }
            const index = ready.findIndex((entry) => entry.attachment === attachment);
            return (
              <button
                key={attachment.sha256}
                type="button"
                aria-label={gt`Open image ${{ name: attachment.name }}`}
                // The message's context menu reads these to copy or save this image.
                data-relay-image={attachment.name}
                className="overflow-hidden rounded-lg border bg-messaging-elevated outline-none hover:border-input focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
                style={box}
                onClick={() => setOpenIndex(index)}
              >
                <img
                  src={url}
                  alt={attachment.name}
                  draggable={false}
                  className={cn("size-full", single ? "object-contain" : "object-cover")}
                />
              </button>
            );
          })}
        </div>
      ) : null}
      {cards.length > 0 ? (
        <div className="mt-1 flex flex-wrap gap-2">
          {cards.map((attachment) => (
            <AttachmentCard
              key={attachment.sha256}
              attachment={attachment}
              onDownload={onDownload}
            />
          ))}
        </div>
      ) : null}
      {openIndex !== null && lightbox.length > 0 ? (
        <ExpandedImageDialog
          preview={{ images: lightbox, index: Math.min(openIndex, lightbox.length - 1) }}
          onClose={() => setOpenIndex(null)}
          onDownload={(item) => item.src && saveObjectUrl(item.src, item.name)}
        />
      ) : null}
    </>
  );
}
