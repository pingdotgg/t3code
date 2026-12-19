import { compressGzipOnThisThread, decompressGzipOnThisThread } from "./threadCacheGzip";

export type ThreadCacheWorkerTask =
  | { readonly kind: "compress"; readonly payload: string }
  | { readonly kind: "decompress"; readonly bytes: Uint8Array<ArrayBuffer> };

export type ThreadCacheWorkerResponse =
  | { readonly id: number; readonly value: Uint8Array<ArrayBuffer> | string }
  | { readonly id: number; readonly error: string };

async function run(task: ThreadCacheWorkerTask): Promise<Uint8Array<ArrayBuffer> | string> {
  switch (task.kind) {
    case "compress":
      return compressGzipOnThisThread(task.payload);
    case "decompress":
      return decompressGzipOnThisThread(task.bytes);
  }
}

self.addEventListener(
  "message",
  (event: MessageEvent<{ readonly id: number; readonly task: ThreadCacheWorkerTask }>) => {
    const { id, task } = event.data;
    void run(task).then(
      (value) => {
        const transfer = value instanceof Uint8Array ? [value.buffer] : [];
        self.postMessage({ id, value } satisfies ThreadCacheWorkerResponse, { transfer });
      },
      (cause: unknown) => {
        self.postMessage({ id, error: String(cause) } satisfies ThreadCacheWorkerResponse, {
          transfer: [],
        });
      },
    );
  },
);
