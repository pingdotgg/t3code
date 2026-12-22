import { downloadError, downloadWithRetry } from "@t3tools/client-runtime/file-preview";

import { OFFICE_PREVIEW_MAX_BYTES } from "./officePreviewProtocol";
import { isPreviewError, PreviewError } from "./previewFailure";

export function readBoundedDocument(
  src: string,
  signal: AbortSignal,
  cache: RequestCache = "default",
) {
  return downloadWithRetry((_, isRetry) => readOnce(src, signal, isRetry ? "reload" : cache), {
    signal,
    canRetry: (cause) =>
      !src.startsWith("blob:") && (!isPreviewError(cause) || cause.code !== "file-too-large"),
  });
}

async function readOnce(src: string, signal: AbortSignal, cache: RequestCache) {
  const response = await fetch(src, { signal, cache });
  const isTooLarge = Number(response.headers.get("content-length")) > OFFICE_PREVIEW_MAX_BYTES;
  if (!response.ok || !response.body || isTooLarge) {
    void response.body?.cancel().catch(() => undefined);
    throw response.ok && isTooLarge
      ? new PreviewError({ code: "file-too-large" })
      : downloadError(response, new PreviewError({ code: "file-load-failed" }));
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > OFFICE_PREVIEW_MAX_BYTES) throw new PreviewError({ code: "file-too-large" });
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  return new Blob(chunks).arrayBuffer();
}
