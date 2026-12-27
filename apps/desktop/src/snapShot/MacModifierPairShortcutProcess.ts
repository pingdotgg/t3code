// oxlint-disable effecttsgo/global-timers -- The child-process ready deadline runs at a callback boundary outside any Effect fiber.
// oxlint-disable effecttsgo/node-builtin-import -- This macOS platform boundary spawns the native modifier-key poller with Node.

import * as NodeChildProcess from "node:child_process";

import type { SnapShotModifier } from "@t3tools/contracts/settings";

import { JXA_STDIN_ARGS, sendJxaScript } from "../electron/MacJxa.ts";
import pollerScript from "./modifierPair.jxa.js?raw";
import { SHORTCUT_HELPER_READY_TIMEOUT_MS } from "./snapShot.ts";

const MAC_MODIFIER_PAIR_DEVICE_MASKS: Record<SnapShotModifier, readonly [number, number]> = {
  shift: [0x2, 0x4],
  control: [0x1, 0x2000],
  alt: [0x20, 0x40],
  meta: [0x8, 0x10],
};

export function startMacModifierPairShortcutProcess(
  modifier: SnapShotModifier,
  onTrigger: () => void,
  onFailure: (error: Error) => void,
): Promise<() => void> {
  const [left, right] = MAC_MODIFIER_PAIR_DEVICE_MASKS[modifier];
  const poller = NodeChildProcess.spawn(
    "/usr/bin/osascript",
    [...JXA_STDIN_ARGS, String(left), String(right)],
    { stdio: ["pipe", "ignore", "pipe"] },
  );
  sendJxaScript(poller.stdin, pollerScript);

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopped = false;
    let buffered = "";
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(readyTimeout);
      poller.kill();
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

    poller.stderr.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        const message = line.trim();
        if (message === "ready" && !settled) {
          settled = true;
          clearTimeout(readyTimeout);
          resolve(stop);
          continue;
        }
        if (message !== "trigger" || !settled || stopped) continue;
        try {
          onTrigger();
        } catch {}
      }
    });
    poller.once("error", (error) => {
      fail(error);
    });
    poller.once("exit", (code) => {
      fail(new Error(`Snapshot shortcut helper exited with code ${code}`));
    });
  });
}
