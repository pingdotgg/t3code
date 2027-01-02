// oxlint-disable effecttsgo/node-builtin-import -- This macOS platform boundary spawns native capture tools and reads their temporary output with Node.

import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import * as Electron from "electron";
import { macCapturedWindow, type ActiveWindow } from "./ActiveWindow.ts";

const MAC_SCREEN_CAPTURE_PATH = "/usr/sbin/screencapture";
const MAC_SCREEN_CAPTURE_TIMEOUT_MS = 15_000;
// Drafts keep captures in localStorage, about 5 MB for the whole origin.
const DRAFT_IMAGE_BUDGET_BYTES = 975_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type MacSnapShotSource = {
  readonly appIcon?: Electron.NativeImage;
  readonly name: string;
};

function macSnapShotArguments(windowId: number, outputPath: string): string[] {
  return ["-l", String(windowId), "-o", "-x", "-t", "png", outputPath];
}

function runMacSnapShot(windowId: number, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      MAC_SCREEN_CAPTURE_PATH,
      macSnapShotArguments(windowId, outputPath),
      { timeout: MAC_SCREEN_CAPTURE_TIMEOUT_MS },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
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
  // Retina detail is kept as far as the budget allows; the window's size in points always is.
  const detailScale = Math.max(
    1 / scaleFactorAt(active.bounds),
    Math.sqrt(DRAFT_IMAGE_BUDGET_BYTES / capturedPng.length),
  );
  const scale = Math.min(detailScale, maxSize.width / size.width, maxSize.height / size.height, 1);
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
