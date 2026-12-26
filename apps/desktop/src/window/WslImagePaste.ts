// oxlint-disable-next-line effecttsgo/node-builtin-import -- execFile bounds binary stdout from the native Windows clipboard helper.
import * as NodeChildProcess from "node:child_process";
import type { WebContents } from "electron";

// WSLg offers Windows screenshots as text on X11 or only image/bmp on Wayland.
// Neither gives Chromium a file. Read just the bitmap, without rewriting either clipboard.
const readImage = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$image = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -eq $image) { exit 0 }
$png = [System.IO.MemoryStream]::new()
$image.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
$png.WriteTo([Console]::OpenStandardOutput())
`;

const pasteKeys = new WeakMap<WebContents, number>();
const inFlight = new WeakSet<WebContents>();

export function trackWslImagePaste(contents: WebContents) {
  contents.on("before-input-event", (_, input) => {
    if (input.type !== "keyDown") return;
    if (
      input.control &&
      !input.alt &&
      !input.meta &&
      !input.shift &&
      !input.isAutoRepeat &&
      (input.code === "KeyV" || input.key.toLowerCase() === "v")
    ) {
      pasteKeys.set(contents, performance.now());
    } else {
      pasteKeys.delete(contents);
    }
  });
  contents.on("blur", () => pasteKeys.delete(contents));
}

export function takeWslImagePaste(contents: WebContents): Promise<Uint8Array | null> {
  const pressed = pasteKeys.get(contents);
  pasteKeys.delete(contents);
  if (pressed === undefined || performance.now() - pressed > 1000 || inFlight.has(contents))
    return Promise.resolve(null);

  inFlight.add(contents);
  return new Promise<Uint8Array | null>((resolve) => {
    NodeChildProcess.execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", readImage],
      { encoding: "buffer", timeout: 5000, maxBuffer: 50 * 1024 * 1024 },
      (error, png) => resolve(!error && png.length > 0 ? png : null),
    );
  }).finally(() => inFlight.delete(contents));
}
