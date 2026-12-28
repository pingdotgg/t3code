import * as NodeWorkerThreads from "node:worker_threads";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import { rawAsset } from "../rawAsset.ts";

export const TIFF_MAX_BYTES = 50 * 1024 * 1024;

/** One picture at a time: each can take a few hundred megabytes while it is decoded. */
const TiffPngSlot = Context.Reference<Semaphore.Semaphore>("t3/assets/TiffPng/Slot", {
  defaultValue: () => Semaphore.makeUnsafe(1),
});

const convert = (bytes: Uint8Array) =>
  Effect.callback<Uint8Array | null>((resume) => {
    const worker = new NodeWorkerThreads.Worker(rawAsset("assets/tiffPng.raw.cjs"), {
      eval: true,
      workerData: bytes,
    });
    worker.once("message", (png: Uint8Array) => resume(Effect.succeed(png)));
    worker.once("error", () => resume(Effect.succeed(null)));
    worker.once("exit", () => resume(Effect.succeed(null)));
    return Effect.promise(() => worker.terminate());
  }).pipe(Effect.timeoutOption("30 seconds"), Effect.map(Option.getOrNull));

/** The TIFF as a PNG, made off the server's thread. Null when it cannot be read or decoded. */
export const tiffToPng = Effect.fn("TiffPng.tiffToPng")(function* <E, R>(
  read: Effect.Effect<Uint8Array | null, E, R>,
) {
  const slot = yield* TiffPngSlot;
  return yield* read.pipe(
    Effect.flatMap((bytes) => (bytes === null ? Effect.succeed(null) : convert(bytes))),
    slot.withPermits(1),
  );
});
