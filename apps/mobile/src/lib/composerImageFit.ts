import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import {
  downscalableImageMimeType,
  endsWithJpegEndMarker,
  fitImageAttachmentSize,
  IMAGE_ATTACHMENT_MAX_EDGE,
  isTruncatedJpeg,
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

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function decodeBase64HeaderBytes(base64: string): Uint8Array {
  return decodeBase64Bytes(base64.slice(0, Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3) * 4));
}

function isTruncatedJpegBase64(base64: string): boolean {
  // Two base64 groups always hold the last two bytes, even with padding.
  if (endsWithJpegEndMarker(decodeBase64Bytes(base64.slice(-8)))) return false;
  return isTruncatedJpeg(decodeBase64Bytes(base64));
}

interface ImageFileBytes {
  readonly header: Uint8Array;
  readonly isTruncatedJpeg: () => Promise<boolean>;
}

async function isTruncatedJpegFile(uri: string): Promise<boolean> {
  const { File, FileMode } = await import("expo-file-system");
  const file = new File(uri);
  const reader = file.open(FileMode.ReadOnly);
  try {
    reader.offset = Math.max(0, (reader.size ?? 0) - 2);
    if (endsWithJpegEndMarker(await reader.readBytes(2))) return false;
  } finally {
    reader.close();
  }
  return isTruncatedJpegBase64(await file.base64());
}

async function readLocalImageHeaderBytes(uri: string): Promise<Uint8Array | null> {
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
      return bytes.subarray(0, total);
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

/**
 * Returns null to keep original bytes if they are complete and fit, use another format, or native
 * rendering fails.
 */
export async function fitComposerImage(image: {
  readonly uri: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly resize?: boolean;
}): Promise<{ base64: string; uri: string } | null> {
  const exceedsByteLimit =
    estimateBase64ByteSize(image.base64) > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
  const mimeType = downscalableImageMimeType(image.mimeType);
  if (mimeType === null) return null;
  try {
    if (!exceedsByteLimit) {
      const dimensions =
        image.resize === false ? null : readImageDimensions(decodeBase64HeaderBytes(image.base64));
      const fits = dimensions === null || fitImageAttachmentSize(dimensions) === null;
      if (fits && !(mimeType === "image/jpeg" && isTruncatedJpegBase64(image.base64))) return null;
    }
    return await renderPhoto(image.uri, mimeType === "image/png" ? "png" : "jpeg", {
      resize: image.resize,
    });
  } catch (error) {
    console.warn("[composer-images] could not re-encode an image", error);
    return null;
  }
}

async function readImageFileBytes(uri: string): Promise<ImageFileBytes | null> {
  try {
    const header = await readLocalImageHeaderBytes(uri);
    if (header !== null) return { header, isTruncatedJpeg: () => isTruncatedJpegFile(uri) };
    const { File } = await import("expo-file-system");
    const base64 = await new File(uri).base64();
    return {
      header: decodeBase64HeaderBytes(base64),
      isTruncatedJpeg: async () => isTruncatedJpegBase64(base64),
    };
  } catch {
    return null;
  }
}

/**
 * Checks dimensions from a bounded file header and renders without base64 when the image needs
 * resizing or is a cut-off JPEG.
 * Throws when the header is unrecognized and the file does not decode as an image.
 */
export async function fitComposerImageFile(image: {
  readonly uri: string;
  readonly mimeType: string;
  readonly resize?: boolean;
}): Promise<{ sizeBytes: number; uri: string } | null> {
  const bytes = await readImageFileBytes(image.uri);
  if (bytes === null) return null;
  const dimensions = readImageDimensions(bytes.header);
  if (dimensions === null) {
    // Metadata can push a valid JPEG's dimensions past the header window, so decode before rejecting.
    const { ImageManipulator } = await import("expo-image-manipulator");
    await photoRenders.run(async () => {
      (await renderAndRelease(ImageManipulator.manipulate(image.uri, decodeBounds))).release();
    });
    return null;
  }
  const mimeType = downscalableImageMimeType(image.mimeType);
  if (mimeType === null) return null;
  try {
    const fits = image.resize === false || fitImageAttachmentSize(dimensions) === null;
    if (fits && !(mimeType === "image/jpeg" && (await bytes.isTruncatedJpeg()))) return null;
    return await renderPhotoFile(image.uri, mimeType === "image/png" ? "png" : "jpeg", {
      resize: image.resize,
    });
  } catch (error) {
    console.warn("[composer-images] could not re-encode an image", error);
    return null;
  }
}
