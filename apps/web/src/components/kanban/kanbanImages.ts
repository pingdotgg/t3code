import type { ComposerImageAttachment } from "../../composerDraftStore";
import { randomUUID } from "../../lib/utils";
import type { KanbanCardImage } from "./kanbanStore";

const MAX_EDGE = 1600;
const QUALITY = 0.82;

/** Shrinks an image to fit local storage: at most 1600px a side, WebP or else JPEG. */
export async function compressKanbanImage(file: File): Promise<KanbanCardImage | null> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (bitmap === null) return null;
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d");
  if (context === null) {
    bitmap.close();
    return null;
  }
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let dataUrl = canvas.toDataURL("image/webp", QUALITY);
  // Browsers without a WebP encoder silently fall back to PNG.
  if (!dataUrl.startsWith("data:image/webp")) dataUrl = canvas.toDataURL("image/jpeg", QUALITY);
  const mimeType = dataUrl.slice("data:".length, dataUrl.indexOf(";"));
  const base = (file.name || "image").replace(/\.[^.]+$/, "") || "image";
  return {
    id: randomUUID(),
    name: `${base}.${mimeType === "image/webp" ? "webp" : "jpg"}`,
    mimeType,
    dataUrl,
  };
}

export function imageFilesOf(transfer: DataTransfer | null): File[] {
  if (transfer === null) return [];
  return [...transfer.files].filter((file) => file.type.startsWith("image/"));
}

/** The card's images as composer attachments, ready for a draft. */
export function kanbanImagesToComposerAttachments(
  images: ReadonlyArray<KanbanCardImage>,
): ComposerImageAttachment[] {
  return images.map((image) => {
    const base64 = image.dataUrl.slice(image.dataUrl.indexOf(",") + 1);
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const file = new File([bytes], image.name, { type: image.mimeType });
    return {
      type: "image",
      id: randomUUID(),
      name: image.name,
      mimeType: image.mimeType,
      sizeBytes: file.size,
      previewUrl: URL.createObjectURL(file),
      file,
    };
  });
}
