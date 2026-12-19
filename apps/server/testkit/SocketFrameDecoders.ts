import * as NodeZlib from "node:zlib";

import {
  SOCKET_FRAME_LENGTH_BYTES,
  SOCKET_ZSTD_WINDOW_LOG_MAX,
  type SocketFrameDecoder,
  type SocketFrameDecoders,
} from "@t3tools/shared/socketFrameCodec";

const makeDecoder = (stream: NodeZlib.ZstdDecompress | NodeZlib.InflateRaw): SocketFrameDecoder => {
  let output: Array<Buffer> = [];
  let streamError: Error | undefined;
  stream.on("data", (chunk: Buffer) => output.push(chunk));
  stream.on("error", (error) => {
    streamError ??= error;
  });
  return {
    decode: (frame) =>
      new Promise((resolve, reject) => {
        stream.write(frame, (error) => {
          const bytes = Buffer.concat(output);
          output = [];
          const failure = error ?? streamError;
          if (failure) return reject(failure);
          if (
            bytes.length < SOCKET_FRAME_LENGTH_BYTES ||
            bytes.readUInt32LE(0) !== bytes.length - SOCKET_FRAME_LENGTH_BYTES
          ) {
            return reject(new Error("Socket frame does not hold exactly one message"));
          }
          resolve(bytes.toString("utf8", SOCKET_FRAME_LENGTH_BYTES));
        });
      }),
    close: () => stream.destroy(),
  };
};

/** Reference decoders for both socket frame codecs, standing in for a phone or a browser. */
export const nodeSocketFrameDecoders = {
  zstd: () =>
    makeDecoder(
      NodeZlib.createZstdDecompress({
        params: { [NodeZlib.constants.ZSTD_d_windowLogMax]: SOCKET_ZSTD_WINDOW_LOG_MAX },
      }),
    ),
  deflate: () => makeDecoder(NodeZlib.createInflateRaw()),
} satisfies SocketFrameDecoders;
