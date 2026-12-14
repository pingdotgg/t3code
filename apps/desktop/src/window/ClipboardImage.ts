import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import * as Electron from "electron";

// Chromium's clipboard has no GIF type, so the original bytes go in the format each OS names for them.
const gifFormat = (platform: NodeJS.Platform) =>
  platform === "darwin" ? "com.compuserve.gif" : platform === "win32" ? "GIF" : "image/gif";

export const isGif = (bytes: Uint8Array) => imageMimeTypeFromBytes(bytes) === "image/gif";

/** Writes the PNG and, when `source` is a GIF, its original bytes beside it in one clipboard write. */
export function writeClipboardImage(
  platform: NodeJS.Platform,
  png: Uint8Array,
  source?: Uint8Array,
): Promise<void> {
  return Electron.clipboard.write([
    new Electron.ClipboardItem({
      "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
      ...(source && isGif(source)
        ? {
            [`electron application/osclipboard;format="${gifFormat(platform)}"`]: new Blob([
              Uint8Array.from(source),
            ]),
          }
        : {}),
    }),
  ]);
}
