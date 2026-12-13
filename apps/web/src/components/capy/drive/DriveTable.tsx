import { useGT } from "gt-react";
import { FileCodeIcon, FileIcon, FileImageIcon, FileTextIcon } from "lucide-react";

import { compactAge } from "../../../capy/compactAge";
import { driveFileKind } from "./driveFiles";

/** The muted column header row above a Drive table. */
export const DRIVE_TABLE_HEAD_CLASS =
  "grid h-9 items-center gap-4 px-2 text-xs font-medium text-muted-foreground";

/** Capy's "5d ago"; a scope nobody has written to yet has no age. */
export function DriveAge({ timestamp }: { timestamp: string | null }) {
  const gt = useGT();
  if (timestamp === null) return <span className="text-muted-foreground/60">-</span>;
  const age = compactAge(timestamp);
  return <span>{age === "now" ? gt`just now` : gt`${{ age }} ago`}</span>;
}

export function DriveFileIcon({ path, className }: { path: string; className?: string }) {
  switch (driveFileKind(path)) {
    case "image":
      return <FileImageIcon aria-hidden className={className} />;
    case "text":
      return <FileTextIcon aria-hidden className={className} />;
    case "code":
      return <FileCodeIcon aria-hidden className={className} />;
    case "other":
      return <FileIcon aria-hidden className={className} />;
  }
}
