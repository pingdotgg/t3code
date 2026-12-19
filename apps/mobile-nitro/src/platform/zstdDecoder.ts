import { SocketZstdDecoder } from "@t3tools/client-runtime/rpc";
import type { SocketFrameDecoder } from "@t3tools/shared/socketFrameCodec";
import { T3ZstdDecoder } from "app-t3platform";
import * as Layer from "effect/Layer";

import { toArrayBuffer } from "./native.ts";

// Both of this app's sockets hand JavaScript a binary frame as an ArrayBuffer, so the decoder
// sits beside them rather than inside one. The call is synchronous on the JS thread, and a frame
// is one part of at most 48 KiB of text: a large snapshot is many short calls, not one long one.
function makeZstdDecoder(): SocketFrameDecoder {
  const decoder = new T3ZstdDecoder();
  return {
    decode: (frame) => decoder.decode(toArrayBuffer(frame)),
    close: () => decoder.dispose(),
  };
}

export const layer = Layer.succeed(SocketZstdDecoder, makeZstdDecoder);
