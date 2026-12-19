import {
  THREAD_CACHE_COMPRESSION_MIN_CHARS,
  compressGzipOnThisThread,
  decompressGzipOnThisThread,
  isGzipPayload,
} from "./threadCacheGzip";
import type {
  ThreadCacheWorkerResponse,
  ThreadCacheWorkerTask,
} from "./threadCacheCompression.worker";

type WorkerResult =
  | { readonly _tag: "Value"; readonly value: Uint8Array<ArrayBuffer> | string }
  | { readonly _tag: "Error"; readonly error: string }
  | { readonly _tag: "Unavailable" };

let compressionWorker: Worker | null = null;
let compressionWorkerUnavailable = false;
let nextTaskId = 0;
const pendingTasks = new Map<number, (result: WorkerResult) => void>();

function settleTask(id: number, result: WorkerResult) {
  pendingTasks.get(id)?.(result);
  pendingTasks.delete(id);
}

function startWorker(): Worker | null {
  if (compressionWorker || compressionWorkerUnavailable || typeof Worker !== "function") {
    return compressionWorker;
  }
  try {
    compressionWorker = new Worker(new URL("./threadCacheCompression.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    compressionWorkerUnavailable = true;
    return null;
  }
  compressionWorker.addEventListener(
    "message",
    (event: MessageEvent<ThreadCacheWorkerResponse>) => {
      const data = event.data;
      settleTask(
        data.id,
        "value" in data
          ? { _tag: "Value", value: data.value }
          : { _tag: "Error", error: data.error },
      );
    },
  );
  compressionWorker.addEventListener("error", () => {
    compressionWorkerUnavailable = true;
    compressionWorker?.terminate();
    compressionWorker = null;
    for (const id of pendingTasks.keys()) settleTask(id, { _tag: "Unavailable" });
  });
  return compressionWorker;
}

/**
 * Blink runs `CompressionStream` / `DecompressionStream` synchronously on the calling thread
 * (~14 ms at 400 KB, ~144 ms at 3 MB), so offload gzip to a module worker when available.
 */
async function runInWorker(
  task: ThreadCacheWorkerTask,
  transfer: Array<Transferable> = [],
): Promise<WorkerResult> {
  const worker = startWorker();
  if (!worker) return { _tag: "Unavailable" };
  const id = nextTaskId++;
  return new Promise<WorkerResult>((resolve) => {
    pendingTasks.set(id, resolve);
    try {
      worker.postMessage({ id, task }, transfer);
    } catch {
      pendingTasks.delete(id);
      resolve({ _tag: "Unavailable" });
    }
  });
}

function toOwnedUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export async function compressThreadCachePayload(
  payload: string,
): Promise<Uint8Array<ArrayBuffer> | string> {
  if (
    payload.length < THREAD_CACHE_COMPRESSION_MIN_CHARS ||
    typeof CompressionStream !== "function"
  ) {
    return payload;
  }
  const result = await runInWorker({ kind: "compress", payload });
  if (result._tag === "Value") return result.value;
  if (result._tag === "Error") throw new Error(result.error);
  return compressGzipOnThisThread(payload);
}

export async function decompressThreadCachePayload(bytes: Uint8Array): Promise<string> {
  if (!isGzipPayload(bytes)) {
    throw new Error("Invalid gzip thread cache header.");
  }
  // Keep a copy when transferring to the worker so a worker crash can still fall back cleanly.
  const workerBytes = toOwnedUint8Array(bytes);
  const result = await runInWorker({ kind: "decompress", bytes: workerBytes }, [
    workerBytes.buffer,
  ]);
  if (result._tag === "Value" && typeof result.value === "string") return result.value;
  if (result._tag === "Error") throw new Error(result.error);
  return decompressGzipOnThisThread(bytes);
}
