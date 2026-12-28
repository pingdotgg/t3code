import { filePreviewResponseSize } from "@t3tools/client-runtime/file-preview";

export interface FileDownload {
  readonly signal: AbortSignal;
  readonly update: (bytes: number, total?: number) => void;
}

export function downloadResponse(response: Response, download?: FileDownload) {
  if (!download || !response.body) return response;
  const total = filePreviewResponseSize(response);
  download.update(0, total);
  let received = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, stream) {
        received += chunk.byteLength;
        download.update(received, total);
        stream.enqueue(chunk);
      },
    }),
    { signal: download.signal },
  );
  return new Response(body, { headers: response.headers });
}
