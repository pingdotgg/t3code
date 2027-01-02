import { SocketZstdDecoder } from "@t3tools/client-runtime/rpc";
import type { SocketFrameDecoder } from "@t3tools/shared/socketFrameCodec";
import * as Layer from "effect/Layer";

import zstdWasmUrl from "./zstd/zstdStream.wasm?url&no-inline";

/** Exports of zstd/zstdStream.c. */
interface ZstdExports extends WebAssembly.Exports {
  readonly memory: WebAssembly.Memory;
  readonly _initialize: () => void;
  readonly malloc: (size: number) => number;
  readonly free: (pointer: number) => void;
  readonly stream_create: () => number;
  readonly stream_free: (stream: number) => void;
  readonly stream_consumed: () => number;
  readonly stream_decode: (
    stream: number,
    source: number,
    size: number,
    target: number,
    capacity: number,
  ) => number;
}

// A frame part (48 KiB) and its compressed form fit; anything longer takes more than one call.
const BUFFER_BYTES = 64 * 1024;

export async function loadZstd(wasm: BufferSource): Promise<() => SocketFrameDecoder> {
  const { instance } = await WebAssembly.instantiate(wasm, {
    env: { emscripten_notify_memory_growth: () => undefined },
  });
  const zstd = instance.exports as ZstdExports;
  zstd._initialize();
  // Every socket decodes synchronously, so they share the buffers.
  const source = zstd.malloc(BUFFER_BYTES);
  const target = zstd.malloc(BUFFER_BYTES);

  return () => {
    const stream = zstd.stream_create();
    if (source === 0 || target === 0 || stream === 0) throw new Error("zstd is out of memory");
    const text = new TextDecoder("utf-8", { ignoreBOM: true });
    return {
      decode: (frame) => {
        let decoded = "";
        let offset = 0;
        let written: number;
        do {
          const input = frame.subarray(offset, offset + BUFFER_BYTES);
          new Uint8Array(zstd.memory.buffer, source).set(input);
          written = zstd.stream_decode(stream, source, input.length, target, BUFFER_BYTES);
          if (written < 0) throw new Error("zstd socket frame is corrupt");
          offset += zstd.stream_consumed();
          const more = offset < frame.length || written === BUFFER_BYTES;
          decoded += text.decode(new Uint8Array(zstd.memory.buffer, target, written), {
            stream: more,
          });
        } while (offset < frame.length || written === BUFFER_BYTES);
        return decoded;
      },
      close: () => zstd.stream_free(stream),
    };
  };
}

/** Loads beside the first connection, which waits for it only once a server has accepted zstd. */
export const layer = Layer.sync(SocketZstdDecoder, () => {
  const zstd = fetch(zstdWasmUrl)
    .then((response) => {
      if (!response.ok) throw new Error(`Could not load the zstd decoder (${response.status})`);
      return response.arrayBuffer();
    })
    .then(loadZstd);
  // Reported by the socket that needs it.
  zstd.catch(() => undefined);
  return async () => (await zstd)();
});
