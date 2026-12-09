// @effect-diagnostics nodeBuiltinImport:off -- isolated CLI worker; no server runtime is loaded here.
import * as NodeModule from "node:module";
import * as NodeReadline from "node:readline";

export interface WindowsShellOpenRequest {
  readonly id: number;
  readonly path: string;
}

export type WindowsShellOpenReply =
  | { readonly ready: true }
  | { readonly id: number; readonly opened: boolean };

const SW_SHOWNORMAL = 1;
const COINIT_APARTMENTTHREADED = 0x2;
const COINIT_DISABLE_OLE1DDE = 0x4;

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/**
 * Opens each folder the server sends, one JSON line each, with its default shell verb, as
 * Invoke-Item does. ShellExecute can run shell extensions and wait on DDE, so it runs here
 * rather than in the server. It ends when the server closes its input.
 */
export function runWindowsShellOpenWorker(): void {
  const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
  open({ library: "shell32", path: "shell32.dll" });
  open({ library: "ole32", path: "ole32.dll" });
  // ShellExecute may hand the verb to COM shell extensions, which need COM on the calling thread.
  load({
    library: "ole32",
    funcName: "CoInitializeEx",
    retType: DataType.I32,
    paramsType: [DataType.BigInt, DataType.U32],
    paramsValue: [0n, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE],
  });
  // The worker needed ELECTRON_RUN_AS_NODE to start; a file manager built on Electron that
  // inherited it would run as Node and exit, as the launcher's own spawns guard against.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const ready: WindowsShellOpenReply = { ready: true };
  process.stdout.write(`${JSON.stringify(ready)}\n`);
  NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, path } = JSON.parse(line) as WindowsShellOpenRequest;
    let opened = false;
    try {
      const instance = load({
        library: "shell32",
        funcName: "ShellExecuteW",
        retType: DataType.BigInt,
        paramsType: [
          DataType.BigInt,
          DataType.BigInt,
          DataType.U8Array,
          DataType.BigInt,
          DataType.BigInt,
          DataType.I32,
        ],
        paramsValue: [0n, 0n, Buffer.from(`${path}\0`, "utf16le"), 0n, 0n, SW_SHOWNORMAL],
      }) as bigint;
      // ShellExecuteW reports failure as a value of 32 or less.
      opened = instance > 32n;
    } catch {}
    const reply: WindowsShellOpenReply = { id, opened };
    process.stdout.write(`${JSON.stringify(reply)}\n`);
  });
}
