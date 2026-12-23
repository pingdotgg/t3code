// oxlint-disable effecttsgo/node-builtin-import -- Reads local PNG files with O_NONBLOCK at the desktop boundary.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { isWaylandSession } from "../snapShot/snapShot.ts";

export const LINUX_RAW_PNG_CLIPBOARD_FORMAT = 'electron application/osclipboard;format="image/png"';

const MAX_CLIPBOARD_PNG_FILE_BYTES = 256 * 1024 * 1024;

export interface WriteClipboardPngOptions {
  readonly platform?: NodeJS.Platform;
  readonly text?: string;
  readonly html?: string;
}

function toBlobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : Uint8Array.from(bytes);
}

async function readBoundedFile(
  handle: NodeFSP.FileHandle,
  initialSize: number,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let position = 0;
  let chunkSize = Math.min(Math.max(initialSize, 4096), maxBytes + 1);
  while (true) {
    const remaining = maxBytes + 1 - total;
    const buffer = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, position);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return null;
    chunks.push(bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead));
    position += bytesRead;
    chunkSize = 64 * 1024;
  }
  if (total < 8) return null;
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

async function readLocalPngFile(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<Uint8Array | null> {
  // Read the bytes now: the clipboard must hold the image as copied, even if the file changes later.
  let handle: NodeFSP.FileHandle;
  try {
    const openFlags =
      platform === "win32" ? "r" : NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK;
    handle = await NodeFSP.open(filePath, openFlags);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 8 || stat.size > MAX_CLIPBOARD_PNG_FILE_BYTES) {
      return null;
    }
    const header = new Uint8Array(8);
    const { bytesRead } = await handle.read(header, 0, 8, 0);
    if (bytesRead < 8 || imageMimeTypeFromBytes(header) !== "image/png") {
      return null;
    }
    return await readBoundedFile(handle, stat.size, MAX_CLIPBOARD_PNG_FILE_BYTES);
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}

class ClipboardWriteError extends Schema.TaggedError<ClipboardWriteError>()("ClipboardWriteError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Could not write to the clipboard.";
  }
}

class ClipboardUnfocusedError extends Schema.TaggedError<ClipboardUnfocusedError>()(
  "ClipboardUnfocusedError",
  {},
) {
  override get message(): string {
    return "T3 Code lost focus before the image was copied. Copy it again.";
  }
}

type ClipboardFormats = ConstructorParameters<typeof Electron.ClipboardItem>[0];

const OWN_COPY_FORMAT = 'electron application/osclipboard;format="application/x-t3code-copy"';

