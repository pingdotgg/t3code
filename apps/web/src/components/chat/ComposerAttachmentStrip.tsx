import { EditedImage } from "./ImageAnnotationOverlay";
import {
  ChatAttachment,
  ChatFileAttachment,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { T, useGT, useMessages } from "gt-react";
import {
  CircleAlertIcon,
  FileIcon,
  FolderIcon,
  ImageIcon,
  KeyRoundIcon,
  PaperclipIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { Ref } from "react";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type DraftId,
  composerFileNeedsReattach,
} from "../../composerDraftStore";
import { retryAttachmentUpload, useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { textDirection } from "../../textDirection";
import {
  attachmentUploadFailureText,
  type AttachmentUploadState,
} from "../../lib/attachmentUploadState";
import { useAttachmentUploadProgress } from "../../hooks/useAttachmentUploadProgress";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { isHeicImageFile } from "../../lib/imageCompression";
import { cn } from "~/lib/utils";
import { getRestingComposerImagePreviewCounts } from "../composerFooterLayout";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { AttachmentFilePreview } from "../files/AttachmentFilePreview";
import { AttachmentImage } from "../media/AttachmentImage";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ComposerImageThumbnail } from "./ComposerImageThumbnail";
import { fileFitsUploadLimit } from "./composerAttachmentFiles";
import { composerFloatingLayerProps } from "./composerEventScope";
import { PreparingComposerImage } from "./preparingComposerImages";
import {
  attachVideoThumbnail,
  buildExpandedImagePreview,
  type ExpandedImagePreview,
} from "./ExpandedImagePreview";
import { PierreEntryIcon } from "./PierreEntryIcon";
import {
  SNAP_SHOT_ATTACHMENT_FRAME_CLASS,
  SnapShotAttachmentDetails,
} from "./SnapShotAttachmentDetails";
import { prepareVideoFirstFrame } from "../../lib/videoFirstFrame";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

function ComposerAttachmentUploadProgress({
  id,
  upload,
  fallback,
}: {
  id: string;
  upload: AttachmentUploadState | undefined;
  fallback?: string;
}) {
  return useAttachmentUploadProgress(id, upload) ?? fallback ?? null;
}

function ComposerImageFallback() {
  const t = useUiTranslation();
  return (
    <span
      role="img"
      aria-label={t("Image attachment")}
      className="flex size-full items-center justify-center p-3 text-secondary-label"
    >
      <ImageIcon aria-hidden="true" className="size-4" />
    </span>
  );
}

function ComposerVideoThumbnail({ file }: { file: File }) {
  const setVideo = (video: HTMLVideoElement | null) => {
    if (!video) return;
    return attachVideoThumbnail(video, file);
  };

  return (
    <video
      ref={setVideo}
      muted
      playsInline
      preload="metadata"
      aria-hidden="true"
      onLoadedMetadata={(event) => prepareVideoFirstFrame(event.currentTarget)}
      className="pointer-events-none absolute inset-0 size-full object-cover"
    />
  );
}

/** Image, SnapShot and video tiles above the composer editor. */
export function ComposerAttachmentMediaRow({
  images,
  expandedImages,
  preparingImages,
  videos,
  nonPersistedImageIds,
  supportsAttachmentUploads,
  maxFileAttachmentBytes,
  environmentId,
  attachmentDraftTarget,
  canOperateThread,
  onExpandImage,
  onCopySnapshot,
  onSaveImageEdit,
  onFileOpen,
  onRemoveImage,
  onRemoveFile,
}: {
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly expandedImages: ReadonlyArray<ComposerImageAttachment>;
  readonly preparingImages: ReadonlyArray<PreparingComposerImage>;
  readonly videos: ReadonlyArray<ComposerFileAttachment>;
  readonly nonPersistedImageIds: ReadonlyArray<string>;
  readonly supportsAttachmentUploads: boolean;
  readonly maxFileAttachmentBytes: number | null;
  readonly environmentId: EnvironmentId;
  readonly attachmentDraftTarget: ScopedThreadRef | DraftId;
  readonly canOperateThread: boolean;
  readonly onCopySnapshot: (imageId: string) => Promise<void>;
  readonly onSaveImageEdit: (imageId: string, file: File) => Promise<EditedImage | null>;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
  readonly onRemoveImage: (imageId: string) => void;
  readonly onRemoveFile: (fileId: string) => void;
}) {
  const t = useUiTranslation();
  const messages = useMessages();
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const nonPersistedImageIdSet = new Set(nonPersistedImageIds);
  return (
    <div
      className={cn(
        "mb-3 flex max-w-full gap-2",
        expandedImages.some((image) => image.source?.kind === "snap-shot")
          ? "snap-x snap-proximity overflow-x-auto overscroll-x-contain pb-1 scrollbar-thumb-foreground/18 scrollbar-track-transparent [scrollbar-width:thin] [&::-webkit-scrollbar]:h-2.5 [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:border-3 [&::-webkit-scrollbar-thumb]:border-transparent [&::-webkit-scrollbar-thumb]:bg-foreground/18 [&::-webkit-scrollbar-thumb]:bg-clip-content [&::-webkit-scrollbar-thumb:hover]:bg-foreground/28 [&::-webkit-scrollbar-track]:mx-1 [&::-webkit-scrollbar-track]:bg-transparent"
          : "flex-wrap",
      )}
    >
      {/* A preparing image renders through the same tile, keyed by the id its compressed image
          takes, so the thumbnail element survives the swap. */}
      {[
        ...expandedImages.map((image) => ({ image, ready: image })),
        ...preparingImages.map((image) => ({ image, ready: null })),
      ].map(({ image, ready }) => {
        const upload = ready && supportsAttachmentUploads ? uploadsByImageId[image.id] : undefined;
        const source = ready?.source;
        return (
          <div
            key={image.id}
            data-chat-composer-expanded-image="true"
            className={cn(
              "group/attachment shrink-0 snap-start bg-background",
              source?.kind === "snap-shot"
                ? SNAP_SHOT_ATTACHMENT_FRAME_CLASS
                : "relative h-16 w-16 overflow-hidden rounded-lg border border-border/80",
            )}
          >
            {!ready || ready.previewUrl ? (
              <button
                type="button"
                className={cn("h-full w-full", ready && "cursor-zoom-in")}
                aria-label={t("Preview {name}", { name: image.name })}
                disabled={!ready}
                onClick={() => {
                  const preview = buildExpandedImagePreview(
                    images,
                    image.id,
                    onCopySnapshot,
                    onSaveImageEdit,
                  );
                  if (!preview) return;
                  onExpandImage(preview);
                }}
              >
                <ComposerImageThumbnail
                  file={image.file}
                  alt={image.name}
                  className="h-full w-full object-cover"
                  fallback={
                    ready && isHeicImageFile({ name: ready.name, type: ready.mimeType }) ? (
                      <AttachmentImage
                        name={ready.name}
                        mimeType={ready.mimeType}
                        src={ready.previewUrl}
                        alt=""
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <ComposerImageFallback />
                    )
                  }
                />
              </button>
            ) : (
              <ComposerImageFallback />
            )}
            {source?.kind === "snap-shot" ? (
              <SnapShotAttachmentDetails
                source={source}
                onCopySnapshot={ready ? () => onCopySnapshot(ready.id) : undefined}
                className={cn(
                  upload?.status === "uploading" && "bottom-4",
                  upload?.status === "failed" && "bottom-8",
                )}
              />
            ) : null}
            {nonPersistedImageIdSet.has(image.id) && (
              <SharedTooltipTrigger
                render={
                  <span
                    role="img"
                    aria-label={t("Draft attachment may not persist")}
                    className="absolute left-1 top-1 inline-flex items-center justify-center rounded bg-background/85 p-0.5 text-warning-foreground"
                  >
                    <CircleAlertIcon className="size-3" />
                  </span>
                }
                label={t(
                  "Draft attachment could not be saved locally and may be lost on navigation.",
                )}
                side="top"
              />
            )}
            {(!ready || upload?.status === "uploading") && (
              <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-background/85 px-1 text-center text-3xs text-foreground">
                {upload?.status === "uploading" ? (
                  <ComposerAttachmentUploadProgress id={image.id} upload={upload} />
                ) : (
                  t("Preparing")
                )}
              </span>
            )}
            {ready && upload?.status === "failed" && (
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="overlay"
                    size="icon-xs"
                    className="absolute bottom-1 left-1"
                    onClick={() =>
                      retryAttachmentUpload({
                        environmentId,
                        image: ready,
                        draftTarget: attachmentDraftTarget,
                      })
                    }
                    disabled={!canOperateThread}
                    aria-label={t("Retry upload for {name}", { name: image.name })}
                  />
                }
                label={attachmentUploadFailureText(upload, messages)}
                side="top"
              >
                <RefreshIcon />
              </SharedTooltipTrigger>
            )}
            <span
              className={cn(
                "absolute right-1 top-1 flex",
                source?.kind === "snap-shot" &&
                  "opacity-0 transition-opacity pointer-coarse:opacity-100 group-hover/attachment:opacity-100 group-focus-within/attachment:opacity-100",
              )}
            >
              <Button
                variant="media-close"
                size="icon-xs"
                onClick={() => onRemoveImage(image.id)}
                aria-label={t("Remove {name}", { name: image.name })}
              >
                <XIcon />
              </Button>
            </span>
          </div>
        );
      })}
      {videos.map((file) => {
        const fileCanUpload =
          supportsAttachmentUploads &&
          fileFitsUploadLimit(file, maxFileAttachmentBytes, environmentId);
        const upload = fileCanUpload ? uploadsByImageId[file.id] : undefined;
        return (
          <div
            key={file.id}
            className="relative h-16 w-16 shrink-0 snap-start overflow-hidden rounded-lg border border-border/80 bg-black"
          >
            <button
              type="button"
              className="flex h-full w-full cursor-zoom-in flex-col items-center justify-center gap-1 px-1 text-white"
              aria-label={t("Play {name}", { name: file.name })}
              onClick={() => {
                if (file.file !== null) {
                  const preview = buildExpandedImagePreview([file], file.id);
                  if (preview) onExpandImage(preview);
                  return;
                }
                if (!file.uploadedAttachmentId) return;
                onFileOpen({ ...file, id: file.uploadedAttachmentId });
              }}
            >
              {file.file && (
                <>
                  <ComposerVideoThumbnail file={file.file} />
                  <span className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/70 via-black/10 to-black/10" />
                </>
              )}
              <PlayIcon className="relative z-10 size-4 fill-current drop-shadow-md" />
            </button>
            {upload?.status === "uploading" && (
              <span className="pointer-events-none absolute inset-x-0 bottom-0 bg-background/85 px-1 text-center text-3xs text-foreground">
                <ComposerAttachmentUploadProgress id={file.id} upload={upload} />
              </span>
            )}
            {upload?.status === "failed" && (
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="overlay"
                    size="icon-xs"
                    className="absolute bottom-1 left-1"
                    onClick={() =>
                      retryAttachmentUpload({
                        environmentId,
                        image: file,
                        draftTarget: attachmentDraftTarget,
                      })
                    }
                    disabled={!canOperateThread}
                    aria-label={t("Retry upload for {name}", { name: file.name })}
                  />
                }
                label={attachmentUploadFailureText(upload, messages)}
                side="top"
              >
                <RefreshIcon />
              </SharedTooltipTrigger>
            )}
            <Button
              variant="media-close"
              size="icon-xs"
              className="absolute right-1 top-1"
              onClick={() => onRemoveFile(file.id)}
              aria-label={t("Remove {name}", { name: file.name })}
            >
              <XIcon />
            </Button>
          </div>
        );
      })}
    </div>
  );
}

