// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Runs on its own thread while Chromium blocks the main one, so no Effect runtime can exist.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";

import { spawnOnX11AfterExit } from "../electron/appImageRelaunch.ts";

export interface DesktopWaylandOutputWorkerData {
  readonly args: ReadonlyArray<string>;
  readonly canRestart: boolean;
  /** Set to 1 to tell the main thread that X11 works and draws faster. Null when it must not switch. */
  readonly preferX11: Int32Array<SharedArrayBuffer> | null;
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
const X_COOKIE_NAME = "MIT-MAGIC-COOKIE-1";

const { args, canRestart, preferX11 } =
  NodeWorkerThreads.workerData as DesktopWaylandOutputWorkerData;

function report(message: string): void {
  try {
    NodeFS.writeSync(2, `${message}\n`);
  } catch {
    // A closed stderr must not prevent the restart.
  }
}

function leaveWayland(): void {
  const problem = "T3 Code cannot start on Wayland: no display is connected.";
  if (canRestart) {
    report(`${problem} Restarting on X11.`);
    spawnOnX11AfterExit(args);
  } else {
    report(
      `${problem} Connect one, or start with --ozone-platform=x11 if an X server is available.`,
    );
  }
  // The blocked main thread never handles a softer signal.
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

// The cookie libXau would pick for this display; Xwayland refuses clients without it.
function xCookie(display: string): Buffer {
  const bytes = NodeFS.readFileSync(
    process.env.XAUTHORITY || NodePath.join(NodeOS.homedir(), ".Xauthority"),
  );
  for (let offset = 0; offset < bytes.length;) {
    const family = bytes.readUInt16BE(offset);
    offset += 2;
    const [address, number, name, data] = Array.from({ length: 4 }, () => {
      const start = offset + 2;
      offset = start + bytes.readUInt16BE(offset);
      return bytes.subarray(start, offset);
    }) as [Buffer, Buffer, Buffer, Buffer];
    const isThisHost =
      family === 0xffff || (family === 256 && address.toString() === NodeOS.hostname());
    if (
      isThisHost &&
      (number.length === 0 || number.toString() === display) &&
      name.toString() === X_COOKIE_NAME &&
      data.length === 16
    ) {
      return data;
    }
  }
  return Buffer.alloc(0);
}

// DISPLAY can outlive its server, so only a server that accepts this client counts.
function preferX11IfUsable(recommendation: Int32Array<SharedArrayBuffer>): void {
  const display = /^(?:unix)?:(\d+)(?:\.\d+)?$/.exec(process.env.DISPLAY ?? "")?.[1];
  if (display === undefined) return;
  let cookie = Buffer.alloc(0);
  try {
    cookie = Buffer.from(xCookie(display));
  } catch {
    // No readable authority file: the server may still accept this user.
  }
  const name = cookie.length > 0 ? X_COOKIE_NAME : "";
  const setup = Buffer.alloc(12);
  setup.write("l");
  setup.writeUInt16LE(11, 2);
  setup.writeUInt16LE(name.length, 6);
  setup.writeUInt16LE(cookie.length, 8);
  const x11 = NodeNet.connect(`/tmp/.X11-unix/X${display}`);
  x11.on("error", () => undefined);
  x11.on("connect", () =>
    x11.write(Buffer.concat([setup, Buffer.from(name), Buffer.alloc(-name.length & 3), cookie])),
  );
  x11.once("data", (reply) => {
    if (reply[0] === 1) Atomics.store(recommendation, 0, 1);
    x11.destroy();
  });
}

const socket = NodeNet.connect(
  NodePath.resolve(process.env.XDG_RUNTIME_DIR ?? "", process.env.WAYLAND_DISPLAY || "wayland-0"),
);
let received = Buffer.alloc(0);
let grace: NodeJS.Timeout | undefined;
let outputsDone: Buffer | undefined;
socket.on("error", () => clearTimeout(grace));
socket.on("connect", () => socket.write(LIST_GLOBALS));
socket.on("data", (chunk) => {
  received = Buffer.concat([received, chunk]);
  if (outputsDone !== undefined) {
    if (!received.includes(outputsDone)) return;
    if (preferX11 !== null && isFastAndUnscaled(received)) preferX11IfUsable(preferX11);
    socket.destroy();
  } else if (received.includes(OUTPUT_GLOBAL)) {
    clearTimeout(grace);
    if (preferX11 === null) {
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
    grace ??= setTimeout(leaveWayland, OUTPUT_GRACE_MS);
  }
});
