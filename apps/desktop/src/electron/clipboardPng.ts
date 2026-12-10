// @effect-diagnostics nodeBuiltinImport:off -- Reads local PNG headers and resolves the Wayland clipboard worker path at the desktop boundary.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Electron from "electron";

import {
  isWaylandClipboardSupportedPlatform,
  resolveWaylandSocketPath,
  startWaylandClipboardThread,
  type WaylandClipboardThread,
} from "./WaylandClipboardThread.ts";

export const LINUX_RAW_PNG_CLIPBOARD_FORMAT = 'electron application/osclipboard;format="image/png"';

const MAX_CLIPBOARD_PNG_FILE_BYTES = 256 * 1024 * 1024;

let cachedWaylandThread: {
  readonly socketPath: string;
  readonly thread: WaylandClipboardThread;
} | null = null;

function resolveWaylandWorkerPath(): string | null {
  const candidate = NodePath.join(__dirname, "electron", "WaylandClipboardWorker.cjs");
  return NodeFS.existsSync(candidate) ? candidate : null;
}

function getWaylandClipboardThread(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): WaylandClipboardThread | null {
  if (!isWaylandClipboardSupportedPlatform(platform)) return null;
  const socketPath = resolveWaylandSocketPath(env);
  if (!socketPath) return null;
  if (cachedWaylandThread?.socketPath === socketPath) {
    return cachedWaylandThread.thread;
  }
  const workerPath = resolveWaylandWorkerPath();
  if (!workerPath) return null;
  cachedWaylandThread?.thread.close();
  const thread = startWaylandClipboardThread({ workerPath, socketPath });
  cachedWaylandThread = { socketPath, thread };
  return thread;
}

export interface WriteClipboardPngOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly text?: string;
  readonly html?: string;
  readonly useWaylandWorker?: boolean;
}

function toBlobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes);
}

export async function writeClipboardPng(
  png: Uint8Array,
  options: WriteClipboardPngOptions | NodeJS.Platform = {},
): Promise<void> {
  const resolved: WriteClipboardPngOptions =
    typeof options === "string" ? { platform: options } : options;
  const platform = resolved.platform ?? HostProcess.Platform.defaultValue();
  const env = resolved.env ?? HostProcess.Environment.defaultValue();
  const isPng = imageMimeTypeFromBytes(png) === "image/png";

  if (isPng && resolved.useWaylandWorker !== false) {
    const wayland = getWaylandClipboardThread(platform, env);
    if (wayland) {
      const copied = await wayland
        .copyPngBytes(png, {
          ...(resolved.text !== undefined ? { text: resolved.text } : {}),
          ...(resolved.html !== undefined ? { html: resolved.html } : {}),
        })
        .catch(() => false);
      if (copied) return;
    }
  }

  const blob = new Blob([toBlobPart(png)], { type: "image/png" });
  const extraFormats: Record<string, Blob> = {};
  if (resolved.text !== undefined) {
    extraFormats["text/plain"] = new Blob([resolved.text], { type: "text/plain" });
  }
  if (resolved.html !== undefined) {
    extraFormats["text/html"] = new Blob([resolved.html], { type: "text/html" });
  }

  // On Linux, Chromium's standard "image/png" write decodes to a bitmap and re-encodes PNG on
  // the main thread; osclipboard writes the PNG bytes directly to the X11/Wayland target.
  if (platform === "linux" && isPng) {
    try {
      await Electron.clipboard.write([
        new Electron.ClipboardItem({ [LINUX_RAW_PNG_CLIPBOARD_FORMAT]: blob, ...extraFormats }),
      ]);
      return;
    } catch {
      // Fall back to the standard image/png representation if raw OS clipboard writing fails.
    }
  }
  await Electron.clipboard.write([
    new Electron.ClipboardItem({ "image/png": blob, ...extraFormats }),
  ]);
}

export async function writeClipboardPngFile(
  filePath: string,
  options: Pick<WriteClipboardPngOptions, "platform" | "env" | "useWaylandWorker"> = {},
): Promise<boolean> {
  const platform = options.platform ?? HostProcess.Platform.defaultValue();
  const env = options.env ?? HostProcess.Environment.defaultValue();

  // On Wayland data-control compositors, register only the MIME offer and stream bytes
  // lazily on paste via kernel sendfile() so copying stays O(1) regardless of file size.
  if (options.useWaylandWorker !== false) {
    const wayland = getWaylandClipboardThread(platform, env);
    if (wayland) {
      const copied = await wayland.copyPngFile(filePath).catch(() => false);
      if (copied) return true;
    }
  }

  let handle: NodeFSP.FileHandle;
  try {
    const openFlags =
      platform === "win32" ? "r" : NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK;
    handle = await NodeFSP.open(filePath, openFlags);
  } catch {
    return false;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 8 || stat.size > MAX_CLIPBOARD_PNG_FILE_BYTES) {
      return false;
    }
    const header = new Uint8Array(8);
    const { bytesRead } = await handle.read(header, 0, 8, 0);
    if (bytesRead < 8 || imageMimeTypeFromBytes(header) !== "image/png") {
      return false;
    }
    const bytes = await handle.readFile();
    await writeClipboardPng(bytes, { platform, env, useWaylandWorker: false });
    return true;
  } finally {
    await handle.close();
  }
}
