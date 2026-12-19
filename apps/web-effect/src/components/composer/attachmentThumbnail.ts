import {
  createCanvas,
  encodeCanvasOnThisThread,
  readImageColorSpace,
} from "../../lib/imageCompressionCanvas.ts";

const THUMBNAIL_EDGE = 256;

const readAsDataUrl = (blob: Blob) =>
  new Promise<string | null>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });

/**
 * apps/web's composer thumbnail: a small square crop as a data URL, so a draft saved to storage,
 * a stash entry or a failed send shows the picture again. Null when the browser cannot draw it.
 */
export async function composerImageThumbnail(file: Blob): Promise<string | null> {
  if (typeof createImageBitmap !== "function") return null;
  try {
    const colorSpace = await readImageColorSpace(file);
    const bitmap = await createImageBitmap(file);
    try {
      const side = Math.min(bitmap.width, bitmap.height);
      if (side <= 0) return null;
      const edge = Math.min(THUMBNAIL_EDGE, side);
      const surface = createCanvas(edge, edge, colorSpace);
      if (!surface) return null;
      surface.context.drawImage(
        bitmap,
        (bitmap.width - side) / 2,
        (bitmap.height - side) / 2,
        side,
        side,
        0,
        0,
        edge,
        edge,
      );
      const blob = await encodeCanvasOnThisThread(surface.canvas, colorSpace, 0.85, "image/webp");
      return blob === null ? null : await readAsDataUrl(blob);
    } finally {
      bitmap.close();
    }
  } catch {
    return null;
  }
}
