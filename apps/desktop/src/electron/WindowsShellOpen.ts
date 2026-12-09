// @effect-diagnostics globalTimers:off -- The deadline runs at a child-process callback boundary outside any Effect fiber.
// @effect-diagnostics nodeBuiltinImport:off -- This desktop-only helper owns a Node child process.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const OPEN_TIMEOUT_MS = 5_000;

export type WindowsShellOpenRequest = { readonly requestId: number; readonly path: string };
type WindowsShellOpenResult = { readonly requestId: number; readonly opened: boolean };

// Electron's shell.openPath always opens Explorer; a default-verb ShellExecute lets a replacement
// file manager open the folder. ShellExecute can run shell extensions and wait on DDE, and ffi-rs
// keeps unsynchronized global state, so the call runs in a child process with a deadline.
export function makeWindowsFolderOpener(helperPath: string, timeoutMs = OPEN_TIMEOUT_MS) {
  let helper: NodeChildProcess.ChildProcess | undefined;
  let nextRequestId = 1;
  const pending = new Map<
    number,
    {
      readonly resolve: (result: "opened" | "failed" | "timed-out") => void;
      readonly timeout: ReturnType<typeof setTimeout>;
    }
  >();

  const finish = (requestId: number, result: "opened" | "failed" | "timed-out") => {
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    clearTimeout(request.timeout);
    request.resolve(result);
  };
  // A helper stuck in a native call cannot be interrupted; drop it and start a new one next time.
  const discard = (target: NodeChildProcess.ChildProcess, result: "failed" | "timed-out") => {
    if (helper !== target) return;
    helper = undefined;
    for (const requestId of pending.keys()) finish(requestId, result);
    target.kill();
  };
  const start = () => {
    const next = NodeChildProcess.fork(helperPath, [], {
      execPath: process.execPath,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    next.unref();
    next.channel?.unref();
    next.on("message", (message: WindowsShellOpenResult) =>
      finish(message.requestId, message.opened ? "opened" : "failed"),
    );
    next.once("error", () => discard(next, "failed"));
    next.once("exit", () => discard(next, "failed"));
    return next;
  };

  return (path: string) =>
    new Promise<"opened" | "failed" | "timed-out">((resolve) => {
      let target: NodeChildProcess.ChildProcess;
      try {
        target = helper ??= start();
      } catch {
        resolve("failed");
        return;
      }
      const requestId = nextRequestId++;
      const timeout = setTimeout(() => discard(target, "timed-out"), timeoutMs);
      timeout.unref();
      pending.set(requestId, { resolve, timeout });
      target.send({ requestId, path } satisfies WindowsShellOpenRequest, (error) => {
        if (error) discard(target, "failed");
      });
    });
}

let opener: ((path: string) => Promise<"opened" | "failed" | "timed-out">) | undefined;

export function openWindowsFolder(path: string) {
  // The helper sits next to the main bundle, as WindowsForegroundFocusWorker does.
  opener ??= makeWindowsFolderOpener(
    NodePath.join(__dirname, "electron", "WindowsShellOpenWorker.cjs"),
  );
  return opener(path);
}

// The server's earlier reveal, for when the native call fails. The path travels in the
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
