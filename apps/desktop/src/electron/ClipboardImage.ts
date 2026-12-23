import { ClipboardItem, clipboard } from "electron";

export function writePng(png: Uint8Array) {
  const blob = new Blob([Uint8Array.from(png)], { type: "image/png" });
  return clipboard.write([new ClipboardItem({ "image/png": blob })]);
}