export const windowFocused = Effect.callback<void>((resume) => {
  if (Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onFocus = () => resume(Effect.void);
  Electron.app.once("browser-window-focus", onFocus);
  return Effect.sync(() => Electron.app.removeListener("browser-window-focus", onFocus));
});

const windowBlurred = Effect.callback<void>((resume) => {
  if (!Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onBlur = () => resume(Effect.void);
  Electron.app.once("browser-window-blur", onBlur);
  return Effect.sync(() => Electron.app.removeListener("browser-window-blur", onBlur));
});

const attempt = <A>(evaluate: () => PromiseLike<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new ClipboardWriteError({ cause }) });

const write = (formats: ClipboardFormats) =>
  attempt(() => Electron.clipboard.write([new Electron.ClipboardItem(formats)]));

const isWayland = Effect.gen(function* () {
  return isWaylandSession(yield* HostProcess.Platform, yield* HostProcess.Environment);
});

let latestWrite = 0;

/**
 * Electron learns late that the focus is gone, and encoding an image takes long enough to lose it,
 * so a write that started focused can still be dropped. Chromium then answers every paste with it.
 */
const releaseDroppedWrite = Effect.fn("ElectronClipboard.releaseDroppedWrite")(function* (
  formats: ClipboardFormats,
  current: number,
) {
  if (Option.isNone(yield* windowBlurred.pipe(Effect.timeoutOption("1 second")))) return;
  yield* windowFocused;
  const hasOwnCopy = attempt(() => Electron.clipboard.has(OWN_COPY_FORMAT));
  if (current !== latestWrite || !(yield* hasOwnCopy)) return;
  // Only after Chromium gives up its claim does it show what the compositor holds. If that is not
  // this copy, the write was dropped and another app's copy must stay. X11 has no such second view,
  // but there another app's copy ends the claim by itself.
  if (Electron.app.commandLine.getSwitchValue("ozone-platform") === "wayland") {
    Electron.clipboard.clear();
    if (!(yield* hasOwnCopy)) return;
  }
  if (current === latestWrite) yield* write(formats);
});

/**
 * Wayland compositors silently drop a clipboard write from an app without the keyboard focus, and
 * wlroots ones also drop it from XWayland. Chromium still believes it owns the clipboard, so T3 Code
 * then pastes the dropped copy over anything copied later in another app.
 */
const writeFocused = Effect.fn("ElectronClipboard.writeFocused")(function* (
  formats: ClipboardFormats,
) {
  const current = ++latestWrite;
  const ownCopy = { ...formats, [OWN_COPY_FORMAT]: "1" };
  yield* write(ownCopy);
  yield* releaseDroppedWrite(ownCopy, current).pipe(
    Effect.catch((error) => Effect.logWarning("Could not check a clipboard write.", error)),
    Effect.forkDetach,
  );
});

/** Waits for the focus on Wayland, since a file can take minutes to download. */
export const writeClipboardFile = Effect.fn("ElectronClipboard.writeFile")(function* (
  formats: ClipboardFormats,
) {
  if (!(yield* isWayland)) return yield* write(formats);
  yield* windowFocused;
  yield* writeFocused(formats);
});

const writeMaybeFocused = Effect.fn("ElectronClipboard.writeMaybeFocused")(function* (
  formats: ClipboardFormats,
  wayland: boolean,
) {
  if (!wayland) return yield* write(formats);
  if (!Electron.BrowserWindow.getFocusedWindow()) return yield* new ClipboardUnfocusedError();
  yield* writeFocused(formats);
});

/** Fails without the focus on Wayland: a late write would replace what was copied since. */
export const writeClipboardPng = Effect.fn("ElectronClipboard.writePng")(function* (
  png: Uint8Array,
  options: WriteClipboardPngOptions = {},
) {
  const platform = options.platform ?? (yield* HostProcess.Platform);
  const wayland = isWaylandSession(platform, yield* HostProcess.Environment);
  const blob = new Blob([toBlobPart(png)], { type: "image/png" });
  const extraFormats: Record<string, Blob> = {};
  if (options.text !== undefined) {
    extraFormats["text/plain"] = new Blob([options.text], { type: "text/plain" });
  }
  if (options.html !== undefined) {
    extraFormats["text/html"] = new Blob([options.html], { type: "text/html" });
  }

  // On Linux, Chromium's standard "image/png" write decodes to a bitmap and re-encodes PNG on
  // the main thread; osclipboard writes the PNG bytes directly to the X11/Wayland target.
  if (platform === "linux" && imageMimeTypeFromBytes(png) === "image/png") {
    const wroteRaw = yield* writeMaybeFocused(
      { [LINUX_RAW_PNG_CLIPBOARD_FORMAT]: blob, ...extraFormats },
      wayland,
    ).pipe(Effect.as(true), Effect.catchTags({ ClipboardWriteError: () => Effect.succeed(false) }));
    if (wroteRaw) return;
  }
  yield* writeMaybeFocused({ "image/png": blob, ...extraFormats }, wayland);
});

export const writeClipboardPngFile = Effect.fn("ElectronClipboard.writePngFile")(function* (
  filePath: string,
  options: Pick<WriteClipboardPngOptions, "platform"> = {},
) {
  const platform = options.platform ?? (yield* HostProcess.Platform);
  const bytes = yield* Effect.promise(() => readLocalPngFile(filePath, platform));
  if (bytes === null) return false;
  yield* writeClipboardPng(bytes, { platform });
  return true;
});
