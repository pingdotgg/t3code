// oxlint-disable effecttsgo/global-timers -- The child-process ready deadline and shutdown watchdog run at a worker callback boundary outside any Effect fiber.
// oxlint-disable effecttsgo/node-builtin-import -- This desktop-only helper owns a Node child process for global shortcut capture.

import * as NodeChildProcess from "node:child_process";

import type { SnapShotModifier } from "@t3tools/contracts/settings";

import { SHORTCUT_HELPER_READY_TIMEOUT_MS } from "./snapShot.ts";

export function startGlobalShiftShortcutProcess(
  workerPath: string,
  modifier: SnapShotModifier,
  onTrigger: () => void,
  onFailure: (error: Error) => void,
): Promise<() => void> {
  const worker = NodeChildProcess.fork(workerPath, [modifier], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    execArgv: [],
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(readyTimeout);
      worker.kill();
      const forceKill = setTimeout(() => worker.kill("SIGKILL"), 1_000);
      forceKill.unref?.();
      worker.once("exit", () => clearTimeout(forceKill));
    };
    const fail = (error: Error) => {
      if (stopped) return;
      if (settled) {
        stop();
        onFailure(error);
        return;
      }
      settled = true;
      stop();
      reject(error);
    };
    const readyTimeout = setTimeout(
      () => fail(new Error("Snapshot shortcut helper did not become ready in time")),
      SHORTCUT_HELPER_READY_TIMEOUT_MS,
    );

    worker.on("message", (message) => {
      if (message === "ready" && !settled) {
        settled = true;
        clearTimeout(readyTimeout);
        resolve(stop);
        return;
      }
      if (message !== "trigger" || !settled || stopped) return;
      try {
        onTrigger();
      } catch {}
    });
    worker.once("error", (error) => {
      fail(error);
    });
    worker.once("exit", (code) => {
      fail(new Error(`Snapshot shortcut helper exited with code ${code}`));
    });
  });
}
