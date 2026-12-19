// oxlint-disable effecttsgo/node-builtin-import -- This macOS platform boundary spawns the native modifier-key helper with Node.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import type { SnapShotModifier } from "@t3tools/contracts";

const MAC_MODIFIER_PAIR_DEVICE_MASKS: Record<SnapShotModifier, readonly [number, number]> = {
  shift: [0x2, 0x4],
  control: [0x1, 0x2000],
  alt: [0x20, 0x40],
  meta: [0x8, 0x10],
};

// CoreGraphics registers osascript as a foreground app; go background-only first to avoid a Dock tile.
// A key typed since the pair was last fully up means the overlap came from typing (rolled Shifts
// for consecutive capitals, or a lost key-up), not a deliberate press, so it does not trigger.
const FALLBACK_POLLER_SCRIPT = `
ObjC.import("AppKit");
$.NSApplication.sharedApplication.setActivationPolicy($.NSApplicationActivationPolicyProhibited);
ObjC.import("CoreGraphics");
ObjC.import("unistd");
function run(argv) {
  const left = Number(argv[0]);
  const right = Number(argv[1]);
  const both = left | right;
  const keyDowns = () => $.CGEventSourceCounterForEventType(0, $.kCGEventKeyDown);
  let active = false;
  let idleKeyDowns = keyDowns();
  console.log("ready");
  while ($.getppid() !== 1) {
    const flags = $.CGEventSourceFlagsState(0);
    const pressed = (flags & both) === both;
    if (pressed && !active && keyDowns() === idleKeyDowns) console.log("trigger");
    active = pressed;
    if ((flags & both) === 0) idleKeyDowns = keyDowns();
    delay(0.05);
  }
  return "orphaned";
}`;

function hasExecutable(filePath: string | undefined): filePath is string {
  if (!filePath) return false;
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function startMacModifierPairShortcutProcess(
  modifier: SnapShotModifier,
  onTrigger: () => void,
  onFailure: (error: Error) => void,
  helperPath?: string,
): Promise<() => void> {
  const [left, right] = MAC_MODIFIER_PAIR_DEVICE_MASKS[modifier];
  const useNative = hasExecutable(helperPath);
  const child = useNative
    ? NodeChildProcess.spawn(helperPath, [String(left), String(right)], {
        stdio: ["ignore", "pipe", "ignore"],
      })
    : NodeChildProcess.spawn(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", FALLBACK_POLLER_SCRIPT, String(left), String(right)],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
  const output = useNative ? child.stdout : child.stderr;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stopped = false;
    let buffered = "";
    const stop = () => {
      if (stopped) return;
      stopped = true;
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

    if (!output) {
      fail(new Error("Snapshot shortcut helper output stream was unavailable"));
      return;
    }

    output.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) {
        const message = line.trim();
        if (message === "ready" && !settled) {
          settled = true;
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
