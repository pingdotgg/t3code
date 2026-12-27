// oxlint-disable effecttsgo/node-builtin-import -- This macOS platform boundary spawns native capture tools and reads their temporary output with Node.

import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import { macCapturedWindow, type ActiveWindow } from "./ActiveWindow.ts";

const MAC_SCREEN_CAPTURE_PATH = "/usr/sbin/screencapture";
const MAC_SCREEN_CAPTURE_TIMEOUT_MS = 15_000;
const MAC_REGION_SELECTION_TIMEOUT_MS = 120_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export type MacSnapShotSource = {
  readonly appIcon?: Electron.NativeImage;
  readonly name: string;
};

function runMacScreenCapture(args: ReadonlyArray<string>, timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(MAC_SCREEN_CAPTURE_PATH, args, { timeout }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function readMacCapture(outputPath: string) {
  const png = await NodeFSP.readFile(outputPath);
  if (
    png.length < PNG_SIGNATURE.length ||
    !png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    throw new Error("macOS returned an invalid snapshot.");
  }
  const image = Electron.nativeImage.createFromBuffer(png);
  if (image.isEmpty()) throw new Error("macOS returned an invalid snapshot.");
  return { image, png, size: image.getSize() };
}

async function fitMacCapture(
  outputPath: string,
  { image, png, size }: Awaited<ReturnType<typeof readMacCapture>>,
  maxSize: Electron.Size,
  maxScale = 1,
): Promise<Buffer> {
  const scale = Math.min(maxScale, maxSize.width / size.width, maxSize.height / size.height, 1);
  if (scale === 1) return png;
  const resized = image
    .resize({
      width: Math.max(1, Math.round(size.width * scale)),
      height: Math.max(1, Math.round(size.height * scale)),
      quality: "best",
    })
    .toPNG();
  await NodeFSP.writeFile(outputPath, resized);
  return resized;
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
  await runMacScreenCapture(
    ["-l", String(requested.id), "-o", "-x", "-t", "png", outputPath],
    MAC_SCREEN_CAPTURE_TIMEOUT_MS,
  );
  const capture = await readMacCapture(outputPath);
  const scaleFactorAt = (bounds: Electron.Rectangle) =>
    Electron.screen.getDisplayMatching(bounds).scaleFactor;
  const active = macCapturedWindow(requested, capture.size, scaleFactorAt);
  return {
    active,
    source: {
      name: active.title.trim() || active.owner.name.trim() || "Window",
    },
    png: await fitMacCapture(outputPath, capture, maxSize, 1 / scaleFactorAt(active.bounds)),
  };
}

/** Resolves `undefined` when the user cancels the selection. */
export async function captureMacRegionSnapshot(
  outputPath: string,
  maxSize: Electron.Size,
): Promise<{ readonly source: MacSnapShotSource; readonly png: Buffer } | undefined> {
  await runMacScreenCapture(
    ["-i", "-s", "-x", "-t", "png", outputPath],
    MAC_REGION_SELECTION_TIMEOUT_MS,
  );
  // Escape exits successfully without writing the file.
  const selected = await NodeFSP.access(outputPath).then(
    () => true,
    () => false,
  );
  if (!selected) return undefined;
  return {
    source: { name: m(msg("Screen region")) },
    png: await fitMacCapture(outputPath, await readMacCapture(outputPath), maxSize),
  };
}
