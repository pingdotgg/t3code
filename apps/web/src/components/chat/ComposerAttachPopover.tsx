import {
  attachmentAddLabel,
  buildDesktopAttachTiles,
  toggleSelection,
  type DesktopAttachTile,
} from "@t3tools/client-runtime/attachment-picker";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts/chatAttachment";
import type { DesktopRecentMediaItem } from "@t3tools/contracts/ipc";
import { T, useGT, useMessages } from "gt-react";
import {
  CameraIcon,
  CheckIcon,
  ClipboardIcon,
  FileIcon,
  FilmIcon,
  FolderIcon,
  LockIcon,
  PaperclipIcon,
  PlayIcon,
  UploadIcon,
  XIcon,
} from "lucide-react";
import { type DragEvent, useEffect, useRef, useState } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useComposerMenuProps } from "./composerEventScope";

const RECENT_MEDIA_LIMIT = 15;

function isRecentVideoItem(item: DesktopRecentMediaItem): boolean {
  return item.mediaKind === "video" || item.mimeType.toLowerCase().startsWith("video/");
}

async function fetchDesktopRecentMedia(
  includeVideos: boolean,
): Promise<readonly DesktopRecentMediaItem[]> {
  const listFn = window.desktopBridge?.listRecentMedia;
  if (!listFn) return [];
  try {
    return await listFn({ limit: RECENT_MEDIA_LIMIT, includeVideos });
  } catch {
    return [];
  }
}

async function loadSelectedRecentMediaFiles(
  ids: readonly string[],
): Promise<{ readonly files: readonly File[]; readonly failedCount: number }> {
  const readFn = window.desktopBridge?.readRecentMediaFile;
  if (!readFn || ids.length === 0) return { files: [], failedCount: 0 };
  const loaded: File[] = [];
  let failedCount = 0;
  for (const id of ids) {
    try {
      const result = await readFn(id);
      if (!result) {
        failedCount += 1;
        continue;
      }
      const bytes =
        result.bytes instanceof Uint8Array && result.bytes.buffer instanceof ArrayBuffer
          ? (result.bytes as Uint8Array<ArrayBuffer>)
          : Uint8Array.from(result.bytes);
      loaded.push(new File([bytes], result.name, { type: result.mimeType }));
    } catch {
      failedCount += 1;
    }
  }
  return { files: loaded, failedCount };
}

async function openWebcamStream(ownerWindow: Window): Promise<MediaStream | null> {
  const mediaDevices = ownerWindow.navigator?.mediaDevices;
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") return null;
  try {
    return await mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false,
    });
  } catch {
    return null;
  }
}

function stopMediaStream(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) track.stop();
}

async function captureVideoFrameAsFile(video: HTMLVideoElement): Promise<File | null> {
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (width <= 0 || height <= 0) return null;
  const canvas = video.ownerDocument.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return null;
  context.drawImage(video, 0, 0, width, height);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob((next) => resolve(next), "image/jpeg", 0.85),
  );
  if (!blob) return null;
  return new File([blob], `photo-${Date.now()}.jpg`, { type: "image/jpeg" });
}

function ActionSquareTile(props: {
  readonly testId: string;
  readonly label: string;
  readonly ariaLabel: string;
  readonly icon: React.ReactNode;
  readonly disabled?: boolean | undefined;
  readonly onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="compact"
      data-testid={props.testId}
      aria-label={props.ariaLabel}
      disabled={props.disabled}
      onClick={props.onClick}
      className="h-auto aspect-square flex-col"
    >
      {props.icon}
      <span className="max-w-full truncate">{props.label}</span>
    </Button>
  );
}

