import { MarkedText, resolveMarkedText } from "@t3tools/client-runtime/errors";
import { previewFileMimeType } from "@t3tools/client-runtime/state/attachments";
import * as Command from "effect/ui/Command";
import * as HtmlFiles from "effect/ui/html/HtmlFiles";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { desktopBridge } from "../../lib/desktop.ts";
import * as MediaReader from "../../services/MediaReader.ts";
import { focusedClipboard } from "../../lib/ownerWindow.ts";

// apps/web's MediaActions and mediaContent for a workspace image: Save image downloads its bytes,
// Copy image puts a PNG of it on the clipboard.

export const ImageActionFailure = Schema.Union([
  /** apps/web's readMediaBlob failure, in its words. */
  Schema.TaggedStruct("Read", { text: MarkedText }),
  Schema.TaggedStruct("Undecodable", {}),
  Schema.TaggedStruct("TooLarge", {}),
  Schema.TaggedStruct("NoCanvas", {}),
  Schema.TaggedStruct("NotConverted", {}),
  Schema.TaggedStruct("ClipboardUnavailable", {}),
  Schema.TaggedStruct("ClipboardRefused", {}),
]);
export type ImageActionFailure = typeof ImageActionFailure.Type;

export class ImageActionError extends Schema.TaggedError<ImageActionError>()("ImageActionError", {
  failure: ImageActionFailure,
}) {}

const fail = (failure: ImageActionFailure) => new ImageActionError({ failure });

/** apps/web's wording for each failure. */
export const imageActionFailureText = (failure: ImageActionFailure, m: M) => {
  switch (failure._tag) {
    case "Read":
      return resolveMarkedText(failure.text, m);
    case "Undecodable":
      return m(msg("The browser could not decode this image for copying. Try saving it instead."));
    case "TooLarge":
      return m(msg("This image is too large or has no usable dimensions. Try saving it instead."));
    case "NoCanvas":
      return m(msg("Image copying is unavailable in this browser."));
    case "NotConverted":
      return m(msg("The image could not be converted to PNG."));
    case "ClipboardUnavailable":
      return m(
        msg("Image copying is unavailable. Use a secure browser connection or save the image."),
      );
    case "ClipboardRefused":
      return m(msg("The media action failed."));
  }
};

/** apps/web's readMediaBlob: inline data decoded here, else fetched, else read by desktop. */
const readImageBlob = (src: string) =>
  Effect.flatMap(MediaReader.MediaReader, (reader) => reader.read(src)).pipe(
    Effect.mapError((error) => fail({ _tag: "Read", text: error.text })),
  );

const mimeOf = (blob: Blob) => blob.type.split(";", 1)[0];

/** The image as a PNG: decoded and drawn on a canvas unless it already is one. */
export const toPng = (blob: Blob) =>
  mimeOf(blob) === "image/png"
    ? Effect.succeed(blob)
    : Effect.acquireUseRelease(
        Effect.sync(() => URL.createObjectURL(blob)),
        (url) =>
          Effect.gen(function* () {
            const image = new Image();
            image.src = url;
            yield* Effect.tryPromise({
              try: () => image.decode(),
              catch: () => fail({ _tag: "Undecodable" }),
            });
            const { naturalWidth: width, naturalHeight: height } = image;
            if (width <= 0 || height <= 0 || width * height > 64_000_000) {
              return yield* fail({ _tag: "TooLarge" });
            }
            const canvas = document.createElement("canvas");
            canvas.width = width;
            canvas.height = height;
            const context = canvas.getContext("2d");
            if (context === null) return yield* fail({ _tag: "NoCanvas" });
            context.drawImage(image, 0, 0);
            return yield* Effect.callback<Blob, ImageActionError>((resume) => {
              canvas.toBlob(
                (png) =>
                  resume(png ? Effect.succeed(png) : Effect.fail(fail({ _tag: "NotConverted" }))),
                "image/png",
              );
            });
          }),
        (url) => Effect.sync(() => URL.revokeObjectURL(url)),
      );

/**
 * apps/web's readAttachmentFile: previewed media as a file for the draft, named as given and
 * typed by its bytes when its source reports a generic type.
 */
export const readMediaFile = (media: {
  readonly src: string;
  readonly name: string;
  readonly kind: "image" | "video";
}) =>
  Effect.flatMap(MediaReader.MediaReader, (reader) => reader.read(media.src)).pipe(
    Effect.flatMap((blob) =>
      Effect.tryPromise({
        try: async () => {
          const head = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
          return new File([blob], media.name, {
            type: previewFileMimeType({ kind: media.kind, reportedType: blob.type, head }),
          });
        },
        catch: MediaReader.mediaReadError,
      }),
    ),
    Effect.mapError((error): MarkedText => error.text),
  );

/** Saves the image under `name`, fetched as a Blob so desktop's app scheme never navigates. */
export class SaveImage extends Command.Service<SaveImage>()("t3/files/SaveImage", {
  args: { src: Schema.String, name: Schema.String },
  success: Schema.Void,
  error: ImageActionError,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      MediaReader.MediaReader,
      (reader) =>
        ({ src, name }) =>
          readImageBlob(src).pipe(
            Effect.flatMap((blob) =>
              HtmlFiles.download(new File([blob], name, { type: blob.type })),
            ),
            Effect.provideService(MediaReader.MediaReader, reader),
          ),
    ),
  );
}

/** apps/web's copyImage: a PNG of the image on the clipboard. */
export const copyImage = Effect.fn("copyImage")(function* (src: string) {
  // The renderer's clipboard rejects writes while the window is unfocused; desktop's does not.
  const desktop = desktopBridge;
  if (desktop !== undefined) {
    const png = yield* readImageBlob(src).pipe(Effect.flatMap(toPng));
    return yield* Effect.tryPromise({
      try: async () => desktop.writeClipboardPng(new Uint8Array(await png.arrayBuffer())),
      catch: () => fail({ _tag: "ClipboardRefused" }),
    });
  }
  if (
    typeof navigator === "undefined" ||
    !focusedClipboard()?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    return yield* fail({ _tag: "ClipboardUnavailable" });
  }
  const png = yield* readImageBlob(src).pipe(Effect.flatMap(toPng));
  yield* Effect.tryPromise({
    try: () => focusedClipboard().write([new ClipboardItem({ "image/png": png })]),
    catch: () => fail({ _tag: "ClipboardRefused" }),
  });
});

export class CopyImage extends Command.Service<CopyImage>()("t3/files/CopyImage", {
  args: { src: Schema.String },
  success: Schema.Void,
  error: ImageActionError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      MediaReader.MediaReader,
      (reader) =>
        ({ src }) =>
          copyImage(src).pipe(Effect.provideService(MediaReader.MediaReader, reader)),
    ),
  );
}

/** Whether this browser can put an image on the clipboard, which apps/web's Copy image needs. */
export const canCopyImage = () =>
  desktopBridge !== undefined ||
  (typeof navigator !== "undefined" &&
    Boolean(focusedClipboard()?.write) &&
    typeof ClipboardItem !== "undefined");
