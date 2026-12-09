// @effect-diagnostics nodeBuiltinImport:off -- the shell-open worker process is an external runtime boundary.
// @effect-diagnostics globalTimers:off -- The deadline runs at a child-process callback boundary outside any Effect fiber.
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import * as Context from "effect/Context";

import type { WindowsShellOpenReply, WindowsShellOpenRequest } from "./windowsShellOpenWorker.ts";

const OPEN_TIMEOUT_MS = 5_000;

export type WindowsFolderOpenResult = "opened" | "failed" | "timed-out";
export type WindowsFolderOpener = (path: string) => Promise<WindowsFolderOpenResult>;

/** Replaces the worker process. Tests set it to answer opens without Windows. */
export const Opener = Context.Reference<WindowsFolderOpener | undefined>(
  "t3/process/windowsShellOpen/Opener",
  { defaultValue: () => undefined },
);

/**
 * Opens folders with their default shell verb in a process of its own, so a replacement file
 * manager handles them without a PowerShell start per reveal. The worker starts with the first
 * open; one that misses the deadline or ends is replaced by the next open.
 */
export const makeWindowsFolderOpener = (
  worker: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly environment: NodeJS.ProcessEnv;
  },
  timeoutMs = OPEN_TIMEOUT_MS,
) => {
  const asked = new Map<
    number,
    {
      readonly resolve: (result: WindowsFolderOpenResult) => void;
      readonly timeout: ReturnType<typeof setTimeout>;
    }
  >();
  let running: NodeChildProcess.ChildProcess | undefined;
  let nextId = 0;

  const finish = (id: number, result: WindowsFolderOpenResult) => {
    const waiting = asked.get(id);
    if (!waiting) return;
    asked.delete(id);
    clearTimeout(waiting.timeout);
    waiting.resolve(result);
  };
  // A worker stuck in ShellExecute cannot be interrupted; drop it and start another next time.
  const discard = (target: NodeChildProcess.ChildProcess, result: WindowsFolderOpenResult) => {
    if (running !== target) return;
    running = undefined;
    for (const id of asked.keys()) finish(id, result);
    target.kill();
  };
  const start = () => {
    const started = NodeChildProcess.spawn(worker.command, worker.args, {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: { ...worker.environment, ELECTRON_RUN_AS_NODE: "1" },
    });
    started.on("error", () => discard(started, "failed"));
    started.on("exit", () => discard(started, "failed"));
    // A write to a worker that just ended fails here; `exit` already settled its opens.
    started.stdin?.on("error", () => {});
    if (started.stdout !== null) {
      NodeReadline.createInterface({ input: started.stdout }).on("line", (line) => {
        const reply = JSON.parse(line) as WindowsShellOpenReply;
        finish(reply.id, reply.opened ? "opened" : "failed");
      });
    }
    return started;
  };

  const open: WindowsFolderOpener = (path) =>
    new Promise((resolve) => {
      const target = (running ??= start());
      const request: WindowsShellOpenRequest = { id: nextId++, path };
      const timeout = setTimeout(() => discard(target, "timed-out"), timeoutMs);
      asked.set(request.id, { resolve, timeout });
      target.stdin?.write(`${JSON.stringify(request)}\n`);
    });

  return { open, close: () => void running?.kill() };
};

/** The worker runs as the server's own `__shell-open` subcommand. */
export const makeWorkerOpener = (host: {
  readonly executable: string;
  readonly isExecutable: boolean;
  readonly environment: NodeJS.ProcessEnv;
}) => {
  // In a bundle import.meta.url is bin.mjs; development and tests use this source module.
  const entry = NodeURL.fileURLToPath(
    new URL(import.meta.url.endsWith(".ts") ? "../bin.ts" : "./bin.mjs", import.meta.url),
  );
  return makeWindowsFolderOpener({
    command: host.executable,
    args: [...(host.isExecutable ? [] : [entry]), "__shell-open"],
    environment: host.environment,
  });
};
