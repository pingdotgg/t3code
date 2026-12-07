import type { MarkedText } from "@t3tools/client-runtime/errors";
import { previewFileMimeType } from "@t3tools/client-runtime/state/attachments";
import { Command } from "effect/ui";
import { HtmlFiles } from "effect/ui/html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Effect from "effect/Effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

// apps/web's MediaActions and mediaContent for a workspace image: Save image downloads its bytes,
// Copy image puts a PNG of it on the clipboard.

export const ImageActionFailure = Schema.Union([
  Schema.TaggedStruct("Status", { status: Schema.Number }),
  Schema.TaggedStruct("Unreachable", {}),
  Schema.TaggedStruct("WebPage", {}),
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
    case "Status":
      return m(msg`The file could not be fetched (HTTP ${{ status: failure.status }}).`);
    case "Unreachable":
      return m(
        msg(
          "The file could not be fetched. The host may block browser access (CORS), or the connection may be unavailable.",
        ),
      );
    case "WebPage":
      return m(msg("This link returned a web page instead of media. Open the original URL."));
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

const readImageBlob = (client: HttpClient.HttpClient, src: string) =>
  client.get(src).pipe(
    Effect.mapError(() => fail({ _tag: "Unreachable" })),
    Effect.flatMap((response) =>
      response.status >= 200 && response.status < 300
        ? response.arrayBuffer.pipe(
            Effect.mapError(() => fail({ _tag: "Unreachable" })),
            Effect.map(
              (bytes) => new Blob([bytes], { type: response.headers["content-type"] ?? "" }),
            ),
          )
        : Effect.fail(fail({ _tag: "Status", status: response.status })),
    ),
    Effect.filterOrFail(
      (blob) => blob.type.split(";", 1)[0] !== "text/html",
      () => fail({ _tag: "WebPage" }),
    ),
  );

// Data URL escapes are raw bytes, not UTF-8, so `%89` must stay one byte.
const decodePercentBytes = (payload: string) => {
  const encoder = new TextEncoder();
  return Uint8Array.from(
    payload
      .split(/(%[0-9a-f]{2})/i)
      .flatMap((part) =>
        /^%[0-9a-f]{2}$/i.test(part)
          ? [Number.parseInt(part.slice(1), 16)]
          : [...encoder.encode(part)],
      ),
  );
};

/** apps/web's readDataUrlBlob: inline media decoded here, as desktop's connect-src omits `data:`. */
const readDataUrlBlob = (src: string) =>
  Effect.try({
    try: () => {
      const url = src.split("#", 1)[0] ?? src;
      const comma = url.indexOf(",");
      if (comma < 0) throw new Error("Missing data URL payload.");
      const header = url.slice("data:".length, comma);
      const payload = url.slice(comma + 1);
      const bytes = /;\s*base64\s*$/i.test(header)
        ? Uint8Array.from(atob(decodeURIComponent(payload)), (char) => char.charCodeAt(0))
        : decodePercentBytes(payload);
      return new Blob([bytes], { type: (header.split(";", 1)[0] ?? "").trim() || "text/plain" });
    },
    catch: (): MarkedText => [msg("This inline media could not be decoded.")],
  });

/** apps/web's wording for a failed read, carried to whoever reports it. */
const readFailureText = (error: ImageActionError): MarkedText => {
  const failure = error.failure;
  switch (failure._tag) {
    case "Status":
      return [msg`The file could not be fetched (HTTP ${{ status: failure.status }}).`];
    case "WebPage":
      return [msg("This link returned a web page instead of media. Open the original URL.")];
    default:
      return [
        msg(
          "The file could not be fetched. The host may block browser access (CORS), or the connection may be unavailable.",
        ),
      ];
  }
};

/**
 * apps/web's readAttachmentFile: previewed media as a file for the draft, named as shown and typed
 * by its bytes when the host reports a generic type.
 */
export const readMediaFile = (
  client: HttpClient.HttpClient,
  media: { readonly src: string; readonly name: string; readonly kind: "image" | "video" },
) =>
  (/^data:/i.test(media.src)
    ? readDataUrlBlob(media.src)
    : readImageBlob(client, media.src).pipe(Effect.mapError(readFailureText))
  ).pipe(
    Effect.flatMap((blob) =>
      Effect.promise(() => blob.slice(0, 12).arrayBuffer()).pipe(
        Effect.map(
          (head) =>
            new File([blob], media.name || media.kind, {
              type: previewFileMimeType({
                kind: media.kind,
                reportedType: blob.type,
                head: new Uint8Array(head),
              }),
            }),
        ),
      ),
    ),
  );

const mimeOf = (blob: Blob) => blob.type.split(";", 1)[0];

/** The image as a PNG: decoded and drawn on a canvas unless it already is one. */
const toPng = (blob: Blob) =>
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

/** Saves the image under `name`, fetched as a Blob so desktop's app scheme never navigates. */
export class SaveImage extends Command.Service<SaveImage>()("t3/files/SaveImage", {
  args: { src: Schema.String, name: Schema.String },
  success: Schema.Void,
  error: ImageActionError,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return ({ src, name }) =>
        readImageBlob(client, src).pipe(
          Effect.flatMap((blob) => HtmlFiles.download(new File([blob], name, { type: blob.type }))),
        );
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

export class CopyImage extends Command.Service<CopyImage>()("t3/files/CopyImage", {
  args: { src: Schema.String },
  success: Schema.Void,
  error: ImageActionError,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return ({ src }) =>
        Effect.gen(function* () {
          if (
            typeof navigator === "undefined" ||
            !navigator.clipboard?.write ||
            typeof ClipboardItem === "undefined"
          ) {
            return yield* fail({ _tag: "ClipboardUnavailable" });
          }
          const png = yield* readImageBlob(client, src).pipe(Effect.flatMap(toPng));
          yield* Effect.tryPromise({
            try: () => navigator.clipboard.write([new ClipboardItem({ "image/png": png })]),
            catch: () => fail({ _tag: "ClipboardRefused" }),
          });
        });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

/** Whether this browser can put an image on the clipboard, which apps/web's Copy image needs. */
export const canCopyImage = () =>
  typeof navigator !== "undefined" &&
  Boolean(navigator.clipboard?.write) &&
  typeof ClipboardItem !== "undefined";
