import { SocketZstdDecoder } from "@t3tools/client-runtime/rpc";
import type { T3ZstdDecoder } from "@t3tools/mobile-zstd-native";
import type { OpenSocketFrameDecoder } from "@t3tools/shared/socketFrameCodec";
import * as Layer from "effect/Layer";
import { NitroModules } from "react-native-nitro-modules";

// Missing from binaries built before modules/t3-zstd shipped; those keep permessage-deflate.
const open: OpenSocketFrameDecoder | undefined = NitroModules.hasHybridObject("T3ZstdDecoder")
  ? () => {
      const decoder = NitroModules.createHybridObject<T3ZstdDecoder>("T3ZstdDecoder");
      return {
        decode: (frame) =>
          decoder.decode(
            frame.byteLength === frame.buffer.byteLength
              ? (frame.buffer as ArrayBuffer)
              : (frame.slice().buffer as ArrayBuffer),
          ),
        close: () => decoder.dispose(),
      };
    }
  : undefined;

export const layer = Layer.succeed(SocketZstdDecoder, open);
