import * as NodeZlib from "node:zlib";

import type { SocketFrameDecoder } from "@t3tools/shared/socketFrameCodec";

/** Decodes a server's zstd socket frames with Node's zlib, standing in for a client. */
export function openNodeZstdDecoder(): SocketFrameDecoder {
  const stream = NodeZlib.createZstdDecompress() as NodeZlib.ZstdDecompress & {
    readonly _handle: { writeSync(...args: ReadonlyArray<unknown>): void };
    readonly _writeState: Uint32Array;
  };
  stream.on("error", () => undefined);
  const chunk = Buffer.allocUnsafe(64 * 1024);
  return {
    decode: (frame) => {
      const output: Array<Buffer> = [];
      let inputLeft = frame.length;
      let outputLeft: number;
      do {
        stream._handle.writeSync(
          NodeZlib.constants.ZSTD_e_continue,
          frame,
          frame.length - inputLeft,
          inputLeft,
          chunk,
          0,
          chunk.length,
        );
        if (stream.destroyed) throw stream.errored ?? new Error("zstd stream failed");
        outputLeft = stream._writeState[0]!;
        inputLeft = stream._writeState[1]!;
        output.push(Buffer.from(chunk.subarray(0, chunk.length - outputLeft)));
      } while (outputLeft === 0);
      return Buffer.concat(output).toString();
    },
    close: () => void stream.destroy(),
  };
}
