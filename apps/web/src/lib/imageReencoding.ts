import { IMAGE_ATTACHMENT_MAX_EDGE as MAX_DIMENSION } from "@t3tools/client-runtime/image-attachment-size";
import {
  createCanvas,
  encodeCanvasOnThisThread,
  type ImageSize,
  readImageColorSpace,
} from "./imageCanvas";

export const QUALITY_STEPS = [0.92, 0.85, 0.78, 0.68] as const;
const FALLBACK_SCALE_STEPS = [0.75, 0.55] as const;

export type ImageCompressionFailureReason = "too-large" | "unreadable";

export function dataUrlLength(blob: Blob): number {
  return (
    `data:${blob.type || "application/octet-stream"};base64,`.length + 4 * Math.ceil(blob.size / 3)
  );
}

// Probe once per image, before drawing. JPEG needs an opaque white background.
async function preferredImageEncoding(colorSpace: PredefinedColorSpace) {
  try {
    const probe = createCanvas(1, 1, colorSpace);
    if (
      probe &&
      (await encodeCanvasOnThisThread(probe.canvas, colorSpace, QUALITY_STEPS[0], "image/webp"))
    ) {
      return "image/webp";
    }
  } catch {
    // Some engines reject an unsupported encoding instead of returning PNG.
  }
  return "image/jpeg";
}

async function encodeWithinBudget(
  bitmap: ImageBitmap,
  colorSpace: PredefinedColorSpace,
  maxDimension: number,
  budgetChars: number,
  mimeType: "image/webp" | "image/jpeg",
): Promise<{ blob: Blob; mimeType: string; imageSize: ImageSize } | null> {
  const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const target = createCanvas(width, height, colorSpace);
  if (!target) return null;

  try {
    if (mimeType === "image/jpeg") {
      target.context.fillStyle = "#ffffff";
      target.context.fillRect(0, 0, width, height);
    }
    target.context.drawImage(bitmap, 0, 0, width, height);

    for (const quality of QUALITY_STEPS) {
      const encoded = await encodeCanvasOnThisThread(target.canvas, colorSpace, quality, mimeType);
      if (!encoded) break;
      if (dataUrlLength(encoded) <= budgetChars) {
        return { blob: encoded, mimeType, imageSize: { width, height } };
      }
    }
    return null;
  } finally {
    // A retry can otherwise keep several full-resolution surfaces alive until the next GC.
    target.canvas.width = 0;
  }
}

export type ReencodeResult =
  | { ok: true; blob: Blob; mimeType: string; imageSize: ImageSize }
  | { ok: false; reason: ImageCompressionFailureReason };

export async function reencodeImageWithinBudget(
  file: Blob,
  budgetChars: number,
  preferredMimeType?: "image/jpeg",
  resize = true,
): Promise<ReencodeResult> {
  let bitmap: ImageBitmap;
  let colorSpace: PredefinedColorSpace;
  try {
    colorSpace = await readImageColorSpace(file);
    bitmap = await createImageBitmap(file);
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  try {
    const mimeType = preferredMimeType ?? (await preferredImageEncoding(colorSpace));
    // Shrink the previous target; using MAX_DIMENSION leaves smaller images unchanged.
    const originalDimension = Math.max(bitmap.width, bitmap.height);
    const baseDimension = resize ? Math.min(MAX_DIMENSION, originalDimension) : originalDimension;
    const targetDimensions = [1, ...FALLBACK_SCALE_STEPS].map((dimensionScale) =>
      Math.max(1, Math.round(baseDimension * dimensionScale)),
    );
    if (!resize && originalDimension > MAX_DIMENSION) {
      for (const dimensionScale of [1, ...FALLBACK_SCALE_STEPS]) {
        const targetDimension = Math.max(1, Math.round(MAX_DIMENSION * dimensionScale));
        if (targetDimension < (targetDimensions.at(-1) ?? Number.POSITIVE_INFINITY)) {
          targetDimensions.push(targetDimension);
        }
      }
    }
    let encodeFailed = false;
    for (const targetDimension of targetDimensions) {
      let encoded: Awaited<ReturnType<typeof encodeWithinBudget>>;
      try {
        encoded = await encodeWithinBudget(
          bitmap,
          colorSpace,
          targetDimension,
          budgetChars,
          mimeType,
        );
      } catch {
        encodeFailed = true;
        continue;
      }
      encodeFailed = false;
      if (encoded) {
        return { ok: true, ...encoded };
      }
    }
    return { ok: false, reason: encodeFailed ? "unreadable" : "too-large" };
  } finally {
    bitmap.close();
  }
}
