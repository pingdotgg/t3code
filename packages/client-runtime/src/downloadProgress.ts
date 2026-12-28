import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg, type M } from "gt-i18n";

export interface DownloadProgress {
  readonly receivedBytes: number;
  readonly totalBytes: number | undefined;
  readonly bytesPerSecond: number | null;
  readonly elapsedMs: number;
}

// Sample the reader, not each network callback. A stalled request ages down to zero,
// and a cached response finishes before the first sample.
export function trackDownload(
  signal: AbortSignal | undefined,
  publish: (value: DownloadProgress) => void,
  initialTotal?: number,
) {
  let started = performance.now();
  let received = 0;
  let total = initialTotal;
  const samples = [{ at: started, bytes: 0 }];
  // oxlint-disable-next-line effecttsgo/global-timers -- Native download callbacks and browser workers run outside the Effect runtime.
  const timer = setInterval(() => {
    const at = performance.now();
    const first = samples[0]!;
    const duration = at - first.at;
    if (duration <= 0) return;
    publish({
      receivedBytes: received,
      totalBytes: total && Number.isSafeInteger(total) && total >= received ? total : undefined,
      bytesPerSecond:
        received > 0 ? Math.round(((received - first.bytes) * 1000) / duration) : null,
      elapsedMs: at - started,
    });
    samples.push({ at, bytes: received });
    if (samples.length > 5) samples.shift();
  }, 400);
  const stop = () => {
    clearInterval(timer);
    signal?.removeEventListener("abort", stop);
  };
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });
  return {
    stop,
    update(bytes: number, size = initialTotal) {
      if (bytes < received) {
        started = performance.now();
        samples.splice(0, samples.length, { at: started, bytes: 0 });
      }
      received = bytes;
      total = size;
    },
  };
}

export async function withDownloadProgress<T>(
  signal: AbortSignal,
  publish: (value: DownloadProgress | null) => void,
  read: (update: ReturnType<typeof trackDownload>["update"]) => Promise<T>,
) {
  const meter = trackDownload(signal, publish);
  try {
    return await read(meter.update);
  } finally {
    meter.stop();
    if (!signal.aborted) publish(null);
  }
}

export function downloadDetails(progress: DownloadProgress, m: M) {
  const { receivedBytes, totalBytes, bytesPerSecond } = progress;
  const fraction = totalBytes === undefined ? null : receivedBytes / totalBytes;
  const received = formatBytes(receivedBytes);
  return {
    fraction,
    percent: fraction === null ? null : `${Math.floor(fraction * 100)}%`,
    amount:
      totalBytes !== undefined
        ? `${received} / ${formatBytes(totalBytes)}`
        : receivedBytes > 0
          ? m(msg`${{ received }} received`)
          : m(msg("Waiting for data…")),
    speed: bytesPerSecond === null ? null : `${formatBytes(bytesPerSecond)}/s`,
  };
}
