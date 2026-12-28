import { type DownloadProgress, trackDownload } from "@t3tools/client-runtime/download-progress";
import { PreviewError } from "./previewFailure";

export type PreviewDownload = DownloadProgress & { readonly cancel: () => void };

export async function withPreviewProgress<T>(
  parent: AbortSignal,
  publish: (value: PreviewDownload | null) => void,
  read: (signal: AbortSignal, update: ReturnType<typeof trackDownload>["update"]) => Promise<T>,
  size?: number,
  idleTimeoutMs?: number,
) {
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  const cancel = () => controller.abort();
  let lastChange = performance.now();
  let lastBytes = 0;
  let timedOut = false;
  const meter = trackDownload(
    signal,
    (progress) => {
      if (idleTimeoutMs !== undefined) {
        const now = performance.now();
        if (progress.receivedBytes !== lastBytes) lastChange = now;
        lastBytes = progress.receivedBytes;
        if (now - lastChange >= idleTimeoutMs) {
          timedOut = true;
          controller.abort();
          return;
        }
      }
      publish({ ...progress, cancel });
    },
    size,
  );
  try {
    const result = await read(signal, meter.update);
    signal.throwIfAborted();
    return result;
  } catch (cause) {
    if (timedOut) throw new PreviewError({ code: "document-unavailable" });
    if (controller.signal.aborted) throw new PreviewError({ code: "download-cancelled" });
    throw cause;
  } finally {
    meter.stop();
    if (!parent.aborted) publish(null);
  }
}
