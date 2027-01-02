import {
  encodeCanvasOnThisThread,
  fitImageToMaxEdge,
  type ImageSize,
  renderThumbnail,
} from "./imageCanvas";

export type ImageWorkerTask =
  | {
      kind: "encode";
      bitmap: ImageBitmap;
      colorSpace: PredefinedColorSpace;
      mimeType: string;
      quality: number;
    }
  | { kind: "fit"; file: Blob; mimeType: string; quality: number; thumbnail: boolean }
  | { kind: "thumbnail"; file: Blob }
  | { kind: "decode"; file: Blob };

export interface ImageWorkerResults {
  encode: Blob | null;
  fit: { blob: Blob; imageSize: ImageSize } | null;
  thumbnail: string | null;
  decode: boolean;
}

export type ImageWorkerResponse =
  /** A fit's tile thumbnail, sent ahead of its result. */
  | { id: number; thumbnail: string | null }
  | { id: number; value: ImageWorkerResults[ImageWorkerTask["kind"]] }
  | { id: number; failed: true };

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => resolve(reader.result as string));
    reader.addEventListener("error", () => reject(reader.error));
    reader.readAsDataURL(blob);
  });
}

async function encodeBitmap(task: Extract<ImageWorkerTask, { kind: "encode" }>) {
  const { bitmap, colorSpace, mimeType, quality } = task;
  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d", { colorSpace });
    if (!context) throw new Error("2D canvas unavailable");
    context.drawImage(bitmap, 0, 0);
    return await encodeCanvasOnThisThread(canvas, colorSpace, quality, mimeType);
  } finally {
    bitmap.close();
  }
}

async function run(
  id: number,
  task: ImageWorkerTask,
): Promise<ImageWorkerResults[ImageWorkerTask["kind"]]> {
  // Without a canvas here the shared helpers report "nothing to do"; the page must draw instead.
  if (typeof OffscreenCanvas !== "function") throw new Error("OffscreenCanvas unavailable");
  switch (task.kind) {
    case "encode":
      return encodeBitmap(task);
    case "fit":
      return fitImageToMaxEdge(
        task.file,
        task.mimeType,
        task.quality,
        encodeCanvasOnThisThread,
        task.thumbnail
          ? async (blob) => {
              const thumbnail = blob && (await readAsDataUrl(blob).catch(() => null));
              self.postMessage({ id, thumbnail } satisfies ImageWorkerResponse, { transfer: [] });
            }
          : undefined,
      );
    case "thumbnail": {
      const blob = await renderThumbnail(task.file, encodeCanvasOnThisThread);
      return blob ? readAsDataUrl(blob) : null;
    }
    case "decode":
      return createImageBitmap(task.file).then(
        (bitmap) => (bitmap.close(), true),
        () => false,
      );
  }
}

self.addEventListener("message", (event: MessageEvent<{ id: number; task: ImageWorkerTask }>) => {
  const { id, task } = event.data;
  void run(id, task).then(
    (value) => self.postMessage({ id, value } satisfies ImageWorkerResponse, { transfer: [] }),
    () => self.postMessage({ id, failed: true } satisfies ImageWorkerResponse, { transfer: [] }),
  );
});
