// @effect-diagnostics nodeBuiltinImport:off - test helper that loads the WebAssembly build from disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";

const MODE_UTF16_LINE_RECORDS = 3;
const INPUT_PADDING = 96;
const PAGE_SIZE = 65536;
const ID_CLASSES = [/^\p{ID_Start}$/u, /^[\u200C\u200D\p{ID_Continue}]$/u];

/**
 * Stands in for the T3Highlights hybrid object with the WebAssembly build it is
 * compiled from, driven the way modules/t3-highlights/cpp/t3_highlights.c drives
 * it. Return it from a mocked `NitroModules.createHybridObject`.
 */
export function createWasmHighlightsModule() {
  const require = NodeModule.createRequire(import.meta.url);
  const wasm = NodeFS.readFileSync(require.resolve("@pierre/highlights/highlights.wasm"));
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let memory: WebAssembly.Memory | undefined;
  const idClass = (pattern: RegExp) => (ptr: number, length: number) =>
    pattern.test(decoder.decode(new Uint8Array(memory!.buffer, ptr, length))) ? 1 : 0;
  const instance = new WebAssembly.Instance(new WebAssembly.Module(wasm), {
    env: {
      is_id_start: idClass(ID_CLASSES[0]!),
      is_id_continue: idClass(ID_CLASSES[1]!),
      lex_line: () => 0,
      fence_language: () => 0,
      fence_lex: () => 0,
    },
  });
  const exports = instance.exports as {
    memory: WebAssembly.Memory;
    inputPtr: WebAssembly.Global;
    highlight: () => void;
  };
  memory = exports.memory;
  const inputPtr = Number(exports.inputPtr.value);

  return {
    tokenize(source: string, language: number): ArrayBuffer {
      const bytes = encoder.encode(source);
      const needed = inputPtr + bytes.length + INPUT_PADDING;
      if (needed > memory!.buffer.byteLength) {
        memory!.grow(Math.ceil((needed - memory!.buffer.byteLength) / PAGE_SIZE));
      }
      const data = new Uint8Array(memory!.buffer);
      data.set(bytes, inputPtr);
      data[inputPtr + bytes.length] = 0;
      const header = new DataView(memory!.buffer);
      header.setUint8(0, language);
      header.setUint8(1, MODE_UTF16_LINE_RECORDS);
      header.setUint32(2, bytes.length, true);
      exports.highlight();
      // The lexer can grow memory, which detaches the views above.
      const out = new DataView(memory!.buffer);
      const start = out.getUint32(6, true);
      return memory!.buffer.slice(start, start + out.getUint32(10, true));
    },
  };
}
