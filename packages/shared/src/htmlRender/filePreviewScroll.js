import {
  FILE_PREVIEW_FOCUSED_METHOD,
  FILE_PREVIEW_RESTORE_SCROLL_METHOD,
  FILE_PREVIEW_SCROLL_METHOD,
  FILE_PREVIEW_SCROLL_RESTORED_METHOD,
} from "./protocol.ts";
import { listenForShortcuts } from "./shortcuts.js";

const host = window.parent;
if (host !== window) {
  listenForShortcuts();
  const reportFocus = () =>
    host.postMessage({ jsonrpc: "2.0", method: FILE_PREVIEW_FOCUSED_METHOD }, "*");
  window.addEventListener("focus", reportFocus);
  if (document.hasFocus()) reportFocus();
  let frame = 0;
  window.addEventListener(
    "scroll",
    () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        host.postMessage(
          {
            jsonrpc: "2.0",
            method: FILE_PREVIEW_SCROLL_METHOD,
            params: { x: scrollX, y: scrollY },
          },
          "*",
        );
      });
    },
    { passive: true },
  );

  window.addEventListener("message", ({ source, data }) => {
    if (
      source !== host ||
      data?.jsonrpc !== "2.0" ||
      data.method !== FILE_PREVIEW_RESTORE_SCROLL_METHOD
    )
      return;
    const { x, y } = data.params ?? {};
    if (typeof x !== "number" || typeof y !== "number") return;
    window.scrollTo({ left: x, top: y, behavior: "instant" });
    host.postMessage({ jsonrpc: "2.0", method: FILE_PREVIEW_SCROLL_RESTORED_METHOD }, "*");
  });
}
