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

function decodeBase64HeaderBytes(
  base64: string,
  maxBytes = IMAGE_DIMENSIONS_HEADER_BYTES,
): Uint8Array {
  const header = atob(base64.slice(0, Math.ceil(maxBytes / 3) * 4));
  const length = Math.min(header.length, maxBytes);
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) bytes[index] = header.charCodeAt(index);
  return bytes;
}

async function readLocalImageHeaderBytes(
  uri: string,
  maxBytes = IMAGE_DIMENSIONS_HEADER_READ_BYTES,
): Promise<Uint8Array | null> {
  if (!uri.startsWith("file:")) return null;
  try {
    const { File, FileMode } = await import("expo-file-system");
    const reader = new File(uri).open(FileMode.ReadOnly);
    try {
      const bytes = new Uint8Array(maxBytes);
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

/** Deletes a render once it is copied or discarded; expo-image-manipulator never cleans its cache. */
export async function removePhotoRender(uri: string): Promise<void> {
  try {
    const { File } = await import("expo-file-system");
    const render = new File(uri);
    if (render.exists) render.delete();
  } catch (error) {
    console.warn("[composer-images] could not remove a render", error);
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
      let returned = false;
      try {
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
          returned = true;
          return { base64: saved.base64, sizeBytes, uri: saved.uri };
        }
      } finally {
        if (!returned) await removePhotoRender(saved.uri);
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

export async function readImageFileHeaderBytes(
  uri: string,
  maxBytes = IMAGE_DIMENSIONS_HEADER_READ_BYTES,
): Promise<Uint8Array | null> {
  try {
    const bytes = await readLocalImageHeaderBytes(uri, maxBytes);
    if (bytes !== null) return bytes;
    const { File } = await import("expo-file-system");
    return decodeBase64HeaderBytes(await new File(uri).base64(), maxBytes);
  } catch {
    return null;
  }
}

/**
 * Checks a pasted image's byte limit and bounded header dimensions and renders without base64.
 * Returns null to keep original bytes if they fit, use another format, or native rendering fails.
 */
export async function fitPastedImageFile(image: {
  readonly uri: string;
  readonly mimeType: string;
  readonly sizeBytes: number | null;
  readonly resize?: boolean;
}): Promise<{ sizeBytes: number; uri: string } | null> {
  const exceedsByteLimit =
    image.sizeBytes !== null && image.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES;
  if (image.resize === false && !exceedsByteLimit) return null;
  const mimeType = downscalableImageMimeType(image.mimeType);
  if (mimeType === null) return null;
  try {
    if (image.resize !== false && !exceedsByteLimit) {
      const bytes = await readImageFileHeaderBytes(image.uri);
      if (bytes === null) return null;
      const dimensions = readImageDimensions(bytes);
      if (dimensions === null || fitImageAttachmentSize(dimensions) === null) return null;
    }
    return await renderPhotoFile(image.uri, mimeType === "image/png" ? "png" : "jpeg", {
      resize: image.resize,
    });
  } catch (error) {
    console.warn("[composer-images] could not scale an oversized image", error);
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
  const bytes = await readImageFileHeaderBytes(image.uri);
  if (bytes === null) return null;
  const dimensions = readImageDimensions(bytes);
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
