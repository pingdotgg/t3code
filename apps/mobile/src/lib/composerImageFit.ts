import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  downscalableImageMimeType,
  fitImageAttachmentSize,
  IMAGE_ATTACHMENT_MAX_EDGE,
} from "@t3tools/client-runtime/image-attachment-size";
import {
  IMAGE_DIMENSIONS_HEADER_BYTES,
  readImageDimensions,
} from "@t3tools/shared/imageDimensions";
import type { ImageManipulatorContext } from "expo-image-manipulator";
import { estimateBase64ByteSize } from "./base64";
import { SerializedAsyncQueue } from "./serialized-async-queue";

const photoRenders = new SerializedAsyncQueue();
const decodeBounds = { maxWidth: IMAGE_ATTACHMENT_MAX_EDGE, maxHeight: IMAGE_ATTACHMENT_MAX_EDGE };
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

// Android's photo picker can return a JPEG with a readable header but a truncated scan.
// Skip only padding so an embedded thumbnail's end marker cannot stand in for the main image.
const JPEG_TAIL_BYTES = 4096;

function missingJpegEnd(tail: Uint8Array): boolean {
  let end = tail.length - 1;
  while (end > 0 && (tail[end] === 0 || tail[end] === 0xff)) end--;
  return end < 1 || tail[end - 1] !== 0xff || tail[end] !== 0xd9;
}

