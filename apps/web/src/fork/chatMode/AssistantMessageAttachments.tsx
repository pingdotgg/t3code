import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { T, useGT, useMessages, Var } from "gt-react";
import { DownloadIcon, EyeIcon } from "lucide-react";
import { use, useState } from "react";

import { useAssetUrls } from "../../assets/assetUrls";
import { buildExpandedImagePreview } from "../../components/chat/ExpandedImagePreview";
import { PierreEntryIcon } from "../../components/chat/PierreEntryIcon";
import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { AttachmentImage } from "../../components/media/AttachmentImage";
import { Button } from "../../components/ui/button";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { cn } from "../../lib/utils";
import {
  createMessageAttachmentPreviewProjector,
  selectMessageImageResources,
} from "../../session-logic";
import { type ChatMessage, isFileAttachment, isImageAttachment } from "../../types";

export function AssistantMessageAttachments({ message }: { readonly message: ChatMessage }) {
  if (!message.attachments || message.attachments.length === 0) return null;
  return <AssistantMessageAttachmentsContent message={message} />;
}

function AssistantMessageAttachmentsContent({ message }: { readonly message: ChatMessage }) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const resources = selectMessageImageResources(message.attachments);
  const previewUrls = useAssetUrls(ctx.activeThreadEnvironmentId, resources);
  const [projectPreviews] = useState(createMessageAttachmentPreviewProjector);
  const previewUrlsById = new Map(
    resources.flatMap((resource, index) => {
      const url = previewUrls[index];
      return url ? [[resource.attachmentId, url] as const] : [];
    }),
  );
  const messageWithPreviews = projectPreviews(message, (attachment) =>
    previewUrlsById.get(attachment.id),
  );
  const images = (messageWithPreviews.attachments ?? []).filter(isImageAttachment);
  const files = (message.attachments ?? []).filter(isFileAttachment);
  const unknownAttachments = (message.attachments ?? []).filter(
    (attachment) => !isImageAttachment(attachment) && !isFileAttachment(attachment),
  );

  return (
    <div className="mt-2 flex flex-col items-start gap-2" data-assistant-attachments="true">
      {images.length > 0 ? (
        <div
          className={cn(
            "grid gap-2",
            images.length === 1 ? "max-w-sm grid-cols-1" : "w-80 max-w-full grid-cols-2",
          )}
        >
          {images.map((image) => (
            <div
              key={image.id}
              className={cn(
                "overflow-hidden rounded-lg border border-border/80 bg-background/70",
                images.length > 1 && "aspect-[4/3]",
              )}
            >
              {image.previewUrl ? (
                <button
                  type="button"
                  className="block size-full cursor-zoom-in"
                  aria-label={gt`Preview ${{ label: image.name }}`}
                  onClick={() => {
                    const preview = buildExpandedImagePreview(images, image.id);
                    if (!preview) return;
                    ctx.onImageExpand(preview);
                  }}
                >
                  <AttachmentImage
                    name={image.name}
                    mimeType={image.mimeType}
                    src={image.previewUrl}
                    alt={image.name}
                    decoding="async"
                    loading="lazy"
                    className={cn(
                      "block transform-gpu",
                      images.length === 1
                        ? "max-h-64 w-auto max-w-full object-contain"
                        : "size-full object-cover",
                    )}
                  />
                </button>
              ) : (
                <div className="flex min-h-[72px] items-center justify-center px-2 py-3 text-center text-2xs text-muted-foreground/70">
                  {image.name}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : null}

      {files.length > 0 || unknownAttachments.length > 0 ? (
        <div className="flex max-w-md flex-col gap-1">
          {files.map((file) => {
            const label = file.name;
            const fileIdentity = (
              <>
                <PierreEntryIcon pathValue={file.name} kind="file" theme={ctx.resolvedTheme} />
                <span className="min-w-0 flex-1 truncate">{label}</span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {formatAttachmentSize(file.sizeBytes, m)}
                </span>
              </>
            );
            if (file.downloadable === false) {
              return (
                <div key={file.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
                  {fileIdentity}
                </div>
              );
            }
            return (
              <div key={file.id} className="flex min-w-0 items-center gap-1">
                <button
                  type="button"
                  aria-label={gt`Preview ${{ label }}`}
                  onClick={() => ctx.onFileOpen(file)}
                  className="focus-visible:ring-ring/70 flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md py-1 text-left text-sm hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-none"
                >
                  {fileIdentity}
                  <EyeIcon className="size-4 shrink-0" />
                </button>
                <SharedTooltipTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Download ${{ label }}`}
                      onClick={() => ctx.onFileDownload(file)}
                    />
                  }
                  label={
                    <>
                      <T>
                        Download <Var>{label}</Var>
                      </T>
                    </>
                  }
                >
                  <DownloadIcon />
                </SharedTooltipTrigger>
              </div>
            );
          })}
          {unknownAttachments.map((attachment) => (
            <div key={attachment.id} className="flex min-w-0 items-center gap-2 py-1 text-sm">
              <PierreEntryIcon pathValue={attachment.name} kind="file" theme={ctx.resolvedTheme} />
              <span className="min-w-0 flex-1 truncate">{attachment.name}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
