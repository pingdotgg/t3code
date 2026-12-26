import * as Mount from "effect/ui/Mount";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { ARCHIVE_MAX_BYTES } from "@t3tools/client-runtime/zip/bounded-zip";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { PreviewFailure } from "./previewShared.ts";
import { PreviewError, readPreviewBytes } from "./previewWorker.ts";

// apps/web's AttachmentImage fallback: the browser cannot draw HEIC or TIFF, so a load error
// decodes the file in apps/web's own image worker into a PNG shown in its place.

const DECODE_TIMEOUT = "30 seconds";

/** apps/web's AttachmentImage: the files the image worker can decode. */
export const decodableImageKind = (name: string, mimeType?: string): "heif" | "tiff" | null =>
  /\.hei[cf]$/i.test(name) || /^image\/hei[cf]$/i.test(mimeType ?? "")
    ? "heif"
    : /\.tiff?$/i.test(name) || /^image\/tiff$/i.test(mimeType ?? "")
      ? "tiff"
      : null;

const WorkerReply = Schema.Struct({
  blob: Schema.optional(Schema.instanceOf(Blob)),
  failure: Schema.optional(PreviewFailure),
});
const decodeReply = Schema.decodeUnknownOption(WorkerReply);

const failure = (code: string) => new PreviewError({ code, message: code });

/** apps/web's decodeImagePreview: the file at `src` as a PNG, decoded in apps/web's worker. */
export const decodeImagePreview = (src: string, heif: boolean) =>
  Effect.scoped(
    Effect.gen(function* () {
      const bytes = yield* readPreviewBytes(src, ARCHIVE_MAX_BYTES);
      const worker = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new Worker(
              new URL(
                "../../../../web/src/components/files/imageDecode.worker.ts",
                import.meta.url,
              ),
              { type: "module" },
            ),
        ),
        (worker) => Effect.sync(() => worker.terminate()),
      );
      return yield* Effect.callback<Blob, PreviewError>((resume) => {
        worker.addEventListener("error", () =>
          resume(Effect.fail(failure("image-decoding-unavailable"))),
        );
        worker.addEventListener("message", (event: MessageEvent<unknown>) => {
          const reply = decodeReply(event.data);
          if (reply._tag === "Some" && reply.value.blob !== undefined) {
            resume(Effect.succeed(reply.value.blob));
          } else if (reply._tag === "Some" && reply.value.failure !== undefined) {
            const { code, message, sizeBytes } = reply.value.failure;
            resume(
              Effect.fail(
                new PreviewError({
                  message,
                  ...(code === undefined ? {} : { code }),
                  ...(sizeBytes === undefined ? {} : { sizeBytes }),
                }),
              ),
            );
          } else {
            resume(Effect.fail(failure("image-decode-failed")));
          }
        });
        worker.postMessage({ bytes, heif }, [bytes]);
      }).pipe(
        Effect.timeoutOrElse({
          duration: DECODE_TIMEOUT,
          orElse: () => Effect.fail(failure("image-decode-timeout")),
        }),
      );
    }),
  ).pipe(Effect.provide(FetchHttpClient.layer));

/**
 * Shows a HEIC or TIFF image the browser could not draw: on its first load error the file is
 * decoded and the image shows the PNG, kept until the image unmounts. Reports what failed.
 */
export const DecodeImageFallback = Mount.makeStream(
  "DecodeImageFallback",
  { args: { src: Schema.String, kind: Schema.Literals(["heif", "tiff"]) } },
  (img: HTMLImageElement, args) =>
    Stream.callback<PreviewFailure>((queue) =>
      Effect.gen(function* () {
        const failed = yield* Latch.make(false);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const open = () => failed.openUnsafe();
            img.addEventListener("error", open, { once: true });
            // The image can have failed before this mount listened.
            if (img.complete && img.naturalWidth === 0 && img.currentSrc !== "") open();
            return open;
          }),
          (open) => Effect.sync(() => img.removeEventListener("error", open)),
        );
        yield* failed.await;
        const decoded = yield* Effect.result(decodeImagePreview(args.src, args.kind === "heif"));
        if (decoded._tag === "Failure") {
          const error = decoded.failure;
          Queue.offerUnsafe(queue, {
            message: error.message,
            ...(error.code === undefined ? {} : { code: error.code }),
            ...(error.sizeBytes === undefined ? {} : { sizeBytes: error.sizeBytes }),
          });
          return;
        }
        yield* Effect.acquireRelease(
          Effect.sync(() => URL.createObjectURL(decoded.success)),
          (url) => Effect.sync(() => URL.revokeObjectURL(url)),
        ).pipe(Effect.tap((url) => Effect.sync(() => (img.src = url))));
      }),
    ),
);
