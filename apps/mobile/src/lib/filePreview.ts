import { filePreviewKind, isM3uPlaylist } from "@t3tools/shared/filePreview";

/** A playlist opens in the attachment viewer, which shows its text when it cannot play. */
export function inlineFilePreviewKind(file: { readonly name: string; readonly mimeType?: string }) {
  return filePreviewKind(file) === "audio" && !isM3uPlaylist(file) ? "audio" : null;
}

export function isPdfFile(file: { readonly name: string; readonly mimeType?: string }): boolean {
  const mimeType = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase();
  if (mimeType && mimeType !== "application/octet-stream") return mimeType === "application/pdf";
  return /\.pdf$/i.test(file.name.split(/[?#]/, 1)[0] ?? "");
}