/** Non-media file attachments, listed under the media row. */
export function ComposerAttachmentFileList({
  files,
  resolvedTheme,
  supportsAttachmentUploads,
  maxFileAttachmentBytes,
  fileStagingLimit,
  environmentId,
  attachmentDraftTarget,
  canOperateThread,
  onPreviewFile,
  onRemoveFile,
}: {
  readonly files: ReadonlyArray<ComposerFileAttachment>;
  readonly resolvedTheme: "light" | "dark";
  readonly supportsAttachmentUploads: boolean;
  readonly maxFileAttachmentBytes: number | null;
  readonly fileStagingLimit: number | null;
  readonly environmentId: EnvironmentId;
  readonly attachmentDraftTarget: ScopedThreadRef | DraftId;
  readonly canOperateThread: boolean;
  readonly onPreviewFile: (fileId: string) => void;
  readonly onRemoveFile: (fileId: string) => void;
}) {
  const t = useUiTranslation();
  const messages = useMessages();
  const locale = useFormattingLocale();
  const uploadsByImageId = useAttachmentUploadStore((state) => state.uploadsByImageId);
  return (
    <div className="mb-3 flex flex-col gap-1">
      {files.map((file) => {
        const fileCanUpload =
          supportsAttachmentUploads &&
          fileFitsUploadLimit(file, maxFileAttachmentBytes, environmentId);
        const upload = fileCanUpload ? uploadsByImageId[file.id] : undefined;
        const needsReattach = composerFileNeedsReattach(file);
        const canReattachFile = fileStagingLimit !== null && file.sizeBytes <= fileStagingLimit;
        return (
          <div
            key={file.id}
            className="flex min-w-0 items-center gap-2 py-1 text-sm text-foreground"
          >
            <PierreEntryIcon pathValue={file.name} kind="file" theme={resolvedTheme} />
            <button
              type="button"
              disabled={needsReattach}
              dir={textDirection(file.name)}
              className="min-w-0 flex-1 truncate text-left hover:underline focus-visible:outline-2"
              onClick={() => onPreviewFile(file.id)}
            >
              {file.name}
            </button>
            <span className="shrink-0 text-xs text-secondary-label">
              {needsReattach ? (
                canReattachFile ? (
                  t("Attach again")
                ) : (
                  t("Remove to send")
                )
              ) : upload?.status === "uploading" ? (
                <ComposerAttachmentUploadProgress
                  id={file.id}
                  upload={upload}
                  fallback={formatAttachmentSize(file.sizeBytes, messages, locale)}
                />
              ) : (
                formatAttachmentSize(file.sizeBytes, messages, locale)
              )}
            </span>
            {!needsReattach && upload?.status === "failed" ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    onClick={() =>
                      retryAttachmentUpload({
                        environmentId,
                        image: file,
                        draftTarget: attachmentDraftTarget,
                      })
                    }
                    disabled={!canOperateThread}
                    aria-label={t("Retry upload for {name}", { name: file.name })}
                  />
                }
                label={attachmentUploadFailureText(upload, messages)}
                side="top"
              >
                <RefreshIcon />
              </SharedTooltipTrigger>
            ) : null}
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => onRemoveFile(file.id)}
              aria-label={t("Remove {name}", { name: file.name })}
            >
              <XIcon />
            </Button>
          </div>
        );
      })}
    </div>
  );
}

