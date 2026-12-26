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
  /** The main thread waits on this 0 to hear if X11 would draw faster; the thread that sets 1 decides. */
  readonly refreshCheck: Int32Array<SharedArrayBuffer> | null;
}

// An output that shows up within this time lets Chromium continue on Wayland.
const OUTPUT_GRACE_MS = 3_000;

const words = (...values: ReadonlyArray<number>) => Buffer.from(Uint32Array.from(values).buffer);
// wl_display (object 1): get_registry into object 2, then sync into callback 3.
const LIST_GLOBALS = words(1, (12 << 16) | 1, 2, 1, 12 << 16, 3);
const LIST_DONE = words(3, 12 << 16);
const OUTPUT_GLOBAL = Buffer.concat([words(10), Buffer.from("wl_output\0")]);
const PRESENTATION_GLOBAL = Buffer.from("wp_presentation\0");
// Chromium's frame rate when the compositor has no wp_presentation, in mHz, plus rounding of 60 Hz modes.
const FALLBACK_REFRESH_MHZ = 61_000;

const { args, canRestart, refreshCheck } =
  NodeWorkerThreads.workerData as DesktopWaylandOutputWorkerData;

function report(message: string): void {
  try {
    NodeFS.writeSync(2, `${message}\n`);
  } catch {
    // A closed stderr must not prevent the restart.
  }
}

function spawnOnX11(): NodeChildProcess.ChildProcess {
  // The new instance needs this one's profile lock, so bash waits for the pipe to close.
  return NodeChildProcess.spawn(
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
}

function leaveWayland(): void {
  const problem = "T3 Code cannot start on Wayland: no display is connected.";
  if (canRestart) {
    report(`${problem} Restarting on X11.`);
    spawnOnX11();
  } else {
    report(
      `${problem} Connect one, or start with --ozone-platform=x11 if an X server is available.`,
    );
  }
  // The blocked main thread never handles a softer signal.
  process.kill(process.pid, "SIGKILL");
}

function finishRefreshCheck(): void {
  if (refreshCheck === null) return;
  Atomics.store(refreshCheck, 0, 1);
  Atomics.notify(refreshCheck, 0);
}

function leaveSlowWayland(check: Int32Array<SharedArrayBuffer>): void {
  if (Atomics.compareExchange(check, 0, 0, 1) !== 0) return;
  const child = spawnOnX11();
  // Unlike without outputs, the app works here, so it must survive a restart that can't happen.
  if (child.pid === undefined) {
    child.on("error", () => undefined);
    return;
  }
  report("Cinnamon's Wayland session limits T3 Code to 60 Hz. Restarting on X11.");
  process.kill(process.pid, "SIGKILL");
}

function* waylandEvents(bytes: Buffer) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const word = (offset: number) => view.getUint32(offset, true);
  for (let start = 0; start + 8 <= bytes.length;) {
    const size = word(start + 4) >>> 16;
    if (size < 8 || start + size > bytes.length) return;
    const base = start + 8;
    yield {
      object: word(start),
      opcode: word(start + 4) & 0xffff,
      body: bytes.subarray(base, start + size),
      arg: (index: number) => word(base + index * 4),
    };
    start += size;
  }
}

// Binds every output as version 2, the first with a scale, into the objects from 4 on, then syncs.
function requestOutputs(globals: Buffer): { readonly done: Buffer; readonly request: Buffer } {
  const names = [...waylandEvents(globals)].flatMap(({ object, opcode, body, arg }) =>
    object === 2 && opcode === 0 && body.includes(OUTPUT_GLOBAL) ? [arg(0)] : [],
  );
  const callback = 4 + names.length;
  return {
    request: Buffer.concat([
      ...names.flatMap((name, index) => [
        words(2, 36 << 16, name, 10),
        Buffer.from("wl_output\0\0\0"),
        words(2, 4 + index),
      ]),
      words(1, 12 << 16, callback),
    ]),
    done: words(callback, 12 << 16),
  };
}

// XWayland windows are blurry on a scaled output, which is worse than 60 Hz.
function isFastAndUnscaled(outputs: Buffer): boolean {
  let fast = false;
  for (const { object, opcode, arg } of waylandEvents(outputs)) {
    if (object < 4) continue;
    if (opcode === 1 && (arg(0) & 1) === 1 && arg(3) > FALLBACK_REFRESH_MHZ) fast = true;
    if (opcode === 3 && arg(0) !== 1) return false;
  }
  return fast;
}

const socket = NodeNet.connect(
  NodePath.resolve(process.env.XDG_RUNTIME_DIR ?? "", process.env.WAYLAND_DISPLAY || "wayland-0"),
);
let received = Buffer.alloc(0);
let grace: NodeJS.Timeout | undefined;
let outputsDone: Buffer | undefined;
socket.on("error", () => clearTimeout(grace));
socket.on("close", finishRefreshCheck);
socket.on("connect", () => socket.write(LIST_GLOBALS));
socket.on("data", (chunk) => {
  received = Buffer.concat([received, chunk]);
  if (outputsDone !== undefined) {
    if (!received.includes(outputsDone)) return;
    if (refreshCheck !== null && isFastAndUnscaled(received)) leaveSlowWayland(refreshCheck);
    socket.destroy();
  } else if (received.includes(OUTPUT_GLOBAL)) {
    clearTimeout(grace);
    if (refreshCheck === null) {
      socket.destroy();
    } else if (received.includes(LIST_DONE)) {
      if (received.includes(PRESENTATION_GLOBAL)) {
        socket.destroy();
        return;
      }
      const { request, done } = requestOutputs(received);
      outputsDone = done;
      socket.write(request);
    }
  } else if (received.includes(LIST_DONE)) {
    finishRefreshCheck();
    grace ??= setTimeout(leaveWayland, OUTPUT_GRACE_MS);
  }
});
