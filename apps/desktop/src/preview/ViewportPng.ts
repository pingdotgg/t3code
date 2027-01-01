import * as NodeWorkerThreads from "node:worker_threads";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import type { ViewportBitmap } from "./ViewportPngWorker.ts";

// A 5600 × 3600 frame already needs 77 MiB just for the transferred pixels.
// Limit concurrent copies across all tabs and collect each worker's heap on exit.
const MAX_WORKERS = 4;
const MAX_PIXELS = 24 * 1024 * 1024;

const encode = (workerPath: string, bitmap: ViewportBitmap, signal: AbortSignal) =>
  new Promise<string | undefined>((resolve, reject) => {
    const worker = new NodeWorkerThreads.Worker(workerPath, {
      execArgv: [],
      workerData: bitmap,
      transferList: [bitmap.pixels.buffer as ArrayBuffer],
    });
    const abort = () => void worker.terminate();
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => {
      signal.removeEventListener("abort", abort);
      resolve(undefined);
    });
    worker.unref();
  });

export function makeViewportEncoder(workerPath: string) {
  const capacity = Semaphore.makeUnsafe(MAX_WORKERS);
  return (image: Electron.NativeImage) =>
    Effect.tryPromise({
      try: async (signal) => {
        const { width, height } = image.getSize();
        if (width * height > MAX_PIXELS) return undefined;
        // Preserve the display profile. Electron's default toBitmap converts to sRGB.
        const sample = image.crop({ x: 0, y: 0, width: 1, height: 1 }).toPNG();
        const pixels = image.toBitmap({
          colorSpace: {
            primaries: "invalid",
            transfer: "invalid",
            matrix: "invalid",
            range: "invalid",
          },
        });
        return encode(workerPath, { width, height, pixels, sample }, signal);
      },
      catch: () => undefined,
    }).pipe(
      Effect.timeout("1500 millis"),
      capacity.withPermits(1),
      // The caller can still encode the same NativeImage if a worker fails or stalls.
      Effect.orElseSucceed(() => undefined),
    );
}
