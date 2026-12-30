// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Runs on its own thread while Chromium blocks the main one, so no Effect runtime can exist.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

import { CLOSE_INHERITED_FDS_THEN_EXEC } from "../electron/appImageRelaunch.ts";

export interface DesktopWaylandOutputWorkerData {
  readonly args: ReadonlyArray<string>;
  readonly canRestart: boolean;
}

// An output that shows up within this time lets Chromium continue on Wayland.
const OUTPUT_GRACE_MS = 3_000;

const words = (...values: ReadonlyArray<number>) => Buffer.from(Uint32Array.from(values).buffer);
// wl_display (object 1): get_registry into object 2, then sync into callback 3.
const LIST_GLOBALS = words(1, (12 << 16) | 1, 2, 1, 12 << 16, 3);
const LIST_DONE = words(3, 12 << 16);
const OUTPUT_GLOBAL = Buffer.concat([words(10), Buffer.from("wl_output\0")]);

const { args, canRestart } = NodeWorkerThreads.workerData as DesktopWaylandOutputWorkerData;

function report(message: string): void {
  try {
    NodeFS.writeSync(2, `T3 Code cannot start on Wayland: ${message}\n`);
  } catch {
    // A closed stderr must not prevent the restart.
  }
}

function leaveWayland(socketFailed = false): void {
  const problem = socketFailed ? "the display connection failed" : "no display is connected";
  if (canRestart) {
    report(`${problem}. Restarting on X11.`);
    // The new instance needs this one's profile lock, so bash waits for the pipe to close.
    NodeChildProcess.spawn(
      "bash",
      [
        "-p",
        "-c",
        `read -r; exec </dev/null; ${CLOSE_INHERITED_FDS_THEN_EXEC}`,
        "t3code",
        process.env.APPIMAGE || process.execPath,
        "--ozone-platform=x11",
        ...args.filter((arg) => !/^--?ozone-platform=/.test(arg)),
      ],
      { detached: true, stdio: ["pipe", "inherit", "inherit"] },
    );
  } else {
    const hint = socketFailed ? "Start" : "Connect one, or start";
    report(`${problem}. ${hint} with --ozone-platform=x11 if an X server is available.`);
  }
  // The blocked main thread never handles a softer signal.
  process.kill(process.pid, "SIGKILL");
}

const socket = NodeNet.connect(
  NodePath.resolve(process.env.XDG_RUNTIME_DIR ?? "", process.env.WAYLAND_DISPLAY || "wayland-0"),
);
let received = Buffer.alloc(0);
let grace: NodeJS.Timeout | undefined;
let hasOutput = false;
const scheduleLeave = (socketFailed: boolean) => {
  if (hasOutput) return;
  grace ??= setTimeout(() => {
    socket.destroy();
    leaveWayland(socketFailed);
  }, OUTPUT_GRACE_MS);
};
socket.on("error", () => scheduleLeave(true));
socket.on("close", () => scheduleLeave(true));
socket.on("connect", () => socket.write(LIST_GLOBALS));
socket.on("data", (chunk) => {
  received = Buffer.concat([received, chunk]);
  if (received.includes(OUTPUT_GLOBAL)) {
    hasOutput = true;
    clearTimeout(grace);
    socket.destroy();
  } else if (received.includes(LIST_DONE)) {
    scheduleLeave(false);
  }
});
