import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MarkedText } from "@t3tools/client-runtime/errors";
import {
  decodeFilePreviewText,
  FILE_TEXT_PREVIEW_MAX_BYTES,
  type FilePreviewDecodeError,
  isFilePreviewDecodeError,
} from "@t3tools/shared/filePreview";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Query from "effect/ui/Query";

import { environmentRouter } from "../../queries/environment.ts";
import { FilesApi } from "../../services/FilesApi.ts";
import { workspaceHostPath } from "./fileActions.ts";
import { DOWNLOAD_RETRY_DELAY } from "./previewWorker.ts";

export const PreviewText = Schema.Struct({ text: Schema.String, truncated: Schema.Boolean });
export type PreviewText = typeof PreviewText.Type;

/**
 * apps/web's readFilePreviewResponse: the first 1 MB of a file's text, even when the host
 * ignores the range, decoded as UTF-8 or GB18030.
 */
export const readPreviewText = Effect.fn("readPreviewText")(function* (
  url: string,
  sizeBytes: number,
) {
  const client = yield* HttpClient.HttpClient;
  let length = 0;
  const download = Effect.suspend(() => {
    length = 0;
    return client
      .get(url, {
        headers: sizeBytes > 0 ? { Range: `bytes=0-${FILE_TEXT_PREVIEW_MAX_BYTES}` } : {},
      })
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) =>
          response.stream.pipe(
            Stream.takeUntil((chunk) => (length += chunk.length) > FILE_TEXT_PREVIEW_MAX_BYTES),
            Stream.runCollect,
          ),
        ),
      );
  });
  const chunks = yield* download.pipe(
    // apps/web's downloadWithRetry: once more after a dropped connection, not after a refusal.
    Effect.retry({
      times: 1,
      schedule: Schedule.spaced(DOWNLOAD_RETRY_DELAY),
      while: (error) => {
        const status = error.response?.status ?? 0;
        return !url.startsWith("blob:") && (status < 400 || status >= 500);
      },
    }),
    Effect.mapError((): MarkedText => [
      msg("The file could not be loaded. Reconnect and try again."),
    ]),
  );
  return yield* Effect.try({
    try: (): PreviewText => {
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk.subarray(0, bytes.length - offset), offset);
        offset += Math.min(chunk.length, bytes.length - offset);
      }
      return decodeFilePreviewText(bytes);
    },
    catch: (cause): MarkedText | FilePreviewDecodeError =>
      isFilePreviewDecodeError(cause)
        ? cause
        : cause instanceof Error
          ? [cause.message]
          : [msg("Could not load this file.")],
  });
});

/** Why a file's bytes are not shown as text, as the preview failure codes say it. */
export const decodeErrorText = (error: FilePreviewDecodeError): MarkedText =>
  error.code === "text-binary"
    ? [msg("This file contains binary data.")]
    : [msg("This file is not UTF-8 text. Open it in another app to view its contents.")];

export class PreviewTextError extends Schema.TaggedError<PreviewTextError>()("PreviewTextError", {
  message: MarkedText,
}) {}

/**
 * apps/web's document preview of a workspace file the server would not read as text (say a CSV
 * that is not UTF-8): its text read again from a download URL.
 */
export class ReadUndecodedFileText extends Query.Service<ReadUndecodedFileText>()(
  "files/ReadUndecodedFileText",
  {
    args: {
      environmentId: EnvironmentId,
      cwd: Schema.String,
      relativePath: Schema.String,
      threadId: Schema.NullOr(ThreadId),
    },
    success: PreviewText,
    error: PreviewTextError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<FilesApi>();
      const client = yield* HttpClient.HttpClient;
      return ({ environmentId, cwd, relativePath, threadId }) =>
        route
          .effect(
            environmentId,
            Effect.flatMap(FilesApi, (files) =>
              // apps/web asks by host path: a draft's thread doesn't exist on the server yet.
              files.createFileUrl({
                threadId,
                cwd,
                relativePath: workspaceHostPath(cwd, relativePath),
                download: true,
              }),
            ),
          )
          .pipe(
            Effect.mapError((): MarkedText => [msg("Reconnect to the environment and try again.")]),
            Effect.flatMap((url) => readPreviewText(url, 0)),
            Effect.provideService(HttpClient.HttpClient, client),
            Effect.mapError(
              (error) =>
                new PreviewTextError({
                  message: isFilePreviewDecodeError(error) ? decodeErrorText(error) : error,
                }),
            ),
          );
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
