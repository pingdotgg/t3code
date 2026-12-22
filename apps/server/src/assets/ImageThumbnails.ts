import * as NodeOS from "node:os";
import * as NodeWorkerThreads from "node:worker_threads";

import { readImageDimensions, type ImageDimensions } from "@t3tools/shared/imageDimensions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { rawAsset } from "../rawAsset.ts";
import { type OpenMediaFile, streamMediaFile } from "./MediaFile.ts";

// On a fast line, a smaller file is there before its thumbnail, which takes 0.1 seconds to make.
const MIN_FILE_BYTES = 500_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
// Decoding them takes about 120 MB. A full screenshot of a 14-inch MacBook has 5.9 million.
const MAX_PIXELS = 6_500_000;

const workerSource = rawAsset("assets/thumbnail.raw.cjs");

class ImageThumbnailError extends Schema.TaggedError<ImageThumbnailError>()("ImageThumbnailError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to make a thumbnail of '${this.path}'.`;
  }
}

const isLargeImage = (path: string, bytes: bigint) =>
  /\.(png|jpe?g)$/i.test(path) && bytes >= MIN_FILE_BYTES && bytes <= MAX_FILE_BYTES;

export const canHaveThumbnail = (path: string, bytes: bigint, size: ImageDimensions | null) => {
  if (size === null || !isLargeImage(path, bytes)) return false;
  // A long strip would be thinner than a pixel.
  return Math.min(size.width, size.height) >= 100 && size.width * size.height <= MAX_PIXELS;
};

export class ImageThumbnails extends Context.Service<
  ImageThumbnails,
  {
    /** A small JPEG, or null when only the image itself will do. */
    readonly get: (path: string, file: OpenMediaFile) => Effect.Effect<Uint8Array | null>;
  }
>()("t3/assets/ImageThumbnails") {}

const make = Effect.gen(function* () {
  // A container can have less memory than its host.
  const memory = Math.min(NodeOS.totalmem(), process.constrainedMemory() || Infinity);
  const workers = yield* Semaphore.make(memory > 6 * 1024 ** 3 ? 2 : 1);

  const get = Effect.fn("ImageThumbnails.get")(
    function* (path: string, file: OpenMediaFile) {
      // An agent can write to the file meanwhile, so no more than the size it had.
      const bytes = yield* Stream.mkUint8Array(streamMediaFile(file, 0n, file.info.size)!);
      if (!canHaveThumbnail(path, file.info.size, readImageDimensions(bytes))) return null;
      return yield* Effect.callback<Uint8Array | null, ImageThumbnailError>((resume) => {
        let result: Effect.Effect<Uint8Array | null, ImageThumbnailError> = Effect.succeed(null);
        const worker = new NodeWorkerThreads.Worker(workerSource, {
          eval: true,
          // The desktop app's would set up its compile cache for each image.
          execArgv: [],
          workerData: { baseUrl: import.meta.url, bytes },
          transferList: [bytes.buffer],
        });
        worker.once("message", (thumbnail) => {
          result = Effect.succeed(thumbnail);
        });
        worker.once("error", (cause) => {
          result = Effect.fail(new ImageThumbnailError({ path, cause }));
        });
        // Its memory goes back only now, so each image has its own.
        worker.once("exit", () => resume(result));
        return Effect.promise(() => worker.terminate());
      });
    },
    Effect.timeout("3 seconds"),
    workers.withPermits(1),
    Effect.tapCause((cause) => Effect.logWarning("Failed to make a thumbnail.", { cause })),
    // After a long wait, the image itself, before a phone or the tunnel gives up.
    Effect.timeout("10 seconds"),
    Effect.catchCause(() => Effect.succeed(null)),
    // Other files are not read and do not take a worker's place.
    (thumbnail, path, file) =>
      isLargeImage(path, file.info.size) ? thumbnail : Effect.succeed(null),
  );
  return ImageThumbnails.of({ get });
});

export const layer = Layer.effect(ImageThumbnails, make);
