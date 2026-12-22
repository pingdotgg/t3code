import variant from "@jitl/quickjs-singlefile-mjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  shouldInterruptAfterDeadline,
} from "quickjs-emscripten-core";

// No host functions, module loader or browser globals are installed in the guest.
self.onmessage = async ({ data }: MessageEvent<{ code: string; input: string }>) => {
  try {
    const vm = await newQuickJSWASMModuleFromVariant(variant);
    const output = vm.evalCode(`"use strict"; (${data.code}\n)(${JSON.stringify(data.input)})`, {
      memoryLimitBytes: 8 * 1024 * 1024,
      maxStackSizeBytes: 256 * 1024,
      shouldInterrupt: shouldInterruptAfterDeadline(Date.now() + 250),
    });
    self.postMessage(typeof output === "string" ? output : null, { transfer: [] });
  } catch {
    self.postMessage(null, { transfer: [] });
  }
};
