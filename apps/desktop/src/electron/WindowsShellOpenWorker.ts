import type { WindowsShellOpenRequest } from "./WindowsShellOpen.ts";

const SW_SHOWNORMAL = 1;
const COINIT_APARTMENTTHREADED = 0x2;
const COINIT_DISABLE_OLE1DDE = 0x4;

process.once("disconnect", () => process.exit(0));

const shellExecute = import("ffi-rs").then(({ DataType, load, open }) => {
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
  return (path: string) => {
    // A null verb runs the folder's default verb, as Invoke-Item does.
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
    return instance > 32n;
  };
});

// Listen before ffi-rs loads: IPC messages that arrive with no listener are dropped.
process.on("message", ({ requestId, path }: WindowsShellOpenRequest) => {
  void shellExecute.then(
    (open) => {
      let opened = false;
      try {
        opened = open(path);
      } catch {}
      process.send?.({ requestId, opened });
    },
    () => process.exit(1),
  );
});
