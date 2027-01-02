import { SocketZstdDecoder } from "@t3tools/client-runtime/rpc";
import { T3ZstdDecoder } from "app-t3platform";
import * as Layer from "effect/Layer";

import { toArrayBuffer } from "./native.ts";

export const layer = Layer.succeed(SocketZstdDecoder, () => {
  const decoder = new T3ZstdDecoder();
  return {
    decode: (frame) => decoder.decode(toArrayBuffer(frame)),
    close: () => decoder.dispose(),
  };
});
