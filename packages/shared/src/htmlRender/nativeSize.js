import { contentHeight } from "./contentHeight.js";
import { SIZE_CHANGED_METHOD } from "./protocol.ts";

let last;
function report() {
  const root = document.documentElement;
  const body = document.body;
  const params = {
    height: contentHeight(),
    width: window.innerWidth,
    overflow: {
      x: Math.max(root.scrollWidth, body?.scrollWidth ?? 0) > window.innerWidth + 1,
      y: Math.max(root.scrollHeight, body?.scrollHeight ?? 0) > window.innerHeight + 1,
    },
  };
  const message = JSON.stringify({ jsonrpc: "2.0", method: SIZE_CHANGED_METHOD, params });
  if (message === last) return;
  last = message;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
  window.ReactNativeWebView.postMessage(message);
}

report();
const observer = window.ResizeObserver && new ResizeObserver(report);
observer?.observe(document.documentElement);
if (document.body) observer?.observe(document.body);
window.addEventListener("resize", report);
