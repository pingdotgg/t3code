// oxlint-disable effecttsgo/node-builtin-import -- the shell-open worker process is an external runtime boundary.
// oxlint-disable effecttsgo/global-timers -- The deadline runs at a child-process callback boundary outside any Effect fiber.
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
  "dume/process/windowsShellOpen/Opener",
  { defaultValue: () => undefined },
);

/**
 * Opens folders with their default verb in a worker process, sparing each reveal a PowerShell
 * start. Until the worker is ready, opens answer "failed" so the caller's PowerShell reveal runs.
 * A worker that misses the deadline is replaced; one that dies before it is ready is not retried.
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
  let running: { readonly process: NodeChildProcess.ChildProcess; ready: boolean } | undefined;
  let readyWaiters: Array<(ready: boolean) => void> = [];
  let cannotStart = false;
  let nextId = 0;

  const settleReady = (ready: boolean) => {
    for (const waiter of readyWaiters) waiter(ready);
    readyWaiters = [];
  };
  const finish = (id: number, result: WindowsFolderOpenResult) => {
    const waiting = asked.get(id);
    if (!waiting) return;
    asked.delete(id);
    clearTimeout(waiting.timeout);
    waiting.resolve(result);
  };
  // A worker stuck in ShellExecute cannot be interrupted; drop it and start another next time.
  const discard = (target: NodeChildProcess.ChildProcess, result: WindowsFolderOpenResult) => {
    if (running?.process !== target) return;
    if (!running.ready) cannotStart = true;
    running = undefined;
    settleReady(false);
    for (const id of asked.keys()) finish(id, result);
    target.kill();
  };
  const start = () => {
    const started = NodeChildProcess.spawn(worker.command, worker.args, {
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      env: { ...worker.environment, ELECTRON_RUN_AS_NODE: "1" },
    });
    const state = { process: started, ready: false };
    started.on("error", () => discard(started, "failed"));
    started.on("exit", () => discard(started, "failed"));
    // A write to a worker that just ended fails here; `exit` already settled its opens.
    started.stdin?.on("error", () => {});
    if (started.stdout !== null) {
      NodeReadline.createInterface({ input: started.stdout }).on("line", (line) => {
        const reply = JSON.parse(line) as WindowsShellOpenReply;
        if ("ready" in reply) {
          state.ready = true;
          settleReady(true);
        } else finish(reply.id, reply.opened ? "opened" : "failed");
      });
    }
    return state;
  };

  /** Starts the worker if it is not running; resolves once it can open folders. */
  const warm = () =>
    new Promise<boolean>((resolve) => {
      if (cannotStart) return resolve(false);
      running ??= start();
      if (running.ready) return resolve(true);
      readyWaiters.push(resolve);
    });

  const open: WindowsFolderOpener = (path) => {
    void warm();
    const target = running;
    if (target === undefined || !target.ready) return Promise.resolve("failed");
    return new Promise((resolve) => {
      const request: WindowsShellOpenRequest = { id: nextId++, path };
      const timeout = setTimeout(() => discard(target.process, "timed-out"), timeoutMs);
      asked.set(request.id, { resolve, timeout });
      target.process.stdin?.write(`${JSON.stringify(request)}\n`);
    });
  };

  return { open, warm, close: () => void running?.process.kill() };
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
