import type { LanGroupAttachment, LanGroupId } from "@t3tools/contracts";
import { DownloadIcon, FileIcon } from "lucide-react";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";

import { Button } from "../../components/ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../../components/ui/dialog";
import { formatBytes } from "../../lib/formatBytes";
import { isInlineImageType, loadLanGroupFile } from "./attachments";
import { toastLanGroupFailure } from "./feedback";

/** A group file's URL once loaded; null while loading, "failed" when it cannot be read. */
export function useLanGroupFileUrl(
  groupId: LanGroupId,
  attachmentId: string | null,
): string | null | "failed" {
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly url: string | "failed" }>();
  const key = `${groupId}/${attachmentId ?? ""}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the file from the host (or this app's server) when it is first shown
  useEffect(() => {
    if (attachmentId === null) return;
    let live = true;
    loadLanGroupFile(groupId, attachmentId).then(
      (url) => live && setLoaded({ key, url }),
      () => live && setLoaded({ key, url: "failed" }),
    );
    return () => {
      live = false;
    };
  }, [groupId, attachmentId, key]);
  return loaded?.key === key ? loaded.url : null;
}

/** Saves a group file under its name. */
async function saveFile(groupId: LanGroupId, attachment: LanGroupAttachment) {
  const url = await loadLanGroupFile(groupId, attachment.id);
  const link = document.createElement("a");
  link.href = url;
  link.download = attachment.name;
  link.rel = "noopener";
  link.click();
}

function FileRow({
  groupId,
  attachment,
}: {
  readonly groupId: LanGroupId;
  readonly attachment: LanGroupAttachment;
}) {
  const gt = useGT();
  return (
    <div className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-sm">
      <FileIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{attachment.name}</span>
      <span className="shrink-0 text-xs text-muted-foreground">
        {formatBytes(attachment.bytes)}
      </span>
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={gt("Download {name}", { name: attachment.name })}
        onClick={() =>
          void saveFile(groupId, attachment).catch((error: unknown) =>
            toastLanGroupFailure(gt("Could not download the file"), error),
          )
        }
      >
        <DownloadIcon />
      </Button>
    </div>
  );
}

function ImageThumb({
  groupId,
  attachment,
}: {
  readonly groupId: LanGroupId;
  readonly attachment: LanGroupAttachment;
}) {
  const gt = useGT();
  const url = useLanGroupFileUrl(groupId, attachment.id);
  const [open, setOpen] = useState(false);
  // An image that cannot be shown here is still offered as a file.
  if (url === "failed") return <FileRow groupId={groupId} attachment={attachment} />;
  return (
    <>
      <button
        type="button"
        aria-label={gt("Enlarge {name}", { name: attachment.name })}
        className="size-28 cursor-zoom-in overflow-hidden rounded-xl border border-border bg-muted focus-visible:outline-2 focus-visible:outline-ring"
        onClick={() => setOpen(true)}
      >
        {url === null ? null : (
          <img src={url} alt={attachment.name} className="size-full object-cover" />
        )}
      </button>
      {open && url !== null ? (
        <Dialog open onOpenChange={(next) => setOpen(next)}>
          <DialogPopup variant="media">
            <DialogTitle className="sr-only">{attachment.name}</DialogTitle>
            <img
              src={url}
              alt={attachment.name}
              className="max-h-[80dvh] max-w-[90vw] rounded-lg object-contain"
            />
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

/** A message's images as thumbnails that open large, and its other files as rows to download. */
export function LanGroupMessageFiles({
  groupId,
  attachments,
}: {
  readonly groupId: LanGroupId;
  readonly attachments: ReadonlyArray<LanGroupAttachment>;
}) {
  const images = attachments.filter((attachment) => isInlineImageType(attachment.mimeType));
  const files = attachments.filter((attachment) => !isInlineImageType(attachment.mimeType));
  return (
    <div className="flex max-w-[80%] min-w-0 flex-col gap-1.5">
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {images.map((attachment) => (
            <ImageThumb key={attachment.id} groupId={groupId} attachment={attachment} />
          ))}
        </div>
      ) : null}
      {files.map((attachment) => (
        <FileRow key={attachment.id} groupId={groupId} attachment={attachment} />
      ))}
    </div>
  );
}
