import { downloadWithRetry, filePreviewResponseSize } from "@t3tools/client-runtime/file-preview";
import { isPreviewError, PreviewError } from "./previewFailure";

interface ReadOptions {
  cache?: RequestCache;
  sizeBytes?: number | undefined;
}

export function readBoundedDocument(
  src: string,
  signal: AbortSignal,
  limit: number,
  options: ReadOptions = {},
) {
  // The host's own answer, such as a file that is gone, is final; only a broken transfer is retried.
  let refused = false;
  return downloadWithRetry(
    (_, isRetry) =>
      readOnce(src, signal, limit, isRetry ? { ...options, cache: "reload" } : options, () => {
        refused = true;
      }),
    {
      signal,
      canRetry: (cause) =>
        !refused &&
        !src.startsWith("blob:") &&
        (!isPreviewError(cause) || cause.code === "document-unavailable"),
    },
  );
}

async function readOnce(
  src: string,
  signal: AbortSignal,
  limit: number,
  options: ReadOptions,
  onRefused: () => void,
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
    onRefused();
    void response.body?.cancel().catch(() => undefined);
    throw new PreviewError({ code: "document-unavailable" });
  }
  if (limit === Infinity) return response.arrayBuffer();
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw new PreviewError({ code: "document-too-large" });
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new Blob(chunks).arrayBuffer();
}