async function readLocalImageHeader(uri: string) {
  if (!uri.startsWith("file:")) return null;
  try {
    const { File, FileMode } = await import("expo-file-system");
    const reader = new File(uri).open(FileMode.ReadOnly);
    try {
      const bytes = new Uint8Array(IMAGE_DIMENSIONS_HEADER_READ_BYTES);
      let total = 0;
      while (total < bytes.byteLength) {
        const chunk = await reader.readBytes(bytes.byteLength - total);
        if (chunk.byteLength === 0) break;
        bytes.set(chunk, total);
        total += chunk.byteLength;
      }
      const header = bytes.subarray(0, total);
      const size = reader.size;
      if (header[0] !== 0xff || header[1] !== 0xd8 || size == null) {
        return { header, truncated: false };
      }
      if (size <= total) {
        return { header, truncated: missingJpegEnd(header.subarray(-JPEG_TAIL_BYTES)) };
      }
      reader.offset = size - JPEG_TAIL_BYTES;
      const tail = await reader.readBytes(JPEG_TAIL_BYTES);
      return { header, truncated: tail.length === JPEG_TAIL_BYTES && missingJpegEnd(tail) };
    } finally {
      reader.close();
    }
  } catch {
    return null;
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

// The context retains the bitmap separately from the ImageRef returned by renderAsync.
async function renderAndRelease(context: ImageManipulatorContext) {
  try {
    return await context.renderAsync();
  } finally {
    context.release();
  }
}

async function renderPhotoLoop(
  uri: string,
  format: "jpeg" | "png",
  includeBase64: boolean,
  options?: { readonly resize?: boolean },
): Promise<{ base64: string | undefined; sizeBytes: number; uri: string }> {
  const { ImageManipulator, SaveFormat } = await import("expo-image-manipulator");
  const bounds = options?.resize === false ? undefined : decodeBounds;
  let image = await renderAndRelease(ImageManipulator.manipulate(uri, bounds));
  try {
    // Some native loaders fall back to a full decode when downsampling fails.
    let size = bounds ? fitImageAttachmentSize(image) : null;
    for (let shrinks = 0; ; shrinks += 1) {
      if (size !== null) {
        const resized = await renderAndRelease(ImageManipulator.manipulate(image).resize(size));
        image.release();
        image = resized;
      }
      const saved = await image.saveAsync({
        format: format === "png" ? SaveFormat.PNG : SaveFormat.JPEG,
        compress: PHOTO_JPEG_QUALITY,
        base64: includeBase64,
      });
      let sizeBytes = estimateBase64ByteSize(saved.base64 ?? "");
      if (!includeBase64) {
        const { File } = await import("expo-file-system");
        sizeBytes = new File(saved.uri).size ?? 0;
      }
      if (sizeBytes <= 0) {
        throw new Error("The rendered photo has no bytes.");
      }
      // PNG ignores compress, so a resampled PNG can encode larger than its original.
      size = shrinks < MAX_BYTE_LIMIT_SHRINKS ? shrinkToByteLimit(image, sizeBytes) : null;
      if (size === null) {
        return { base64: saved.base64, sizeBytes, uri: saved.uri };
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
  options?: { readonly resize?: boolean },
): Promise<{ base64: string; uri: string }> {
  const rendered = await photoRenders.run(() => renderPhotoLoop(uri, format, true, options));
  return { base64: rendered.base64!, uri: rendered.uri };
}

export async function renderPhotoFile(
  uri: string,
  format: "jpeg" | "png" = "jpeg",
  options?: { readonly resize?: boolean },
): Promise<{ sizeBytes: number; uri: string }> {
  const rendered = await photoRenders.run(() => renderPhotoLoop(uri, format, false, options));
  return { sizeBytes: rendered.sizeBytes, uri: rendered.uri };
}

/** Returns null to keep original bytes if they fit, use another format, or native rendering fails. */
export async function fitComposerImage(image: {
  readonly uri: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly resize?: boolean;
}): Promise<{ base64: string; uri: string } | null> {
  const exceedsByteLimit =
    estimateBase64ByteSize(image.base64) > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
  if (image.resize === false && !exceedsByteLimit) return null;
  const mimeType = downscalableImageMimeType(image.mimeType);
  if (mimeType === null) return null;
  try {
    if (image.resize !== false && !exceedsByteLimit) {
      const dimensions = readImageDimensions(decodeBase64HeaderBytes(image.base64));
      if (dimensions === null || fitImageAttachmentSize(dimensions) === null) return null;
    }
    return await renderPhoto(image.uri, mimeType === "image/png" ? "png" : "jpeg", {
      resize: image.resize,
    });
  } catch (error) {
    console.warn("[composer-images] could not scale an oversized image", error);
    return null;
  }
}

async function readImageFileHeader(uri: string) {
  try {
    const bytes = await readLocalImageHeader(uri);
    if (bytes !== null) return bytes;
    const { File } = await import("expo-file-system");
    return { header: decodeBase64HeaderBytes(await new File(uri).base64()), truncated: false };
  } catch {
    return null;
  }
}

/**
 * Checks dimensions from a bounded file header and renders without base64 when resizing is needed.
 * Throws when the header is unrecognized and the file does not decode as an image.
 */
export async function fitComposerImageFile(image: {
  readonly uri: string;
  readonly mimeType: string;
  readonly resize?: boolean;
}): Promise<{ sizeBytes: number; uri: string } | null> {
  const file = await readImageFileHeader(image.uri);
  if (file === null) return null;
  if (file.truncated && downscalableImageMimeType(image.mimeType) === "image/jpeg") {
    // Never fall back to uploading the damaged original if native decoding fails.
    return renderPhotoFile(image.uri, "jpeg", { resize: image.resize });
  }
  const dimensions = readImageDimensions(file.header);
  if (dimensions === null) {
    // Metadata can push a valid JPEG's dimensions past the header window, so decode before rejecting.
    const { ImageManipulator } = await import("expo-image-manipulator");
    await photoRenders.run(async () => {
      (await renderAndRelease(ImageManipulator.manipulate(image.uri, decodeBounds))).release();
    });
    return null;
  }
  if (image.resize === false) return null;
  const mimeType = downscalableImageMimeType(image.mimeType);
  if (mimeType === null || fitImageAttachmentSize(dimensions) === null) return null;
  try {
    return await renderPhotoFile(image.uri, mimeType === "image/png" ? "png" : "jpeg");
  } catch (error) {
    console.warn("[composer-images] could not scale an oversized image", error);
    return null;
  }
}
