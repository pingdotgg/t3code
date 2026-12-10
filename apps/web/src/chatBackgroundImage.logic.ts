const CHAT_BACKGROUND_ALLOWED_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export type ChatBackgroundMimeType = (typeof CHAT_BACKGROUND_ALLOWED_MIME_TYPES)[number];

export const CHAT_BACKGROUND_ACCEPT = CHAT_BACKGROUND_ALLOWED_MIME_TYPES.join(",");
export const CHAT_BACKGROUND_MAX_BYTES = 15 * 1024 * 1024;

export type ChatBackgroundValidationError = "unsupported-type" | "too-large" | "decode-failed";

const ALLOWED_MIME_TYPE_SET: ReadonlySet<string> = new Set(CHAT_BACKGROUND_ALLOWED_MIME_TYPES);

export function isAllowedChatBackgroundMimeType(
  mimeType: string,
): mimeType is ChatBackgroundMimeType {
  return ALLOWED_MIME_TYPE_SET.has(mimeType.toLowerCase());
}

export function validateChatBackgroundFile(file: {
  readonly type: string;
  readonly size: number;
}): ChatBackgroundValidationError | null {
  if (!isAllowedChatBackgroundMimeType(file.type)) {
    return "unsupported-type";
  }
  if (!Number.isFinite(file.size) || file.size <= 0) {
    return "decode-failed";
  }
  if (file.size > CHAT_BACKGROUND_MAX_BYTES) {
    return "too-large";
  }
  return null;
}

export interface ChatBackgroundDecodeDeps {
  readonly createImageBitmap?: (
    blob: Blob,
  ) => Promise<{ readonly width: number; readonly height: number; close?: () => void }>;
  readonly loadImage?: (blob: Blob) => Promise<boolean>;
}

function defaultLoadImage(blob: Blob): Promise<boolean> {
  if (
    typeof Image === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return Promise.resolve(false);
  }
  const objectUrl = URL.createObjectURL(blob);
  return new Promise<boolean>((resolve) => {
    const image = new Image();
    const finish = (ok: boolean) => {
      if (typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(objectUrl);
      }
      resolve(ok);
    };
    image.addEventListener(
      "load",
      () => finish(image.naturalWidth > 0 && image.naturalHeight > 0),
      {
        once: true,
      },
    );
    image.addEventListener("error", () => finish(false), { once: true });
    image.src = objectUrl;
  });
}

export async function verifyChatBackgroundDecodes(
  blob: Blob,
  deps?: ChatBackgroundDecodeDeps,
): Promise<boolean> {
  const bitmapDecoder =
    deps?.createImageBitmap ??
    (typeof createImageBitmap === "function" ? createImageBitmap : undefined);
  if (bitmapDecoder) {
    try {
      const bitmap = await bitmapDecoder(blob);
      try {
        return bitmap.width > 0 && bitmap.height > 0;
      } finally {
        bitmap.close?.();
      }
    } catch {
      return false;
    }
  }
  try {
    return await (deps?.loadImage ?? defaultLoadImage)(blob);
  } catch {
    return false;
  }
}
