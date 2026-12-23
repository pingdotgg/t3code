import { filePreviewKind } from "@t3tools/shared/filePreview";

import { isZipFile } from "./zipFile.ts";

export type AttachmentViewer =
  | "text"
  | "markdown"
  | "svg"
  | "zip"
  | "image"
  | "pdf"
  | "video"
  | "audio"
  | "epub"
  | "html"
  | "system";

/**
 * Which viewer opens an attachment. A format this app cannot draw (Mermaid, notebooks, office
 * documents, fonts) opens like apps/mobile: as source when it is text, else in the system viewer.
 */
export function attachmentViewer(file: {
  readonly name: string;
  readonly mimeType: string;
}): AttachmentViewer {
  if (/\.svg$/i.test(file.name) || file.mimeType === "image/svg+xml") return "svg";
  const kind = filePreviewKind(file);
  if (kind === "text" || kind === "markdown") return kind;
  if (isZipFile(file)) return "zip";
  if (kind === "image" || kind === "video" || kind === "audio") return kind;
  if (kind === "pdf" || /\.pdf$/i.test(file.name)) return "pdf";
  if (kind === "epub" || kind === "html") return kind;
  return filePreviewKind(file, { richDocuments: false }) === "text" ? "text" : "system";
}
