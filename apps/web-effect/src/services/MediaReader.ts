import { errorI18nMessage, MarkedText } from "@t3tools/client-runtime/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { readMediaBlob } from "../lib/mediaContent.ts";

/** A media read that failed, in words the reader sees. */
export class MediaReadError extends Schema.TaggedError<MediaReadError>()("MediaReadError", {
  text: MarkedText,
}) {}

/** A failure as the media read reports it, or the generic words when it gave none. */
export const mediaReadError = (cause: unknown) =>
  new MediaReadError({ text: errorI18nMessage(cause) ?? [msg("The media action failed.")] });

/**
 * Reads the bytes behind a preview for a media action (Add to chat, Save image, Copy image):
 * inline data decoded, else fetched, else read by the desktop app.
 */
export class MediaReader extends Context.Service<
  MediaReader,
  { readonly read: (src: string) => Effect.Effect<Blob, MediaReadError> }
>()("@t3tools/web-effect/services/MediaReader") {}

/** The browser's fetch, and the desktop app's native read where fetch cannot reach. */
export const layerBrowser = Layer.succeed(
  MediaReader,
  MediaReader.of({
    read: Effect.fn("MediaReader.read")((src: string) =>
      Effect.tryPromise({ try: () => readMediaBlob(src), catch: mediaReadError }),
    ),
  }),
);
