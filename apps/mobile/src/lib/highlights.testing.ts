import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

// The combined-module line-record API, which the package does not declare.
interface LineRecordHighlighter {
  writeInput(input: string): number;
  tokenizeLineRecords(language: number, byteLength: number): Uint32Array;
}

// The package exports neither the class nor the embedded module; the generator reads `dist` too.
const dist = new URL(
  "dist/",
  NodeURL.pathToFileURL(
    NodeModule.createRequire(import.meta.url).resolve("@pierre/highlights/package.json"),
  ),
);
const { HighlightsHighlighter, wasmBytes } = (await import(
  new URL("highlighter.js", dist).href
)) as {
  HighlightsHighlighter: new (module: WebAssembly.Module) => LineRecordHighlighter;
  wasmBytes(wasm: string): Uint8Array<ArrayBuffer>;
};
const { default: wasm } = (await import(new URL("highlights.wasm.mjs", dist).href)) as {
  default: string;
};
const wasmModule = new WebAssembly.Module(wasmBytes(wasm));

/**
 * Stands in for the T3Highlights hybrid object with the WebAssembly build it is
 * compiled from. Return it from a mocked `NitroModules.createHybridObject`.
 */
export function createWasmHighlightsModule() {
  const highlighter = new HighlightsHighlighter(wasmModule);
  return {
    tokenize(source: string, language: number): ArrayBuffer {
      const records = highlighter.tokenizeLineRecords(language, highlighter.writeInput(source));
      // The view points into WebAssembly memory that the next call reuses.
      return records.slice().buffer;
    },
  };
}
