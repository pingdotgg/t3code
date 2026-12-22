import { PROVIDER_SEND_TURN_MAX_IMAGE_BYTES } from "@t3tools/contracts";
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
  options?: { readonly resize?: boolean },
): Promise<{ base64: string; uri: string }> {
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
        base64: true,
      });
      if (!saved.base64) {
        throw new Error("The rendered photo has no bytes.");
      }
      // PNG ignores compress, so a resampled PNG can encode larger than its original.
      size =
        shrinks < MAX_BYTE_LIMIT_SHRINKS
          ? shrinkToByteLimit(image, estimateBase64ByteSize(saved.base64))
          : null;
      if (size === null) return { base64: saved.base64, uri: saved.uri };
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

export function renderPhoto(
  uri: string,
  format: "jpeg" | "png" = "jpeg",
  options?: { readonly resize?: boolean },
): Promise<{ base64: string; uri: string }> {
  return photoRenders.run(() => renderPhotoLoop(uri, format, options));
}

function decodeBase64HeaderDimensions(base64: string): ReturnType<typeof readImageDimensions> {
  const header = atob(base64.slice(0, Math.ceil(IMAGE_DIMENSIONS_HEADER_BYTES / 3) * 4));
  const bytes = new Uint8Array(header.length);
  for (let index = 0; index < header.length; index += 1) bytes[index] = header.charCodeAt(index);
  return readImageDimensions(bytes);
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
      const dimensions = decodeBase64HeaderDimensions(image.base64);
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

/** Throws when a file claiming to be an image has no recognized header and does not decode. */
export async function assertDecodableImage(image: {
  readonly uri: string;
  readonly base64: string;
}): Promise<void> {
  let dimensions: ReturnType<typeof readImageDimensions> = null;
  try {
    dimensions = decodeBase64HeaderDimensions(image.base64);
  } catch {
    dimensions = null;
  }
  if (dimensions !== null) return;
  // Metadata can push a valid JPEG's dimensions past the header window, so decode before rejecting.
  const { ImageManipulator } = await import("expo-image-manipulator");
  await photoRenders.run(async () => {
    (await renderAndRelease(ImageManipulator.manipulate(image.uri, decodeBounds))).release();
  });
}
