import type { LanGroupAttachment, LanGroupId } from "@t3tools/contracts";
import { FileIcon, RotateCwIcon, XIcon } from "lucide-react";
import { useGT } from "gt-react";

import { Button } from "../../components/ui/button";
import { Spinner } from "../../components/ui/spinner";
import { cn } from "../../lib/utils";
import { isInlineImageType } from "./attachments";
import { useLanGroupFileUrl } from "./LanGroupFiles";

/** A file in the message box: on its way to the host, refused, or there waiting for the message. */
export interface ComposerFile {
  readonly key: string;
  readonly name: string;
  readonly mimeType: string;
  readonly status: "uploading" | "failed" | "uploaded";
  /** The picked file, kept to try again; gone for files restored from a saved draft. */
  readonly file: File | null;
  /** The upload's request id, sent again on a retry so the host keeps one copy. */
  readonly requestId: string;
  /** A preview made from the picked file itself. */
  readonly localUrl: string | null;
  readonly attachment: LanGroupAttachment | null;
  readonly error: string | null;
}

function Thumb({ groupId, entry }: { readonly groupId: LanGroupId; readonly entry: ComposerFile }) {
  const image = isInlineImageType(entry.mimeType) || entry.mimeType.startsWith("image/");
  // A restored draft has no local copy, so the uploaded file is read back from the host.
  const stored = useLanGroupFileUrl(
    groupId,
    image && entry.localUrl === null ? (entry.attachment?.id ?? null) : null,
  );
  const url = entry.localUrl ?? (stored === "failed" ? null : stored);
  return image && url !== null ? (
    <img src={url} alt="" className="size-full object-cover" />
  ) : (
    <FileIcon aria-hidden className="size-5 text-muted-foreground" />
  );
}

/** The files the next message carries, each removable, failed ones with a retry. */
export function LanGroupComposerFiles({
  groupId,
  files,
  onRemove,
  onRetry,
}: {
  readonly groupId: LanGroupId;
  readonly files: ReadonlyArray<ComposerFile>;
  readonly onRemove: (key: string) => void;
  readonly onRetry: (key: string) => void;
}) {
  const gt = useGT();
  return (
    <ul aria-label={gt("Files to send")} className="flex flex-wrap gap-2">
      {files.map((entry) => (
        <li
          key={entry.key}
          className={cn(
            "relative flex w-20 flex-col items-center gap-1 text-xs",
            entry.status === "failed" && "text-destructive-foreground",
          )}
        >
          <span className="relative flex size-16 items-center justify-center overflow-hidden rounded-lg border border-border bg-muted">
            <Thumb groupId={groupId} entry={entry} />
            {entry.status === "uploading" ? (
              <span className="absolute inset-0 flex items-center justify-center bg-background/60">
                <Spinner size="md" aria-label={gt("Uploading {name}", { name: entry.name })} />
              </span>
            ) : null}
            {entry.status === "failed" && entry.file !== null ? (
              <Button
                size="icon-xs"
                variant="secondary"
                className="absolute"
                aria-label={gt("Try uploading {name} again", { name: entry.name })}
                onClick={() => onRetry(entry.key)}
              >
                <RotateCwIcon />
              </Button>
            ) : null}
          </span>
          <span className="w-full truncate text-center">{entry.name}</span>
          <Button
            size="icon-xs"
            variant="secondary"
            className="absolute -end-1.5 -top-1.5"
            aria-label={gt("Remove {name}", { name: entry.name })}
            onClick={() => onRemove(entry.key)}
          >
            <XIcon />
          </Button>
        </li>
      ))}
    </ul>
  );
}
