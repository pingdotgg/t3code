import {
  encodeCanvasOnThisThread,
  fitImageToMaxEdge,
  type ImageSize,
  renderThumbnail,
} from "./imageCanvas";
import {
  renderHeicAttachment,
  reencodeImageWithinBudget,
  type ReencodeResult,
} from "./imageReencoding";

export type ImageWorkerTask =
  | {
      kind: "encode";
      bitmap: ImageBitmap;
      colorSpace: PredefinedColorSpace;
      mimeType: string;
      quality: number;
    }
  | { kind: "fit"; file: Blob; mimeType: string; quality: number }
  | { kind: "thumbnail"; file: Blob }
  | {
      kind: "reencode";
      file: Blob;
      budgetChars: number;
      preferredMimeType: "image/jpeg" | undefined;
      resize: boolean;
    }
  | { kind: "heic"; file: Blob; displayP3: boolean; resize: boolean }
  | { kind: "decode"; file: Blob };

export interface ImageWorkerResults {
  encode: Blob | null;
  fit: { blob: Blob; imageSize: ImageSize } | null;
  thumbnail: string | null;
  reencode: ReencodeResult;
  heic: Awaited<ReturnType<typeof renderHeicAttachment>>;
  decode: boolean;
}

export type ImageWorkerResponse =
  | { id: number; thumbnail: string }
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
  if (task.kind !== "encode" && typeof createImageBitmap !== "function") {
    throw new Error("Worker image decoding unavailable");
  }
  switch (task.kind) {
    case "encode":
      return encodeBitmap(task);
    case "fit":
      return fitImageToMaxEdge(task.file, task.mimeType, task.quality, encodeCanvasOnThisThread);
    case "thumbnail": {
      const blob = await renderThumbnail(task.file, encodeCanvasOnThisThread);
      return blob ? readAsDataUrl(blob) : null;
    }
    case "reencode":
      return reencodeImageWithinBudget(
        task.file,
        task.budgetChars,
        task.preferredMimeType,
        task.resize,
      );
    case "heic":
      return renderHeicAttachment(task.file, task.displayP3, task.resize, async (blob) => {
        const thumbnail = await readAsDataUrl(blob);
        self.postMessage({ id, thumbnail } satisfies ImageWorkerResponse, { transfer: [] });
      });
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
