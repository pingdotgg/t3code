// oxlint-disable effecttsgo/global-timers -- The child-process ready deadline runs at a callback boundary outside any Effect fiber.
// oxlint-disable effecttsgo/node-builtin-import -- This macOS platform boundary spawns the modifier-key helper with Node.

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

export async function startMacModifierPairShortcutProcess(
  modifier: SnapShotModifier,
  onTrigger: () => void,
  onFailure: (error: Error) => void,
  helperPath: string,
): Promise<() => void> {
  const masks = MAC_MODIFIER_PAIR_DEVICE_MASKS[modifier].map(String);
  try {
    const helper = NodeChildProcess.spawn(helperPath, masks, {
      stdio: ["ignore", "pipe", "ignore"],
    });
    return await waitForHelper(helper, helper.stdout, onTrigger, onFailure);
  } catch {
    // An unbuilt or unlaunchable native helper must not disable the shortcut.
    const poller = NodeChildProcess.spawn("/usr/bin/osascript", [...JXA_STDIN_ARGS, ...masks], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    sendJxaScript(poller.stdin, pollerScript);
    return waitForHelper(poller, poller.stderr, onTrigger, onFailure);
  }
}

function waitForHelper(
  child: NodeChildProcess.ChildProcess,
  output: NodeJS.ReadableStream,
  onTrigger: () => void,
  onFailure: (error: Error) => void,
): Promise<() => void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stopped = false;
    let buffered = "";
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(readyTimeout);
      child.kill();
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

    output.on("data", (chunk: Buffer) => {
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
    child.once("error", (error) => {
      fail(error);
    });
    child.once("exit", (code) => {
      fail(new Error(`Snapshot shortcut helper exited with code ${code}`));
    });
  });
}
