/**
 * FileDropzone: a drop target that is also a click-to-browse button. It filters picked or dropped
 * files by `accept` and `maxSizeBytes` and reports accepted files and rejected ones with the
 * reason. It does not read or upload files. Labels come in through the `labels` prop.
 */
import { UploadIcon } from "lucide-react";
import { useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";

import { cn } from "~/lib/utils";

export type FileRejectionReason = "type" | "size";
export interface RejectedFile {
  readonly file: File;
  readonly reason: FileRejectionReason;
}

export interface FileDropzoneLabels {
  readonly prompt: string;
  /** Shown instead of the prompt while files are dragged over the zone. */
  readonly dropping?: string;
  readonly hint?: string;
}

export interface FileDropzoneProps {
  readonly onFiles: (accepted: File[], rejected: RejectedFile[]) => void;
  readonly labels: FileDropzoneLabels;
  /** Same syntax as the input's `accept`: MIME types, `type/*` wildcards and `.ext` entries. */
  readonly accept?: string;
  readonly maxSizeBytes?: number;
  readonly multiple?: boolean;
  readonly disabled?: boolean;
  readonly icon?: ReactNode;
}

function matchesAccept(file: File, accept: string | undefined): boolean {
  const entries = (accept ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "");
  if (entries.length === 0) return true;
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  return entries.some((entry) => {
    if (entry.startsWith(".")) return name.endsWith(entry);
    if (entry.endsWith("/*")) return type.startsWith(entry.slice(0, -1));
    return type === entry;
  });
}

/** Splits files into accepted and rejected. Type is checked before size. */
export function partitionFiles(
  files: ReadonlyArray<File>,
  { accept, maxSizeBytes }: { accept?: string | undefined; maxSizeBytes?: number | undefined },
): { accepted: File[]; rejected: RejectedFile[] } {
  const accepted: File[] = [];
  const rejected: RejectedFile[] = [];
  for (const file of files) {
    if (!matchesAccept(file, accept)) rejected.push({ file, reason: "type" });
    else if (maxSizeBytes !== undefined && file.size > maxSizeBytes) {
      rejected.push({ file, reason: "size" });
    } else accepted.push(file);
  }
  return { accepted, rejected };
}

export function FileDropzone({
  onFiles,
  labels,
  accept,
  maxSizeBytes,
  multiple = false,
  disabled = false,
  icon,
}: FileDropzoneProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const handle = (files: ReadonlyArray<File>) => {
    if (files.length === 0) return;
    const candidates = multiple ? files : files.slice(0, 1);
    const { accepted, rejected } = partitionFiles(candidates, { accept, maxSizeBytes });
    onFiles(accepted, rejected);
  };

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (!disabled) handle([...event.dataTransfer.files]);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    inputRef.current?.click();
  };

  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      data-slot="file-dropzone"
      data-dragging={dragging ? "" : undefined}
      onClick={() => inputRef.current?.click()}
      onKeyDown={onKeyDown}
      onDragOver={(event) => {
        event.preventDefault();
        if (!disabled) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
      className={cn(
        "flex min-h-24 cursor-pointer flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-input bg-muted/30 p-4 text-center text-xs text-muted-foreground outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
        dragging && "border-primary bg-primary/8 text-foreground",
        disabled && "pointer-events-none cursor-not-allowed opacity-64",
      )}
    >
      {icon ?? <UploadIcon aria-hidden className="size-4" />}
      <span className="font-medium text-foreground">
        {dragging && labels.dropping ? labels.dropping : labels.prompt}
      </span>
      {labels.hint ? <span className="text-3xs">{labels.hint}</span> : null}
      <input
        ref={inputRef}
        type="file"
        tabIndex={-1}
        aria-hidden
        hidden
        data-slot="file-dropzone-input"
        accept={accept}
        multiple={multiple}
        disabled={disabled}
        onClick={(event) => event.stopPropagation()}
        onChange={(event) => {
          handle([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
    </div>
  );
}
