import { ModelPreviewError } from "@t3tools/client-runtime/model-preview/error";
import {
  MODEL_MAX_BYTES,
  loadModel,
  type ModelCompanionReader,
} from "@t3tools/client-runtime/model-preview/load";
import {
  fingerprintModelCompanions,
  modelRevision,
} from "@t3tools/client-runtime/model-preview/revision";
import { ZipError, type ZipErrorCode } from "@t3tools/client-runtime/zip/error";
import type { ModelPreviewKind } from "@t3tools/shared/filePreview";

import { readBoundedDocument } from "./readBoundedDocument";

/** Unpacks a 3MF off the main thread; the archive limits apply inside the worker. */
async function unpackInWorker(bytes: ArrayBuffer, signal: AbortSignal) {
  signal.throwIfAborted();
  const worker = new Worker(new URL("./modelArchive.worker.ts", import.meta.url), {
    type: "module",
  });
  const listeners = new AbortController();
  try {
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const options = { signal: listeners.signal };
      signal.addEventListener("abort", () => reject(signal.reason), options);
      worker.addEventListener("error", reject, options);
      worker.addEventListener(
        "message",
        (event: MessageEvent<ArrayBuffer | ZipErrorCode | null>) => {
          if (event.data instanceof ArrayBuffer) resolve(event.data);
          else if (event.data !== null) reject(new ZipError({ code: event.data }));
          else reject(new ModelPreviewError({ code: "model-invalid" }));
        },
        options,
      );
      worker.postMessage(bytes, [bytes]);
    });
  } finally {
    listeners.abort();
    worker.terminate();
  }
}

/** Downloads a model within the preview size limit and parses it with its workspace companions. */
export async function fetchModel(input: {
  readonly src: string;
  readonly format: ModelPreviewKind;
  readonly path: string | null;
  readonly readCompanion: ModelCompanionReader | undefined;
  readonly signal: AbortSignal;
  /** Bypasses the HTTP cache, for a reload after the file changed under the same URL. */
  readonly reload?: boolean;
}) {
  const bytes = await readBoundedDocument(
    input.src,
    input.signal,
    MODEL_MAX_BYTES,
    input.reload ? "reload" : "default",
  );
  // Hashed first: unpacking a 3MF hands its bytes to a worker.
  const fileRevision = await modelRevision(bytes);
  const companions = fingerprintModelCompanions(input.readCompanion);
  const model = await loadModel({
    bytes,
    format: input.format,
    path: input.path,
    readCompanion: companions.reader,
    unpackArchive: unpackInWorker,
    signal: input.signal,
  });
  const revision = await companions.revision(fileRevision);
  return { model, revision };
}
