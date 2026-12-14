// oxlint-disable effecttsgo/node-builtin-import -- shared with the promise-based context-menu copy, whose check for a newer copy must run in the same tick as the clipboard write
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Electron from "electron";

// Chromium's clipboard has no GIF type, so the original bytes go in the format each OS names for them.
const gifFormat = (platform: NodeJS.Platform) =>
  platform === "darwin" ? "com.compuserve.gif" : platform === "win32" ? "GIF" : "image/gif";

// The clipboard only points at the GIF file, so it stays until the next image replaces it.
let copiedGifDirectory: string | undefined;

export const isGif = (bytes: Uint8Array) => imageMimeTypeFromBytes(bytes) === "image/gif";

/**
 * Writes the PNG and, when `source` is a GIF, the animation beside it in one clipboard write: as raw
 * bytes for native apps and as a file, the only form in which Chromium apps accept a pasted GIF.
 * Nothing reaches the clipboard when `isCurrent` turns false while the file is being saved.
 */
export async function writeClipboardImage(
  platform: NodeJS.Platform,
  png: Uint8Array,
  source?: Uint8Array,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const gif = source && isGif(source) ? source : undefined;
  const directory = gif
    ? await NodeFSP.mkdtemp(NodePath.join(Electron.app.getPath("temp"), "t3code-copy-"))
    : undefined;
  const file = directory ? NodePath.join(directory, "image.gif") : undefined;
  let written = false;
  try {
    if (file && gif) await NodeFSP.writeFile(file, gif);
    // Checked after the file is saved, so that no other wait separates the check from the write.
    if (!isCurrent()) return;
    await Electron.clipboard.write([
      new Electron.ClipboardItem({
        "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
        ...(file && gif
          ? {
              [`electron application/osclipboard;format="${gifFormat(platform)}"`]: new Blob([
                Uint8Array.from(gif),
              ]),
              "text/uri-list": new Blob([NodeURL.pathToFileURL(file).href], {
                type: "text/uri-list",
              }),
            }
          : {}),
      }),
    ]);
    written = true;
  } finally {
    if (!written && directory) await NodeFSP.rm(directory, { recursive: true, force: true });
  }
  const replaced = copiedGifDirectory;
  copiedGifDirectory = directory;
  if (replaced) await NodeFSP.rm(replaced, { recursive: true, force: true });
}
