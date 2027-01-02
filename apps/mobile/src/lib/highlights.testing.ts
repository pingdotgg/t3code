// oxlint-disable-next-line effecttsgo/node-builtin-import -- Mock factories load the WebAssembly file synchronously, outside Effect.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import { init } from "@pierre/highlights";

const wasmPath = NodeModule.createRequire(import.meta.url).resolve(
  "@pierre/highlights/highlights.wasm",
);

// The highlighter's line-record API, which `Highlighter` does not declare.
interface LineRecordHighlighter {
  writeInput(input: string): number;
  tokenizeLineRecords(language: number, byteLength: number): Uint32Array;
}

/**
 * Stands in for the T3Highlights hybrid object with the WebAssembly build it is
 * compiled from. Return it from a mocked `NitroModules.createHybridObject`.
 */
export function createWasmHighlightsModule() {
  const highlighter = init(
    new WebAssembly.Module(NodeFS.readFileSync(wasmPath)),
  ) as unknown as LineRecordHighlighter;
  return {
    tokenize(source: string, language: number): ArrayBuffer {
      const records = highlighter.tokenizeLineRecords(language, highlighter.writeInput(source));
      // The view points into WebAssembly memory that the next call reuses.
      return records.slice().buffer;
    },
  };
}