export function ComposerFilePreviewDialog({
  file,
  onRemove,
  onPreviewFileIdChange,
}: {
  readonly file: ComposerFileAttachment;
  readonly onRemove: (fileId: string) => void;
  readonly onPreviewFileIdChange: (fileId: string | null) => void;
}) {
  const gt = useGT();
  const onClose = () => onPreviewFileIdChange(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup
        {...composerFloatingLayerProps}
        className="h-[min(85vh,52rem)] max-w-4xl overflow-hidden"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">{file.name}</DialogTitle>
        <AttachmentFilePreview
          key={file.id}
          name={file.name}
          mimeType={file.mimeType}
          sizeBytes={file.sizeBytes}
          file={file.file}
          origin={gt({ context: "where an attachment comes from: the unsent message" })`Draft`}
          {...(file.uploadedAttachmentId && file.uploadEnvironmentId
            ? {
                asset: {
                  environmentId: file.uploadEnvironmentId,
                  attachmentId: file.uploadedAttachmentId,
                },
              }
            : {})}
          onRemove={() => {
            onRemove(file.id);
            onClose();
          }}
          onClose={onClose}
        />
      </DialogPopup>
    </Dialog>
  );
}

/** Thumbnails beside the single-line prompt while the composer rests. */
export function ComposerRestingImagePreviews({
  images,
  allImages,
  resolvedTheme,
  onExpandImage,
  onCopySnapshot,
  onSaveImageEdit,
  onShowMore,
}: {
  readonly images: ReadonlyArray<ComposerImageAttachment>;
  readonly allImages: ReadonlyArray<ComposerImageAttachment>;
  readonly resolvedTheme: "light" | "dark";
  readonly onCopySnapshot: (imageId: string) => Promise<void>;
  readonly onSaveImageEdit: (imageId: string, file: File) => Promise<EditedImage | null>;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onShowMore: () => void;
}) {
  const t = useUiTranslation();
  const counts = getRestingComposerImagePreviewCounts(images.length);
  const visibleImages = images.slice(0, counts.visibleCount);
  return (
    <div data-chat-composer-resting-images="true" className="flex shrink-0 items-center gap-1 ps-1">
      {visibleImages.map((image) => (
        <button
          key={image.id}
          type="button"
          className="relative size-7 shrink-0 cursor-zoom-in overflow-hidden rounded-md border border-border/70 bg-muted/60"
          aria-label={t("Preview {name}", { name: image.name })}
          onPointerDown={(event) => event.preventDefault()}
          onClick={() => {
            const preview = buildExpandedImagePreview(
              allImages,
              image.id,
              onCopySnapshot,
              onSaveImageEdit,
            );
            if (preview) onExpandImage(preview);
          }}
        >
          {image.previewUrl ? (
            <ComposerImageThumbnail
              file={image.file}
              alt=""
              className="size-full object-cover"
              fallback={
                isHeicImageFile({ name: image.name, type: image.mimeType }) ? (
                  <AttachmentImage
                    name={image.name}
                    mimeType={image.mimeType}
                    src={image.previewUrl}
                    alt=""
                    className="size-full object-cover"
                  />
                ) : (
                  <PierreEntryIcon
                    pathValue={image.name}
                    kind="file"
                    theme={resolvedTheme}
                    className="m-auto size-3.5"
                  />
                )
              }
            />
          ) : (
            <PierreEntryIcon
              pathValue={image.name}
              kind="file"
              theme={resolvedTheme}
              className="m-auto size-3.5"
            />
          )}
        </button>
      ))}
      {counts.overflowCount > 0 ? (
        <button
          type="button"
          className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border/70 bg-muted/60 font-medium text-secondary-label text-xs tabular-nums outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
          aria-label={t("Show {count} more image attachments", {
            count: counts.overflowCount,
          })}
          onPointerDown={(event) => event.preventDefault()}
          onClick={onShowMore}
        >
          +{counts.overflowCount}
        </button>
      ) : null}
    </div>
  );
}

