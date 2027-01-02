import * as NodeZlib from "node:zlib";

import { expect, it } from "vite-plus/test";

import wasmDataUrl from "./zstd/zstdStream.wasm?inline";
import { loadZstd } from "./zstdDecoder";

it("decodes flushed zstd frames of any size, and rejects a corrupt one", async () => {
  const messages = ["{}", "é€😀".repeat(40_000), '{"_tag":"Pong"}', "x".repeat(65_536), "last"];
  const stream = NodeZlib.createZstdCompress({ flush: NodeZlib.constants.ZSTD_e_flush });
  let output: Array<Buffer> = [];
  stream.on("data", (chunk: Buffer) => output.push(chunk));
  const frames: Array<Uint8Array> = [];
  for (const message of messages) {
    await new Promise((resolve) => stream.write(message, resolve));
    frames.push(Buffer.concat(output));
    output = [];
  }

  const open = await loadZstd(Buffer.from(wasmDataUrl.split(",")[1]!, "base64"));
  const decoder = open();
  expect(frames.map(decoder.decode)).toEqual(messages);
  decoder.close();

  expect(() => open().decode(new Uint8Array(64).fill(7))).toThrow("corrupt");
});
