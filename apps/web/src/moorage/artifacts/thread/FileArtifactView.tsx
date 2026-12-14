/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { ScopedThreadRef } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  MessageSquareShareIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { AttachmentFilePreview } from "~/components/files/AttachmentFilePreview";
import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { m } from "~/i18n/messages";
import { KINDS } from "../sample";
import { ArtifactAge } from "./ArtifactAge";
import { ArtifactPicture } from "./ArtifactPicture";
import { useOpenPicture } from "./openArtifact";
import { SendToThread } from "./SendToThread";
import { isPicture, type ArtifactFile, type ThreadArtifact } from "./threadArtifacts";

/** A real file in the frame `ArtifactView` gives the examples, drawn by T3 Code's own viewers. */
export function FileArtifactView({
  artifact,
  file,
  list,
  threadRef,
  onMove,
  onClose,
}: {
  readonly artifact: ThreadArtifact;
  readonly file: ArtifactFile;
  readonly list: ReadonlyArray<ThreadArtifact>;
  readonly threadRef: ScopedThreadRef;
  readonly onMove: (artifact: ThreadArtifact) => void;
  readonly onClose: () => void;
}) {
  const locale = useFormattingLocale();
  const openPicture = useOpenPicture(threadRef);
  const narrow = useMediaQuery("max-lg");
  const [sending, setSending] = useState(false);
  const [fileActions, setFileActions] = useState<HTMLElement | null>(null);
  const index = list.indexOf(artifact);
  const before = list[index - 1];
  const after = list[index + 1];
  const { environmentId, resource } = file;
  const asset =
    resource._tag === "attachment"
      ? { environmentId, attachmentId: resource.attachmentId }
      : resource._tag === "media-file"
        ? { environmentId, resource }
        : undefined;
  return (
    <article
      aria-label={artifact.title}
      className="@container/item flex h-full min-h-0 flex-col bg-background"
    >
      <div className="flex min-h-11 shrink-0 items-center gap-1 pr-2 pl-4">
        {narrow ? (
          <Button
            size="icon-sm"
            variant="ghost"
            className="-ml-2"
            aria-label="Back to the thread"
            onClick={onClose}
          >
            <ArrowLeftIcon />
          </Button>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {KINDS[artifact.kind].label}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Previous"
          disabled={before === undefined}
          onClick={() => before && onMove(before)}
        >
          <ArrowUpIcon />
        </Button>
        <span className="text-xs whitespace-nowrap text-muted-foreground tabular-nums">
          {index + 1} of {list.length}
        </span>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Next"
          disabled={after === undefined}
          onClick={() => after && onMove(after)}
        >
          <ArrowDownIcon />
        </Button>
        {narrow ? null : (
          <Button size="icon-sm" variant="ghost" aria-label="Close" onClick={onClose}>
            <XIcon />
          </Button>
        )}
      </div>
      <header className="shrink-0 border-b px-4 pt-1 pb-3">
        <h2 className="truncate text-xl leading-snug font-semibold">{artifact.title}</h2>
        <div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
          <div className="flex min-w-0 flex-1 flex-wrap gap-x-3 whitespace-nowrap">
            <span>By {artifact.by}</span>
            <span>
              <ArtifactAge artifact={artifact} full />
            </span>
            {file.sizeBytes ? <span>{formatAttachmentSize(file.sizeBytes, m, locale)}</span> : null}
          </div>
          <span ref={setFileActions} className="flex shrink-0 items-center gap-1" />
          <SharedTooltipTrigger
            label="Send to a thread"
            render={
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Send to a thread"
                onClick={() => setSending(true)}
              />
            }
          >
            <MessageSquareShareIcon />
          </SharedTooltipTrigger>
        </div>
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {isPicture(artifact) || asset === undefined ? (
          <button
            type="button"
            aria-label="Open the picture"
            onClick={() => void openPicture(artifact, list)}
            className="flex size-full cursor-zoom-in items-center justify-center p-4 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          >
            <ArtifactPicture
              artifact={artifact}
              className="max-h-full max-w-full rounded-lg border object-contain"
            />
          </button>
        ) : (
          <AttachmentFilePreview
            name={file.name}
            mimeType={file.mimeType}
            sizeBytes={file.sizeBytes ?? 0}
            asset={asset}
            threadRef={threadRef}
            actionsTarget={fileActions}
            {...(file.htmlRender ? { htmlRender: true } : {})}
          />
        )}
      </div>
      <SendToThread artifact={artifact} open={sending} onOpenChange={setSending} />
    </article>
  );
}
