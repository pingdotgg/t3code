import { classifyPingFile } from "@t3tools/client-runtime/state/ping-files";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PING_FILES_MAX_TEXT_PREVIEW_BYTES } from "@t3tools/contracts/pingFiles";
import type { TeamRelayAttachment } from "@t3tools/contracts/teamRelayChat";
import { T, useGT, useMessages } from "gt-react";
import { DownloadIcon, ForwardIcon, MessageSquareIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useEffectEvent, useState } from "react";

import { AudioPreview } from "../../files/AudioPreview";
import { Button } from "../../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../../ui/dialog";
import { Skeleton } from "../../ui/skeleton";
import { fetchPingTextPreview, mintPingFileUrl, type PingTextPreviewResult } from "./PingFilesHttp";

const PdfViewer = lazy(() => import("../../files/PdfViewer"));
const ReadOnlySourcePreview = lazy(() => import("../../files/ReadOnlySourcePreview"));

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Safe in-app preview dialog for Ping files: PDF (pdf.js canvas), video, audio, code/text
 * (bounded to 512 KiB, inert source view) and raster images. Uploaded HTML/SVG/XML are shown
 * strictly as source code and never execute script.
 */
export function PingFilesPreviewDialog({
  environmentId,
  attachment,
  onDownload,
  onShare,
  onJump,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly attachment: TeamRelayAttachment;
  readonly onDownload: () => void;
  readonly onShare?: (() => void) | undefined;
  readonly onJump?: (() => void) | undefined;
  readonly onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-4xl" data-ping-file-preview="">
        <DialogHeader>
          <DialogTitle>
            <span className="block truncate">{attachment.name}</span>
          </DialogTitle>
          <DialogDescription>
            {attachment.mime} · {formatSize(attachment.size)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="min-h-60">
          <PreviewBody
            key={`${environmentId}:${attachment.sha256}:${attachment.name}:${attachment.mime}`}
            environmentId={environmentId}
            attachment={attachment}
            onDownload={onDownload}
          />
        </DialogPanel>
        <DialogFooter>
          {onJump ? (
            <Button
              variant="outline"
              onClick={() => {
                onClose();
                onJump();
              }}
            >
              <MessageSquareIcon />
              <T>Jump to message</T>
            </Button>
          ) : null}
          {onShare ? (
            <Button variant="outline" onClick={onShare}>
              <ForwardIcon />
              <T>Share</T>
            </Button>
          ) : null}
          <Button variant="outline" onClick={onDownload}>
            <DownloadIcon />
            <T>Download</T>
          </Button>
          <Button onClick={onClose}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function PreviewBody({
  environmentId,
  attachment,
  onDownload,
}: {
  readonly environmentId: EnvironmentId;
  readonly attachment: TeamRelayAttachment;
  readonly onDownload: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const category = classifyPingFile(attachment);
  const needsUrl =
    category === "pdf" || category === "video" || category === "audio" || category === "image";
  const needsText = category === "code" || category === "text";

  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [textPreview, setTextPreview] = useState<PingTextPreviewResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(needsUrl || needsText);

  const load = useEffectEvent((signal: AbortSignal) => {
    if (needsUrl) {
      void mintPingFileUrl(environmentId, {
        sha256: attachment.sha256,
        name: attachment.name,
        mime: attachment.mime,
      }).then((url) => {
        if (signal.aborted) return;
        setLoading(false);
        if (url) setStreamUrl(url);
        else setError(gt`Could not open a preview for this file.`);
      });
    } else if (needsText) {
      void fetchPingTextPreview(environmentId, attachment, messages, signal)
        .then((result) => {
          if (signal.aborted) return;
          setLoading(false);
          setTextPreview(result);
        })
        .catch((cause: unknown) => {
          if (signal.aborted) return;
          setLoading(false);
          setError(cause instanceof Error ? cause.message : gt`Could not load this file.`);
        });
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Fetches the signed streaming URL or bounded text preview on mount; keyed by attachment identity so changes remount cleanly.
  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => controller.abort();
  }, []);

  if (loading) {
    return (
      <div className="grid gap-2 py-6" aria-busy="true">
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }
  if (error) {
    return (
      <div className="grid justify-items-start gap-2 rounded-lg border p-4" role="alert">
        <p className="text-destructive text-sm">{error}</p>
        <Button size="xs" variant="outline" onClick={onDownload}>
          <DownloadIcon />
          <T>Download file</T>
        </Button>
      </div>
    );
  }
  if (category === "pdf" && streamUrl) {
    return (
      <div className="flex h-[70vh] min-h-96 overflow-hidden rounded-lg border bg-background">
        <Suspense fallback={<Skeleton className="h-full w-full" />}>
          <PdfViewer
            src={streamUrl}
            title={attachment.name}
            positionKey={`ping:${environmentId}:${attachment.sha256}`}
          />
        </Suspense>
      </div>
    );
  }
  if (category === "video" && streamUrl) {
    return (
      <div className="flex items-center justify-center overflow-hidden rounded-lg border bg-black">
        <video
          controls
          preload="metadata"
          playsInline
          src={streamUrl}
          aria-label={attachment.name}
          className="max-h-[70vh] w-full"
        />
      </div>
    );
  }
  if (category === "audio" && streamUrl) {
    return (
      <div className="rounded-lg border bg-messaging-elevated">
        <AudioPreview src={streamUrl} name={attachment.name} />
      </div>
    );
  }
  if (category === "image" && streamUrl) {
    return (
      <div className="flex items-center justify-center overflow-hidden rounded-lg border bg-messaging-elevated p-2">
        <img
          src={streamUrl}
          alt={attachment.name}
          className="max-h-[70vh] max-w-full object-contain"
        />
      </div>
    );
  }
  if (needsText && textPreview) {
    if (textPreview.binary) {
      return (
        <div className="grid justify-items-start gap-2 rounded-lg border p-4">
          <p className="text-messaging-muted text-sm">
            <T>This file contains binary data and can't be shown as text.</T>
          </p>
          <Button size="xs" variant="outline" onClick={onDownload}>
            <DownloadIcon />
            <T>Download file</T>
          </Button>
        </div>
      );
    }
    return (
      <div className="grid gap-2">
        {textPreview.truncated ? (
          <p className="rounded-md border bg-muted/40 px-3 py-1.5 text-messaging-muted text-xs">
            {gt`Showing the first ${{ kb: Math.round(PING_FILES_MAX_TEXT_PREVIEW_BYTES / 1024) }} KB. Download the file to read all of it.`}
          </p>
        ) : null}
        <div className="max-h-[65vh] overflow-auto rounded-lg border bg-background">
          <Suspense fallback={<Skeleton className="h-64 w-full" />}>
            <ReadOnlySourcePreview
              name={attachment.name}
              text={textPreview.text}
              cacheKey={`ping:${attachment.sha256}`}
            />
          </Suspense>
        </div>
      </div>
    );
  }
  return (
    <div className="grid justify-items-start gap-2 rounded-lg border p-4">
      <p className="text-messaging-muted text-sm">
        <T>No inline preview is available for this file type.</T>
      </p>
      <Button size="xs" variant="outline" onClick={onDownload}>
        <DownloadIcon />
        <T>Download file</T>
      </Button>
    </div>
  );
}
