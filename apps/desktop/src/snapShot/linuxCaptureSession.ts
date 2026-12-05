// @effect-diagnostics globalTimers:off -- The resize renderer deadline runs at a native async boundary.
// @effect-diagnostics nodeBuiltinImport:off -- Reads portal-owned screenshot files at the native boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import type { SnapShotKeyChord } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { BrowserWindow, nativeImage } from "electron";

import { LINUX_CAPTURE_RESIZE_CHANNEL } from "../ipc/channels.ts";
import { linuxCaptureTargetSize } from "./linuxCaptureSize.ts";

// Keep dbus-next out of desktop detection and PNG reads in the main process.

export const HYPRLAND_CAPTURE_ACTION = "capture-window";

export class CaptureSetupRequiredError extends Schema.TaggedError<CaptureSetupRequiredError>()(
  "CaptureSetupRequiredError",
  { state: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.state} Open Settings → SnapShots to continue setup.`;
  }
}
export const NIRI_CAPTURE_PATH = "/com/t3tools/SnapShot";
export const NIRI_CAPTURE_INTERFACE = "com.t3tools.SnapShot";

function isDesktopSession(env: NodeJS.ProcessEnv, desktop: string): boolean {
  return (
    !env.FLATPAK_ID &&
    !env.SNAP &&
    Boolean(env.XDG_CURRENT_DESKTOP?.split(":").some((name) => name.toLowerCase() === desktop))
  );
}

export function isGnomeCaptureSession(env: NodeJS.ProcessEnv): boolean {
  return isDesktopSession(env, "gnome");
}

export function isKdeCaptureSession(env = process.env): boolean {
  return isDesktopSession(env, "kde");
}

export function isHyprlandCaptureSession(env = process.env): boolean {
  return isDesktopSession(env, "hyprland");
}

export function niriCaptureBinding(appId: string): string {
  return `Ctrl+Shift+2 repeat=false { spawn "gdbus" "call" "--session" "--dest" "${appId}.SnapShot" "--object-path" "${NIRI_CAPTURE_PATH}" "--method" "${NIRI_CAPTURE_INTERFACE}.Capture"; }`;
}

const KEY_NAMES: Readonly<Record<string, string>> = {
  " ": "space",
  escape: "Escape",
  esc: "Escape",
  enter: "Return",
  tab: "Tab",
  backspace: "BackSpace",
  delete: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pagedown: "Page_Down",
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  "+": "plus",
  "-": "minus",
  "=": "equal",
  ",": "comma",
  ".": "period",
  "/": "slash",
  ";": "semicolon",
  "'": "apostrophe",
  "[": "bracketleft",
  "]": "bracketright",
  "\\": "backslash",
  "`": "grave",
  "!": "exclam",
  "@": "at",
  "#": "numbersign",
  $: "dollar",
  "%": "percent",
  "^": "asciicircum",
  "&": "ampersand",
  "*": "asterisk",
  "(": "parenleft",
  ")": "parenright",
  _: "underscore",
  ":": "colon",
  '"': "quotedbl",
  "{": "braceleft",
  "}": "braceright",
  "|": "bar",
  "<": "less",
  ">": "greater",
  "?": "question",
  "~": "asciitilde",
};

export function portalShortcutTrigger(shortcut: SnapShotKeyChord): string {
  const key = shortcut.key.toLowerCase();
  const keysym =
    KEY_NAMES[key] ??
    (/^[a-z0-9]$/.test(key) || /^f([1-9]|1\d|2[0-4])$/.test(key) ? key.toUpperCase() : undefined);
  if (!keysym)
    throw new Error("This key isn't supported as a Wayland capture shortcut. Choose another key.");
  return [
    shortcut.ctrlKey || shortcut.modKey ? "CTRL" : null,
    shortcut.altKey ? "ALT" : null,
    shortcut.shiftKey ? "SHIFT" : null,
    shortcut.metaKey ? "LOGO" : null,
    keysym,
  ]
    .filter(Boolean)
    .join("+");
}

const PNG_HEADER = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PNG_BYTES = 32 * 1024 * 1024;
const RESIZE_RENDERER_TIMEOUT_MS = 10_000;

/**
 * Shrinks a capture with nativeImage in a hidden sandboxed renderer, so the decode, resize and
 * encode of a 4K+ capture do not block the main loop. Resolves to the preload's reply; rejects
 * when the renderer itself fails.
 */
function resizeInRenderer(png: Buffer): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const window = new BrowserWindow({
      show: false,
      webPreferences: {
        preload: NodePath.join(__dirname, "linux-capture-resize-preload.cjs"),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    const { webContents } = window;
    // A renderer that stays alive without replying would otherwise stall the capture forever.
    const deadline = setTimeout(() => fail(), RESIZE_RENDERER_TIMEOUT_MS);
    const finish = (settle: () => void) => {
      clearTimeout(deadline);
      settle();
      if (!window.isDestroyed()) window.destroy();
    };
    let sent = false;
    webContents.ipc.on(LINUX_CAPTURE_RESIZE_CHANNEL, (_event, reply?: string | null) => {
      if (sent) return finish(() => resolve(reply ?? null));
      sent = true;
      webContents.send(LINUX_CAPTURE_RESIZE_CHANNEL, png);
    });
    const fail = () => finish(() => reject(new Error("The capture resize renderer failed.")));
    webContents.once("render-process-gone", fail);
    webContents.once("preload-error", fail);
    window.loadURL("about:blank").catch(fail);
  });
}

export async function resizeLinuxCapture(png: Buffer): Promise<Buffer> {
  if (png.length > MAX_PNG_BYTES || !png.subarray(0, 8).equals(PNG_HEADER)) {
    throw new Error("Invalid or oversized window screenshot.");
  }
  const oversized =
    png.length >= 24 &&
    png.toString("latin1", 12, 16) === "IHDR" &&
    linuxCaptureTargetSize({ width: png.readUInt32BE(16), height: png.readUInt32BE(20) });
  const reply = oversized ? await resizeInRenderer(png).catch(() => undefined) : undefined;
  if (reply === "") throw new Error("The window screenshot is empty.");
  if (reply === null) return png;
  if (reply !== undefined) return Buffer.from(reply.slice(reply.indexOf(",") + 1), "base64");
  const image = nativeImage.createFromBuffer(png);
  if (image.isEmpty()) throw new Error("The window screenshot is empty.");
  const size = linuxCaptureTargetSize(image.getSize());
  return size ? image.resize({ ...size, quality: "best" }).toPNG() : png;
}

export async function readPortalPng(uri: string): Promise<Buffer> {
  // fileURLToPath rejects network schemes/hosts. Never delete a portal-owned file.
  const file = await NodeFSP.open(NodeURL.fileURLToPath(uri), "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_PNG_BYTES) throw new Error("Invalid screenshot file.");
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error("Incomplete screenshot file.");
      offset += bytesRead;
    }
    return await resizeLinuxCapture(buffer);
  } finally {
    await file.close();
  }
}