/** Attachments of the queued message being edited; they are already uploaded. */
export function ComposerQueuedAttachmentRow({
  attachments,
  onRemove,
}: {
  readonly attachments: ReadonlyArray<{
    readonly attachment: ChatAttachment;
    readonly url: string | null;
  }>;
  readonly onRemove: (attachmentId: string) => void;
}) {
  const t = useUiTranslation();
  return (
    <div className="mb-3 flex flex-wrap gap-2">
      {attachments.map(({ attachment, url }) => (
        <div
          key={attachment.id}
          className="relative h-16 w-16 overflow-hidden rounded-lg border border-border/80 bg-background"
        >
          {attachment.type === "image" && url ? (
            <img src={url} alt={attachment.name} className="h-full w-full object-cover" />
          ) : (
            <div className="flex h-full w-full items-center justify-center px-1 text-center text-3xs text-secondary-label">
              {attachment.name}
            </div>
          )}
          <Button
            variant="media-close"
            size="icon-xs"
            className="absolute right-1 top-1"
            onClick={() => onRemove(attachment.id)}
            aria-label={t("Remove {name}", { name: attachment.name })}
          >
            <XIcon />
          </Button>
        </div>
      ))}
    </div>
  );
}

// Kept outside the composer footer: on mobile the picker blurs the editor and the
// footer unmounts, and a detached input never delivers its change event.
export function ComposerAttachInput({
  ref,
  onPickFiles,
}: {
  readonly ref: Ref<HTMLInputElement>;
  readonly onPickFiles: (files: File[]) => void;
}) {
  return (
    <input
      ref={ref}
      type="file"
      multiple
      className="hidden"
      onChange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        onPickFiles(files);
      }}
    />
  );
}

