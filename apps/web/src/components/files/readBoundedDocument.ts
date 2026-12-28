import {
  downloadError,
  downloadWithRetry,
  filePreviewResponseSize,
} from "@t3tools/client-runtime/file-preview";
import { downloadResponse } from "./downloadResponse";
import { withPreviewProgress, type PreviewDownload } from "./previewDownload";
import { isPreviewError, PreviewError } from "./previewFailure";

interface ReadOptions {
  cache?: RequestCache;
  onProgress?: (value: PreviewDownload | null) => void;
  sizeBytes?: number | undefined;
}

export function readBoundedDocument(
  src: string,
  signal: AbortSignal,
  limit: number,
  options: ReadOptions = {},
) {
  const load = (signal: AbortSignal, update?: (received: number, size?: number) => void) =>
    downloadWithRetry(
      (_, isRetry) => {
        if (isRetry) update?.(0, options.sizeBytes);
        return readOnce(
          src,
          signal,
          limit,
          isRetry ? { ...options, cache: "reload" } : options,
          update,
        );
      },
      {
        signal,
        canRetry: (cause) =>
          !src.startsWith("blob:") &&
          (!isPreviewError(cause) || cause.code === "document-unavailable"),
      },
    );
  return options.onProgress && !src.startsWith("blob:")
    ? withPreviewProgress(
        signal,
        options.onProgress,
        load,
        options.sizeBytes,
        limit === Infinity ? undefined : 30_000,
      )
    : load(signal);
}

async function readOnce(
  src: string,
  signal: AbortSignal,
  limit: number,
  options: ReadOptions,
  update?: (received: number, size?: number) => void,
) {
  if (options.sizeBytes !== undefined && options.sizeBytes > limit)
    throw new PreviewError({ code: "document-too-large", sizeBytes: options.sizeBytes });
  const response = await fetch(src, { signal, cache: options.cache ?? "default" }).catch(() => {
    signal.throwIfAborted();
    throw new PreviewError({ code: "document-unavailable" });
  });
  const sizeBytes = filePreviewResponseSize(response) ?? options.sizeBytes;
  if (response.status === 413 || (sizeBytes ?? 0) > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw new PreviewError({ code: "document-too-large", sizeBytes });
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw downloadError(response, new PreviewError({ code: "document-unavailable" }));
  }
  if (limit === Infinity)
    return downloadResponse(response, update ? { signal, update } : undefined).arrayBuffer();
  update?.(0, sizeBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new PreviewError({ code: "document-too-large" });
      update?.(size, sizeBytes);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new Blob(chunks).arrayBuffer();
}
