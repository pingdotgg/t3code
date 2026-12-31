import {
  AttachmentUploadError,
  attachmentUploadAdvice,
} from "@t3tools/client-runtime/state/attachment-uploads";
import { type Marked, translatableMessage } from "@t3tools/client-runtime/errors";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { msg } from "gt-i18n";

const UPLOAD_STALL_TIMEOUT_MS = 5 * 60_000;

/**
 * An XHR `timeout` counts from the start of the request. Moving it forward with each progress
 * event lets a large file take as long as it needs and still ends one that stops moving.
 */
export const stallTimeoutAfter = (elapsedMs: number) =>
  Math.ceil(elapsedMs) + UPLOAD_STALL_TIMEOUT_MS;

/** The share of the file sent, when the browser knows the total. */
export const uploadProgress = (event: {
  readonly lengthComputable: boolean;
  readonly loaded: number;
  readonly total: number;
}): number | null =>
  event.lengthComputable && event.total > 0 ? event.loaded / event.total : null;

export interface Upload {
  readonly file: Blob;
  readonly mimeType: string;
  readonly onProgress: (progress: number) => void;
}

/** apps/web: what fixes a refused upload, else the status that refused it. */
export const uploadRejection = (status: number): Marked =>
  attachmentUploadAdvice(status) ?? msg`Upload rejected (${{ status }})`;

/** Sends an attachment's bytes to a signed upload URL, reporting progress; interrupting aborts. */
export class UploadTransport extends Context.Service<
  UploadTransport,
  { readonly post: (url: string, upload: Upload) => Effect.Effect<void, AttachmentUploadError> }
>()("@t3tools/web-effect/services/UploadTransport") {}

/** apps/web's uploadBytes: an XHR, for its upload progress. */
export const layerXhr = Layer.succeed(
  UploadTransport,
  UploadTransport.of({
    post: Effect.fn("UploadTransport.post")(function* (url, upload) {
      return yield* Effect.callback<void, AttachmentUploadError>((resume) => {
        const fail = (text: Marked) =>
          resume(
            Effect.fail(new AttachmentUploadError({ ...translatableMessage(text), cause: null })),
          );
        const xhr = new XMLHttpRequest();
        xhr.open("POST", url, true);
        xhr.timeout = UPLOAD_STALL_TIMEOUT_MS;
        xhr.setRequestHeader("Content-Type", upload.mimeType);
        const startedAt = performance.now();
        xhr.upload.addEventListener("progress", (event) => {
          xhr.timeout = stallTimeoutAfter(performance.now() - startedAt);
          const progress = uploadProgress(event);
          if (progress !== null) upload.onProgress(progress);
        });
        xhr.addEventListener("load", () =>
          xhr.status >= 200 && xhr.status < 300
            ? resume(Effect.void)
            : fail(uploadRejection(xhr.status)),
        );
        xhr.addEventListener("error", () => fail(msg("Check the connection and try again.")));
        xhr.addEventListener("timeout", () => fail(msg("Upload timed out")));
        xhr.send(upload.file);
        return Effect.sync(() => xhr.abort());
      });
    }),
  }),
);
