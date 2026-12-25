// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- This macOS platform boundary spawns native capture tools and polls their temporary output with Node.

import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import * as Electron from "electron";
import { macCapturedWindow, type ActiveWindow } from "./ActiveWindow.ts";

const MAC_SCREEN_CAPTURE_PATH = "/usr/sbin/screencapture";
const MAC_SCREEN_CAPTURE_TIMEOUT_MS = 15_000;
const MAC_SCREEN_CAPTURE_POLL_MS = 100;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_CHUNK = Buffer.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

export type MacSnapShotSource = {
  readonly appIcon?: Electron.NativeImage;
  readonly name: string;
};

function macSnapShotArguments(windowId: number, outputPath: string): string[] {
  return ["-l", String(windowId), "-o", "-x", "-t", "png", outputPath];
}

async function isCompletePng(path: string): Promise<boolean> {
  const png = await NodeFSP.readFile(path).catch(() => undefined);
  return png?.subarray(-PNG_IEND_CHUNK.length).equals(PNG_IEND_CHUNK) ?? false;
}

function runMacSnapShot(windowId: number, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let saved = false;
    let stoppedAfterSave = false;
    const child = NodeChildProcess.execFile(
      MAC_SCREEN_CAPTURE_PATH,
      macSnapShotArguments(windowId, outputPath),
      { timeout: MAC_SCREEN_CAPTURE_TIMEOUT_MS },
      (error) => {
        clearInterval(poll);
        if (error && !stoppedAfterSave) reject(error);
        else resolve();
      },
    );
    // screencapture tags the saved file through Spotlight and never exits if Spotlight does not
    // answer. A healthy one exits within milliseconds of saving, so it gets one more poll to do so.
    const poll = setInterval(async () => {
      if (!saved) saved = await isCompletePng(outputPath);
      else if (child.kill("SIGKILL")) stoppedAfterSave = true;
    }, MAC_SCREEN_CAPTURE_POLL_MS);
  });
}

export async function captureMacWindowSnapshot(
  requested: ActiveWindow,
  outputPath: string,
  maxSize: Electron.Size,
): Promise<{
  readonly active: ActiveWindow;
  readonly source: MacSnapShotSource;
  readonly png: Buffer;
}> {
  await runMacSnapShot(requested.id, outputPath);
  const capturedPng = await NodeFSP.readFile(outputPath);
  if (
    capturedPng.length < PNG_SIGNATURE.length ||
    !capturedPng.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    throw new Error("macOS returned an invalid snapshot.");
  }
  const image = Electron.nativeImage.createFromBuffer(capturedPng);
  if (image.isEmpty()) throw new Error("macOS returned an invalid snapshot.");
  const size = image.getSize();
  const scaleFactorAt = (bounds: Electron.Rectangle) =>
    Electron.screen.getDisplayMatching(bounds).scaleFactor;
  const active = macCapturedWindow(requested, size, scaleFactorAt);
  const scale = Math.min(
    1 / scaleFactorAt(active.bounds),
    maxSize.width / size.width,
    maxSize.height / size.height,
    1,
  );
  const png =
    scale < 1
      ? image
          .resize({
            width: Math.max(1, Math.round(size.width * scale)),
            height: Math.max(1, Math.round(size.height * scale)),
            quality: "best",
          })
          .toPNG()
      : capturedPng;
  if (png !== capturedPng) await NodeFSP.writeFile(outputPath, png);
  return {
    active,
    source: {
      name: active.title.trim() || active.owner.name.trim() || "Window",
    },
    png,
  };
}
