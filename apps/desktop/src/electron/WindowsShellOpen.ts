// @effect-diagnostics nodeBuiltinImport:off -- a plain native helper outside the Effect runtime, like WindowsForeground.ts
import * as NodeChildProcess from "node:child_process";

let shellExecutePromise: Promise<(path: string) => boolean> | undefined;

const SW_SHOWNORMAL = 1;

// Electron's shell.openPath always opens Explorer. A null verb runs the folder's default verb,
// as Invoke-Item does, so a replacement file manager registered for folders opens it instead.
export async function openWindowsFolder(path: string): Promise<boolean> {
  shellExecutePromise ??= import("ffi-rs").then(({ DataType, load, open }) => {
    const shell32 = "t3-shell32";
    open({ library: shell32, path: "shell32.dll" });
    return (target: string) => {
      const instance = load({
        library: shell32,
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
        paramsValue: [0n, 0n, Buffer.from(`${target}\0`, "utf16le"), 0n, 0n, SW_SHOWNORMAL],
      }) as bigint;
      // ShellExecuteW reports failure as a value of 32 or less.
      return instance > 32n;
    };
  });
  return (await shellExecutePromise)(path);
}

// The server's earlier reveal, for when the native call is unavailable. The path travels in the
// environment so the command needs no quoting; detached Windows PowerShell exits without running.
export function openWindowsFolderWithPowerShell(path: string): void {
  const child = NodeChildProcess.spawn(
    `${process.env.SYSTEMROOT || String.raw`C:\Windows`}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ["-NoProfile", "-NonInteractive", "-Command", "Invoke-Item -LiteralPath $env:T3_OPEN_FOLDER"],
    { env: { ...process.env, T3_OPEN_FOLDER: path }, stdio: "ignore", windowsHide: true },
  );
  child.on("error", () => undefined);
  child.unref();
}
