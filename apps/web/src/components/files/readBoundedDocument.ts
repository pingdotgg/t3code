import { filePreviewResponseSize } from "@t3tools/client-runtime/file-preview";
import { PreviewError } from "./previewFailure";

export async function readBoundedDocument(
  src: string,
  signal: AbortSignal,
  limit: number,
  options: { cache?: RequestCache; sizeBytes?: number | undefined } = {},
) {
  if (options.sizeBytes !== undefined && options.sizeBytes > limit)
    throw new PreviewError({ code: "document-too-large", sizeBytes: options.sizeBytes });
  // A connection can drop before the response or partway through its body.
  const unavailable = (): never => {
    signal.throwIfAborted();
    throw new PreviewError({ code: "document-unavailable" });
  };
  const response = await fetch(src, { signal, cache: options.cache ?? "default" }).catch(
    unavailable,
  );
  const sizeBytes = filePreviewResponseSize(response) ?? options.sizeBytes;
  if (response.status === 413 || (sizeBytes ?? 0) > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw new PreviewError({ code: "document-too-large", sizeBytes });
  }
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new PreviewError({ code: "document-unavailable" });
  }
  if (limit === Infinity) return response.arrayBuffer().catch(unavailable);
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read().catch(unavailable);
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
