import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
import {
  downscalableImageMimeType,
  fitImageAttachmentSize,
} from "@t3tools/client-runtime/image-attachment-size";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";
import { estimateBase64ByteSize } from "./base64";

const PHOTO_JPEG_QUALITY = 0.85;
const MAX_BYTE_LIMIT_SHRINKS = 3;
// Round up to a multiple of three so binary prefix reads match the previous base64 header boundary.
const IMAGE_DIMENSIONS_HEADER_READ_BYTES = Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3) * 3;

function decodeBase64HeaderBytes(base64: string): Uint8Array {
  const header = atob(base64.slice(0, Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3) * 4));
  const bytes = new Uint8Array(header.length);
  for (let index = 0; index < header.length; index += 1) bytes[index] = header.charCodeAt(index);
  return bytes;
}

async function readLocalImageHeaderBytes(uri: string): Promise<Uint8Array | null> {
  if (!uri.startsWith("file:")) return null;
  try {
    const { File, FileMode } = await import("expo-file-system");
    const reader = new File(uri).open(FileMode.ReadOnly);
    if (!reader || typeof reader.readBytes !== "function") return null;
    try {
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (total < IMAGE_DIMENSIONS_HEADER_READ_BYTES) {
        const chunk = await reader.readBytes(IMAGE_DIMENSIONS_HEADER_READ_BYTES - total);
        if (chunk.byteLength === 0) break;
        chunks.push(chunk);
        total += chunk.byteLength;
      }
      if (chunks.length === 0) return new Uint8Array(0);
      if (chunks.length === 1) return chunks[0]!;
      const combined = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return combined;
    } finally {
      reader.close();
    }
  } catch {
    return null;
  }
}

async function measureSavedPhotoBytes(saved: {
  readonly uri: string;
  readonly base64?: string | null;
}): Promise<number> {
  try {
    const { File } = await import("expo-file-system");
    const size = new File(saved.uri).size;
    if (size !== null && size > 0) return size;
    if (saved.base64) return estimateBase64ByteSize(saved.base64);
    const base64 = await new File(saved.uri).base64();
    return base64 ? estimateBase64ByteSize(base64) : 0;
  } catch {
    return saved.base64 ? estimateBase64ByteSize(saved.base64) : 0;
  }
}

function shrinkToByteLimit(
  size: { readonly width: number; readonly height: number },
  bytes: number,
): { width: number; height: number } | null {
  if (bytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) return null;
  // Encoded size tracks pixel count, so scale each edge by the square root with some headroom.
  const scale = Math.sqrt(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES / bytes) * 0.9;
  const next = {
    width: Math.max(1, Math.floor(size.width * scale)),
    height: Math.max(1, Math.floor(size.height * scale)),
  };
  return next.width < size.width || next.height < size.height ? next : null;
}

async function renderPhotoLoop(
  uri: string,
  format: "jpeg" | "png",
  includeBase64: boolean,
): Promise<{ base64?: string; sizeBytes: number; uri: string }> {
  const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
  let image = await ImageManipulator.manipulate(uri).renderAsync();
  try {
    let size = fitImageAttachmentSize(image);
    for (let shrinks = 0; ; shrinks += 1) {
      if (size !== null) {
        const resized = await ImageManipulator.manipulate(image).resize(size).renderAsync();
        image.release();
        image = resized;
      }
      const saved = await image.saveAsync({
        format: format === "png" ? SaveFormat.PNG : SaveFormat.JPEG,
        compress: PHOTO_JPEG_QUALITY,
        base64: includeBase64,
      });
      const sizeBytes = includeBase64
        ? saved.base64
          ? estimateBase64ByteSize(saved.base64)
          : 0
        : await measureSavedPhotoBytes(saved);
      if ((includeBase64 && !saved.base64) || sizeBytes <= 0) {
        throw new Error("The rendered photo has no bytes.");
      }
      // PNG ignores compress, so a resampled PNG can encode larger than its original.
      size = shrinks < MAX_BYTE_LIMIT_SHRINKS ? shrinkToByteLimit(image, sizeBytes) : null;
      if (size === null) {
        return includeBase64
          ? { base64: saved.base64!, sizeBytes, uri: saved.uri }
          : { sizeBytes, uri: saved.uri };
      }
      try {
        const { File } = await import("expo-file-system");
        const discarded = new File(saved.uri);
        if (discarded.exists) discarded.delete();
      } catch (error) {
        console.warn("[composer-images] could not remove discarded render", error);
      }
    }
  } finally {
    image.release();
  }
}

export async function renderPhoto(
  uri: string,
  format: "jpeg" | "png" = "jpeg",
): Promise<{ base64: string; uri: string }> {
  const rendered = await renderPhotoLoop(uri, format, true);
  return { base64: rendered.base64!, uri: rendered.uri };
}

export async function renderPhotoFile(
  uri: string,
  format: "jpeg" | "png" = "jpeg",
): Promise<{ sizeBytes: number; uri: string }> {
  const rendered = await renderPhotoLoop(uri, format, false);
  return { sizeBytes: rendered.sizeBytes, uri: rendered.uri };
}

/** Returns null to keep original bytes if they fit, use another format, or native rendering fails. */
export async function fitComposerImage(image: {
  readonly uri: string;
  readonly mimeType: string;
  readonly base64: string;
}): Promise<{ base64: string; uri: string } | null> {
  const mimeType = downscalableImageMimeType(image.mimeType);
  if (mimeType === null) return null;
  try {
    const dimensions = readImageDimensions(decodeBase64HeaderBytes(image.base64));
    if (dimensions === null || fitImageAttachmentSize(dimensions) === null) return null;
    return await renderPhoto(image.uri, mimeType === "image/png" ? "png" : "jpeg");
  } catch (error) {
    console.warn("[composer-images] could not scale an oversized image", error);
    return null;
  }
}

/** Checks dimensions from a bounded file header and renders without base64 when resizing is needed. */
export async function fitComposerImageFile(image: {
  readonly uri: string;
  readonly mimeType: string;
}): Promise<{ sizeBytes: number; uri: string } | null> {
  const mimeType = downscalableImageMimeType(image.mimeType);
  if (mimeType === null) return null;
  try {
    let bytes = await readLocalImageHeaderBytes(image.uri);
    if (bytes === null) {
      const { File } = await import("expo-file-system");
      bytes = decodeBase64HeaderBytes(await new File(image.uri).base64());
    }
    const dimensions = readImageDimensions(bytes);
    if (dimensions === null || fitImageAttachmentSize(dimensions) === null) return null;
    return await renderPhotoFile(image.uri, mimeType === "image/png" ? "png" : "jpeg");
  } catch (error) {
    console.warn("[composer-images] could not scale an oversized image", error);
    return null;
  }
}
