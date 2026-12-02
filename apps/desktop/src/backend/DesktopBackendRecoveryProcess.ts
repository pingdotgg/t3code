// @effect-diagnostics globalTimers:off -- Worker deadlines run at child-process callback boundaries outside Effect fibers.
// @effect-diagnostics nodeBuiltinImport:off -- This desktop-only helper owns a Node child process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as Electron from "electron";
import { resolveDesktopNodeWorker } from "../app/DesktopEnvironment.ts";
import { LEGACY_ELECTRON_EXECUTABLE } from "./DesktopBackendRecovery.ts";
import { verifyPackagedMacBackendManifest } from "./backendIntegrity.ts";

export type RecoveryWorkerMessage =
  | { readonly type: "recovering"; readonly pid: number }
  | { readonly type: "error"; readonly operation: string }
  | { readonly type: "tracked"; readonly record: string };

const trackDeadlineMs = 5_000;
// Covers the worker's SIGTERM and SIGKILL grace periods with room to start.
const recoverDeadlineMs = 10_000;

/** Runs recovery's native process inspection in a helper so a stall cannot block desktop main. */
export function make(input: {
  readonly appDataDirectory: string;
  readonly stateDir: string;
  readonly onRecovery: (pid: number) => void;
  readonly onError: (operation: string) => void;
}) {
  const run = async (
    operation: "track" | "recover",
    deadlineMs: number,
    options: { readonly backendPid?: number; readonly signal?: AbortSignal } = {},
  ) => {
    // Recovery can launch the bundled Node before the primary backend starts.
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Runs at the Node worker launch boundary.
    const platform = process.platform;
    const isPackaged = Electron.app?.isPackaged === true;
    if (platform === "darwin" && isPackaged) {
      const integrity = await verifyPackagedMacBackendManifest({
        appPath: Electron.app.getAppPath(),
        resourcesPath: process.resourcesPath,
      });
      if (!integrity.ok) {
        input.onError("verify sealed macOS backend before starting recovery worker");
        return undefined;
      }
      if (options.signal?.aborted) return undefined;
    }
    return new Promise<string | undefined>((resolve) => {
      let record: string | undefined;
      let worker: NodeChildProcess.ChildProcess;
      try {
        const { workerPath, execPath, env } = resolveDesktopNodeWorker({
          workerPath: NodePath.join(__dirname, "backend", "DesktopBackendRecoveryWorker.cjs"),
          platform,
          isPackaged,
          resourcesPath: process.resourcesPath,
          electronExecPath: process.execPath,
          path: NodePath,
          env: process.env,
        });
        if (env.ELECTRON_RUN_AS_NODE === undefined) {
          env[LEGACY_ELECTRON_EXECUTABLE] = process.execPath;
          delete env.T3_COMPUTER_USE_DESKTOP_FD;
          delete env.T3_COMPUTER_USE_DESKTOP_SOCKET;
          delete env.T3_COMPUTER_USE_DESKTOP_TOKEN;
        } else {
          delete env[LEGACY_ELECTRON_EXECUTABLE];
        }
        worker = NodeChildProcess.fork(
          workerPath,
          [
            operation,
            input.appDataDirectory,
            input.stateDir,
            String(process.pid),
            ...(options.backendPid === undefined ? [] : [String(options.backendPid)]),
          ],
          {
            execPath,
            env,
            execArgv: [],
            stdio: ["ignore", "ignore", "inherit", "ipc"],
          },
        );
      } catch {
        input.onError("start recovery worker");
        resolve(undefined);
        return;
      }
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        options.signal?.removeEventListener("abort", stop);
        resolve(record);
      };
      const stop = () => {
        worker.kill("SIGKILL");
        finish();
      };
      const deadline = setTimeout(() => {
        input.onError(`${operation} deadline`);
        stop();
      }, deadlineMs);
      deadline.unref();
      if (options.signal?.aborted) stop();
      else options.signal?.addEventListener("abort", stop, { once: true });
      worker.on("message", (raw) => {
        const message = raw as RecoveryWorkerMessage;
        if (message.type === "recovering") input.onRecovery(message.pid);
        else if (message.type === "error") input.onError(message.operation);
        else record = message.record;
      });
      worker.once("error", () => {
        input.onError("recovery worker");
        stop();
      });
      worker.once("exit", finish);
    });
  };

  return {
    track: async (backendPid: number) => {
      const record = await run("track", trackDeadlineMs, { backendPid });
      if (record === undefined) return undefined;
      return () =>
        NodeFSP.unlink(record).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") input.onError("forget backend");
        });
    },
    recover: (signal: AbortSignal) =>
      run("recover", recoverDeadlineMs, { signal }).then(() => undefined),
  };
}