export function ComposerAttachButton({
  onOpenPicker,
  onPickFolder,
  onAddSecret,
}: {
  readonly onOpenPicker: () => void;
  /** Present when a folder can be attached; the button then opens a menu. */
  readonly onPickFolder?: (() => void) | undefined;
  /** Present when the environment can keep a key out of chat; the button then opens a menu. */
  readonly onAddSecret?: (() => void) | undefined;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  // The clip's weight sits in its upper loop; 1px down reads as centered on the row.
  const icon = <PaperclipIcon className="translate-y-px" />;
  if (onPickFolder === undefined && onAddSecret === undefined) {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onPointerDown={(event) => event.preventDefault()}
            onClick={onOpenPicker}
            aria-label={t("Attach files")}
          />
        }
        label={t("Attach files")}
      >
        {icon}
      </SharedTooltipTrigger>
    );
  }
  const label =
    onAddSecret === undefined
      ? gt`Attach files or a folder`
      : onPickFolder === undefined
        ? gt`Attach files or a secret`
        : gt`Attach`;
  return (
    <Menu>
      <SharedTooltipTrigger
        render={
          <MenuTrigger
            render={<Button type="button" variant="ghost" size="icon-sm" aria-label={label} />}
          />
        }
        label={label}
      >
        {icon}
      </SharedTooltipTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <MenuItem onClick={onOpenPicker}>
          <FileIcon />
          <T context="attach menu item, opens a file picker">Files…</T>
        </MenuItem>
        {onPickFolder ? (
          <MenuItem onClick={onPickFolder}>
            <FolderIcon />
            <T context="attach menu item, opens a folder picker">Folder…</T>
          </MenuItem>
        ) : null}
        {onAddSecret ? (
          <MenuItem onClick={onAddSecret}>
            <KeyRoundIcon />
            <T context="attach menu item, opens a dialog to add an API key or password to the message">
              Secret…
            </T>
          </MenuItem>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}
