import { isProviderSendTurnSupportedImageMimeType } from "@t3tools/contracts";

import { isHeicImageFile } from "../../lib/imageCompression.ts";

const IMAGE_MIME_TYPE_BY_EXTENSION = new Map([
  ["gif", "image/gif"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["png", "image/png"],
  ["webp", "image/webp"],
]);

/**
 * Some sources (drags from other apps, files piped through a shell) hand over a
 * `File` with an empty or generic MIME type.
 */
function inferImageMimeTypeForUnknownFile(file: Pick<File, "name" | "type">): string | null {
  const mimeType = file.type.toLowerCase();
  if (mimeType !== "" && mimeType !== "application/octet-stream") return null;
  const dotIndex = file.name.lastIndexOf(".");
  if (dotIndex <= 0) return null;
  return IMAGE_MIME_TYPE_BY_EXTENSION.get(file.name.slice(dotIndex + 1).toLowerCase()) ?? null;
}

/**
 * apps/web's classifyComposerAttachmentFile and normalizeComposerImageFileMimeType: the image a
 * provider can take, with the MIME type its name implies, or null for a file that stays a file.
 */
export function composerImageFile(file: File): File | null {
  if (isHeicImageFile(file)) return file;
  const inferred = inferImageMimeTypeForUnknownFile(file);
  if (inferred)
    return new File([file], file.name, { type: inferred, lastModified: file.lastModified });
  return isProviderSendTurnSupportedImageMimeType(file.type) ? file : null;
}
