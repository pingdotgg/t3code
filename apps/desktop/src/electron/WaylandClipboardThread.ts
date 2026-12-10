// @effect-diagnostics globalTimers:off -- The helper timeout runs at a worker callback boundary outside any Effect fiber.
// @effect-diagnostics nodeBuiltinImport:off -- Manages the Linux Wayland clipboard worker thread and wakeup pipe.

import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type {
  WaylandClipboardCommand,
  WaylandClipboardWorkerData,
  WaylandClipboardWorkerMessage,
} from "./WaylandClipboardWorker.ts";

const REQUEST_TIMEOUT_MS = 1_500;
const WAKE_BYTE = Buffer.from([1]);
const SUPPORTED_ARCHES = new Set(["x64", "arm64"]);

export interface WaylandClipboardThread {
  readonly copyPngFile: (filePath: string) => Promise<boolean>;
  readonly copyPngBytes: (
    png: Uint8Array,
    options?: { readonly text?: string; readonly html?: string },
  ) => Promise<boolean>;
  readonly close: () => void;
}

export function resolveWaylandSocketPath(env: NodeJS.ProcessEnv): string | null {
  const display = env.WAYLAND_DISPLAY?.trim();
  if (!display) return null;
  if (NodePath.posix.isAbsolute(display)) return display;
  const runtimeDir = env.XDG_RUNTIME_DIR?.trim();
  if (!runtimeDir) return null;
  return NodePath.posix.join(runtimeDir, display);
}

export function isWaylandClipboardSupportedPlatform(
  platform: NodeJS.Platform,
  arch: string = HostProcess.Architecture.defaultValue(),
): boolean {
  return platform === "linux" && SUPPORTED_ARCHES.has(arch);
}

export function startWaylandClipboardThread(options: {
  readonly workerPath: string;
  readonly socketPath: string;
}): WaylandClipboardThread {
  let worker: NodeWorkerThreads.Worker | undefined;
  let wakeWriteFd: number | null = null;
  let ready = false;
  let permanentlyUnavailable = false;
  let closed = false;
  let nextRequestId = 1;

  const pending = new Map<
    number,
    {
      readonly command: WaylandClipboardCommand;
      readonly resolve: (ok: boolean) => void;
      readonly timeout: ReturnType<typeof setTimeout>;
    }
  >();

  const closeWakeFd = () => {
    if (wakeWriteFd === null) return;
    const fd = wakeWriteFd;
    wakeWriteFd = null;
    try {
      NodeFS.closeSync(fd);
    } catch {}
  };

  const finish = (requestId: number, ok: boolean) => {
    const entry = pending.get(requestId);
    if (!entry) return;
    pending.delete(requestId);
    clearTimeout(entry.timeout);
    entry.resolve(ok);
  };

  const failAllPending = () => {
    for (const requestId of pending.keys()) {
      finish(requestId, false);
    }
  };

  const wakeWorker = (): boolean => {
    if (wakeWriteFd === null) return false;
    try {
      NodeFS.writeSync(wakeWriteFd, WAKE_BYTE);
      return true;
    } catch (error) {
      // EAGAIN means the non-blocking pipe already holds unread wakeup bytes.
      return (error as NodeJS.ErrnoException | undefined)?.code === "EAGAIN";
    }
  };

  const dispatch = (
    command: WaylandClipboardCommand,
    targetWorker: NodeWorkerThreads.Worker,
  ): void => {
    if (!ready || closed || worker !== targetWorker) return;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      targetWorker.postMessage(command);
      if (!wakeWorker() && command.type !== "shutdown") {
        finish(command.requestId, false);
      }
    } catch {
      if (command.type !== "shutdown") {
        finish(command.requestId, false);
      }
    }
  };

  const ensureStarted = (): boolean => {
    if (closed || permanentlyUnavailable) return false;
    if (worker) return true;
    let nextWorker: NodeWorkerThreads.Worker;
    try {
      const workerData: WaylandClipboardWorkerData = { socketPath: options.socketPath };
      nextWorker = new NodeWorkerThreads.Worker(options.workerPath, { workerData });
      nextWorker.unref();
    } catch {
      permanentlyUnavailable = true;
      return false;
    }

    worker = nextWorker;
    ready = false;

    const reset = () => {
      if (worker !== nextWorker) return;
      worker = undefined;
      ready = false;
      closeWakeFd();
      failAllPending();
    };

    nextWorker.on("message", (raw: WaylandClipboardWorkerMessage) => {
      if (worker !== nextWorker) {
        if (raw.type === "ready" && raw.available) {
          try {
            NodeFS.closeSync(raw.wakeWriteFd);
          } catch {}
        }
        return;
      }
      if (raw.type === "ready") {
        if (!raw.available) {
          if (raw.permanent) {
            permanentlyUnavailable = true;
          }
          reset();
          return;
        }
        ready = true;
        wakeWriteFd = raw.wakeWriteFd;
        for (const entry of pending.values()) {
          dispatch(entry.command, nextWorker);
        }
        return;
      }
      if (raw.type === "result") {
        finish(raw.requestId, raw.ok);
      }
    });

    nextWorker.on("error", reset);
    nextWorker.on("exit", reset);
    return true;
  };

  const runCommand = (
    makeCommand: (requestId: number) => WaylandClipboardCommand,
  ): Promise<boolean> => {
    if (!ensureStarted() || !worker) {
      return Promise.resolve(false);
    }
    const requestId = nextRequestId++;
    const command = makeCommand(requestId);
    return new Promise<boolean>((resolve) => {
      const timeout = setTimeout(() => finish(requestId, false), REQUEST_TIMEOUT_MS);
      timeout.unref();
      pending.set(requestId, { command, resolve, timeout });
      if (ready && worker) {
        dispatch(command, worker);
      }
    });
  };

  return {
    copyPngFile: (filePath) =>
      runCommand((requestId) => ({ type: "copy-file", requestId, filePath })),
    copyPngBytes: (png, opts) =>
      runCommand((requestId) => ({
        type: "copy-bytes",
        requestId,
        png,
        ...(opts?.text !== undefined ? { text: opts.text } : {}),
        ...(opts?.html !== undefined ? { html: opts.html } : {}),
      })),
    close: () => {
      if (closed) return;
      closed = true;
      const active = worker;
      const wasReady = ready;
      if (active && wasReady) {
        try {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          active.postMessage({ type: "shutdown" } satisfies WaylandClipboardCommand);
          wakeWorker();
        } catch {}
      }
      worker = undefined;
      ready = false;
      closeWakeFd();
      failAllPending();
      if (active) {
        if (wasReady) {
          // Let the worker exit via shutdown + wake pipe POLLHUP so native memory and fds clean up.
          const forceStop = setTimeout(() => {
            void active.terminate();
          }, 250);
          forceStop.unref();
          active.once("exit", () => clearTimeout(forceStop));
        } else {
          void active.terminate();
        }
      }
    },
  };
}