function InlineWebcamCapture(props: {
  readonly onCapture: (file: File) => void;
  readonly onCancel: () => void;
}) {
  const ownerWindow = useOwnerWindow();
  const videoRef = useRef<HTMLVideoElement>(null);
  const mountedRef = useRef(true);
  const [status, setStatus] = useState<"starting" | "ready" | "error">("starting");
  const [capturing, setCapturing] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the webcam MediaStream lifecycle only while the user explicitly activated Camera capture
  useEffect(() => {
    mountedRef.current = true;
    let active = true;
    let stream: MediaStream | null = null;
    void openWebcamStream(ownerWindow).then((opened) => {
      if (!active) {
        stopMediaStream(opened);
        return;
      }
      if (!opened) {
        setStatus("error");
        return;
      }
      stream = opened;
      const video = videoRef.current;
      if (video) {
        video.srcObject = opened;
        void video.play().catch(() => undefined);
      }
      setStatus("ready");
    });
    return () => {
      mountedRef.current = false;
      active = false;
      stopMediaStream(stream);
    };
  }, [ownerWindow]);

  const handleSnap = () => {
    const video = videoRef.current;
    if (!video || capturing || status !== "ready") return;
    setCapturing(true);
    void captureVideoFrameAsFile(video).then((file) => {
      if (!mountedRef.current) return;
      setCapturing(false);
      if (file) props.onCapture(file);
    });
  };

  return (
    <div className="flex flex-col gap-2.5 p-3">
      <div className="relative aspect-video w-full overflow-hidden rounded-xl bg-black">
        <video ref={videoRef} autoPlay playsInline muted className="size-full object-cover" />
        {status === "error" ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 px-4 text-center text-xs text-white/80">
            <CameraIcon className="size-5 opacity-80" />
            <span>
              <T>Camera unavailable or permission denied.</T>
            </span>
          </div>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-2">
        <Button type="button" variant="ghost" size="sm" onClick={props.onCancel}>
          <T>Back</T>
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={status !== "ready" || capturing}
          onClick={handleSnap}
        >
          <CameraIcon className="size-3.5" />
          <T>Take Photo</T>
        </Button>
      </div>
    </div>
  );
}

export function ComposerAttachPopover(props: {
  readonly allowVideos?: boolean | undefined;
  readonly onOpenPicker: () => void;
  readonly onPickFiles?: ((files: File[]) => void) | undefined;
  readonly onPickFolder?: (() => void) | undefined;
  readonly onAddSecret?: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const ownerWindow = useOwnerWindow();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useState(false);
  const [recentMedia, setRecentMedia] = useState<readonly DesktopRecentMediaItem[]>([]);
  const [loadingRecent, setLoadingRecent] = useState(false);
  const [selection, setSelection] = useState<readonly string[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [readError, setReadError] = useState<string | null>(null);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const allowVideos = props.allowVideos === true;
  const hasDesktopRecentMedia =
    props.onPickFiles !== undefined && typeof window.desktopBridge?.listRecentMedia === "function";
  const supportsCamera =
    props.onPickFiles !== undefined &&
    typeof ownerWindow.navigator?.mediaDevices?.getUserMedia === "function";

  const actionTiles = buildDesktopAttachTiles({
    supportsFiles: true,
    supportsFolder: props.onPickFolder !== undefined,
    supportsSecret: props.onAddSecret !== undefined,
    supportsCamera,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads fresh recent Mac/Desktop screenshots, videos, and clipboard image whenever the popover opens
  useEffect(() => {
    if (!open || !hasDesktopRecentMedia) return;
    let active = true;
    void fetchDesktopRecentMedia(allowVideos).then((items) => {
      if (!active) return;
      setRecentMedia(items);
      setLoadingRecent(false);
    });
    return () => {
      active = false;
    };
  }, [open, hasDesktopRecentMedia, allowVideos]);

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    setReadError(null);
    if (nextOpen) {
      if (hasDesktopRecentMedia) setLoadingRecent(true);
    } else {
      setSelection([]);
      setCameraOpen(false);
      setDragOver(false);
    }
  };

  const handleBrowseFiles = () => {
    handleOpenChange(false);
    props.onOpenPicker();
  };

  const handlePickFolder = () => {
    handleOpenChange(false);
    props.onPickFolder?.();
  };

  const handleOpenSecret = () => {
    handleOpenChange(false);
    props.onAddSecret?.();
  };

  const handleAttachSelected = (ids: readonly string[] = selection) => {
    if (attaching || ids.length === 0 || !props.onPickFiles) return;
    setAttaching(true);
    setReadError(null);
    void loadSelectedRecentMediaFiles(ids).then(({ files, failedCount }) => {
      setAttaching(false);
      if (files.length > 0) {
        props.onPickFiles?.([...files]);
      }
      if (failedCount > 0) {
        setReadError(
          files.length > 0
            ? gt`Some selected items couldn’t be read.`
            : gt`Selected items couldn’t be read.`,
        );
        if (files.length > 0) setSelection([]);
        return;
      }
      handleOpenChange(false);
    });
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    setDragOver(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0 && props.onPickFiles) {
      props.onPickFiles(files);
      handleOpenChange(false);
    }
  };

  const renderActionTile = (tile: DesktopAttachTile) => {
    switch (tile) {
      case "files":
        return (
          <ActionSquareTile
            key="files"
            testId="attach-tile-files"
            label={gt({ context: "noun, button opening the files picker" })`Files`}
            ariaLabel={gt`Choose Files`}
            icon={<FileIcon className="size-4 text-foreground" />}
            onClick={handleBrowseFiles}
          />
        );
      case "folder":
        return (
          <ActionSquareTile
            key="folder"
            testId="attach-tile-folder"
            label={gt({ context: "noun, button opening the folder picker" })`Folder`}
            ariaLabel={gt`Choose Folder`}
            icon={<FolderIcon className="size-4 text-foreground" />}
            onClick={handlePickFolder}
          />
        );
      case "secret":
        return (
          <ActionSquareTile
            key="secret"
            testId="attach-tile-secret"
            label={gt({ context: "noun, button opening the add secret sheet" })`Secret`}
            ariaLabel={gt`Add Secret`}
            icon={<LockIcon className="size-4 text-foreground" />}
            onClick={handleOpenSecret}
          />
        );
      case "camera":
        return (
          <ActionSquareTile
            key="camera"
            testId="attach-tile-camera"
            label={gt`Camera`}
            ariaLabel={gt`Take Photo`}
            icon={<CameraIcon className="size-4 text-foreground" />}
            onClick={() => setCameraOpen(true)}
          />
        );
    }
  };

  const selectedMediaCounts = (() => {
    const byId = new Map(recentMedia.map((item) => [item.id, item]));
    let photos = 0;
    let videos = 0;
    for (const id of selection) {
      const item = byId.get(id);
      if (item && isRecentVideoItem(item)) videos += 1;
      else photos += 1;
    }
    return { photos, videos };
  })();

  const triggerLabel = gt({ context: "verb, sheet title for attaching photos and files" })`Attach`;
  const gridColsClass =
    actionTiles.length >= 4
      ? "grid-cols-4"
      : actionTiles.length === 3
        ? "grid-cols-3"
        : actionTiles.length === 2
          ? "grid-cols-2"
          : "grid-cols-1";

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <SharedTooltipTrigger
        render={
          <PopoverTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onPointerDown={(event) => event.preventDefault()}
                aria-label={triggerLabel}
                data-testid="composer-attach-trigger"
              />
            }
          />
        }
        label={triggerLabel}
      >
        {/* The clip's weight sits in its upper loop; 1px down reads as centered on the row. */}
        <PaperclipIcon className="translate-y-px" />
      </SharedTooltipTrigger>
      <PopoverPopup
        side="top"
        align="start"
        width="md"
        padding="none"
        {...composerFloatingLayerProps}
      >
        <div
          data-testid="composer-attach-popover"
          onDragOver={(event) => {
            if (!props.onPickFiles) return;
            event.preventDefault();
            if (!dragOver) setDragOver(true);
          }}
          onDragLeave={(event) => {
            const related = event.relatedTarget as Node | null;
            if (related && event.currentTarget.contains(related)) return;
            setDragOver(false);
          }}
          onDrop={handleDrop}
          className={cn(
            "flex w-full flex-col overflow-hidden",
            dragOver && "ring-2 ring-inset ring-primary/70",
          )}
        >
          {/* Plain header bar under the top edge: Close/Attach title + quiet Browse button. */}
          <div className="flex items-center justify-between border-b border-border/60 px-3 py-2">
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={gt`Close`}
                onClick={() => handleOpenChange(false)}
              >
                <XIcon className="size-3.5" />
              </Button>
              <span className="text-sm font-semibold text-foreground">
                <T context="verb, sheet title for attaching photos and files">Attach</T>
              </span>
            </div>
            <Button type="button" variant="ghost" size="xs" onClick={handleBrowseFiles}>
              <T context="verb, button opening the native file browser">Browse…</T>
            </Button>
          </div>

          {cameraOpen ? (
            <InlineWebcamCapture
              onCancel={() => setCameraOpen(false)}
              onCapture={(file) => {
                props.onPickFiles?.([file]);
                handleOpenChange(false);
              }}
            />
          ) : (
            <div className="flex flex-col gap-3 p-3">
              {/* Row 1 leading square action tiles matching mobile's calm grid layout. */}
              <div className={cn("grid gap-2", gridColsClass)}>
                {actionTiles.map(renderActionTile)}
              </div>

              {/* Recent Mac/Desktop screenshots, downloads, and clipboard image grid. */}
              {hasDesktopRecentMedia ? (
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between px-0.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {allowVideos ? (
                        <T>Recent media & screenshots</T>
                      ) : (
                        <T>Recent images & screenshots</T>
                      )}
                    </span>
                    {selection.length > 0 ? (
                      <span className="text-xs text-muted-foreground">
                        {selection.length}/{PROVIDER_SEND_TURN_MAX_ATTACHMENTS}
                      </span>
                    ) : null}
                  </div>
                  {loadingRecent && recentMedia.length === 0 ? (
                    <div className="grid grid-cols-3 gap-1.5">
                      {[0, 1, 2].map((index) => (
                        <div
                          key={index}
                          className="aspect-square rounded-lg bg-muted/50 animate-pulse"
                        />
                      ))}
                    </div>
                  ) : recentMedia.length > 0 ? (
                    <div className="grid max-h-56 grid-cols-3 gap-1.5 overflow-y-auto pr-0.5">
                      {recentMedia.map((item) => {
                        const order = selection.indexOf(item.id) + 1;
                        const selected = order > 0;
                        const isVideo = isRecentVideoItem(item);
                        return (
                          <button
                            key={item.id}
                            type="button"
                            data-testid="attach-recent-media-tile"
                            aria-label={item.name}
                            aria-pressed={selected}
                            onClick={() => {
                              setReadError(null);
                              setSelection((current) =>
                                toggleSelection(
                                  current,
                                  item.id,
                                  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
                                ),
                              );
                            }}
                            onDoubleClick={() => handleAttachSelected([item.id])}
                            className={cn(
                              "group relative aspect-square overflow-hidden rounded-lg bg-muted/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                              selected && "ring-2 ring-inset ring-primary",
                            )}
                          >
                            {item.thumbnailDataUrl ? (
                              <img
                                src={item.thumbnailDataUrl}
                                alt=""
                                className="size-full object-cover transition-transform duration-150 group-hover:scale-105"
                              />
                            ) : (
                              <div className="flex size-full flex-col items-center justify-center gap-1 bg-muted/80 px-2 text-muted-foreground">
                                <FilmIcon className="size-5 shrink-0" />
                                <span className="max-w-full truncate text-3xs font-medium">
                                  {item.name}
                                </span>
                              </div>
                            )}
                            {selected ? (
                              <span className="pointer-events-none absolute inset-0 bg-black/20" />
                            ) : null}
                            {item.source === "clipboard" ? (
                              <span className="pointer-events-none absolute bottom-1 left-1 flex items-center gap-0.5 rounded bg-black/65 px-1.5 py-0.5 text-3xs font-medium text-white">
                                <ClipboardIcon className="size-2.5" />
                                <T>Clipboard</T>
                              </span>
                            ) : null}
                            {isVideo ? (
                              <span
                                data-testid="attach-recent-video-badge"
                                className="pointer-events-none absolute right-1 bottom-1 flex items-center gap-0.5 rounded bg-black/70 px-1.5 py-0.5 text-3xs font-medium text-white"
                              >
                                <PlayIcon className="size-2.5 fill-current" />
                                <T>Video</T>
                              </span>
                            ) : null}
                            <span
                              className={cn(
                                "pointer-events-none absolute top-1.5 right-1.5 flex size-5 items-center justify-center rounded-full border-2 border-white text-2xs font-semibold text-white",
                                selected ? "bg-primary" : "bg-black/30",
                              )}
                            >
                              {selected ? order : null}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={handleBrowseFiles}
                      className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 px-3 py-4 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    >
                      <UploadIcon className="size-3.5" />
                      <span>
                        <T>Drop files here or click to browse</T>
                      </span>
                    </button>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleBrowseFiles}
                  className="flex items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 px-3 py-3.5 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <UploadIcon className="size-3.5" />
                  <span>
                    <T>Drop files here or paste images</T>
                  </span>
                </button>
              )}

              {readError ? (
                <p
                  role="alert"
                  data-testid="attach-read-error"
                  className="px-0.5 text-xs text-destructive"
                >
                  {readError}
                </p>
              ) : null}

              {selection.length > 0 ? (
                <div className="flex items-center justify-end gap-2 border-t border-border/60 pt-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={attaching}
                    onClick={() => setSelection([])}
                  >
                    <T>Clear</T>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={attaching}
                    data-testid="attach-confirm-recent"
                    onClick={() => handleAttachSelected()}
                  >
                    <CheckIcon className="size-3.5" />
                    {attachmentAddLabel(selectedMediaCounts, m)}
                  </Button>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
