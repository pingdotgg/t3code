import * as NodeZlib from "node:zlib";

import { describe, expect, it } from "@effect/vitest";

import { availableSocketFrameDecoders } from "./socketFrameDecoders.ts";

/** The server's `deflate` frame codec: one raw deflate stream, sync-flushed per message. */
const makeDeflateEncoder = () => {
  const stream = NodeZlib.createDeflateRaw({ flush: NodeZlib.constants.Z_SYNC_FLUSH });
  let output: Array<Buffer> = [];
  stream.on("data", (chunk: Buffer) => output.push(chunk));
  return (text: string) =>
    new Promise<Uint8Array>((resolve) => {
      const message = Buffer.alloc(4 + Buffer.byteLength(text));
      message.writeUInt32LE(message.length - 4, 0);
      message.write(text, 4);
      stream.write(message, () => {
        resolve(new Uint8Array(Buffer.concat(output)));
        output = [];
      });
    });
};

describe("socket frame decoders", () => {
  it("inflates each deflate frame to its message without waiting for the next frame", async () => {
    const encode = makeDeflateEncoder();
    const decoder = availableSocketFrameDecoders(undefined).deflate!();
    // The last one inflates to more than one chunk of the browser's output.
    const messages = [
      '{"_tag":"Pong"}',
      "",
      "é€😀".repeat(500),
      JSON.stringify([..."x".repeat(90_000)]),
    ];
    for (const message of [...messages, ...messages]) {
      expect(await decoder.decode(await encode(message))).toBe(message);
    }
    decoder.close();
  });

  it("rejects a corrupt deflate frame", async () => {
    const encode = makeDeflateEncoder();
    const decoder = availableSocketFrameDecoders(undefined).deflate!();
    expect(await decoder.decode(await encode("first"))).toBe("first");
    const corrupt = await encode("second".repeat(100));
    corrupt.fill(0xff, 0, 4);
    await expect(decoder.decode(corrupt)).rejects.toThrow();
    decoder.close();
  });
});
