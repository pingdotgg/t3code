import { contentHeight } from "./contentHeight.js";
import { NATIVE_FRAME_METHOD } from "./protocol.ts";

// A height is first reported only this long after the reader taps in the page. A page that
// loads, scrolls past or resizes by itself posts nothing beyond its overflow.
const FOLLOW_MS = 2000;

let followUntil = 0;
// Once a tap has moved the frame it also follows the page back down, whenever that happens, so
// what the reader opened cannot leave the frame taller than the page.
let live = false;
let lastOverflow;
let observedHeight;
let lastHeight;

function report() {
  const root = document.documentElement;
  const body = document.body;
  const x = Math.max(root.scrollWidth, body?.scrollWidth ?? 0) > window.innerWidth + 1;
  const y = Math.max(root.scrollHeight, body?.scrollHeight ?? 0) > window.innerHeight + 1;
  const overflow = `${x},${y}`;
  observedHeight = contentHeight();
  const follows = performance.now() < followUntil || (live && observedHeight < lastHeight);
  const height = follows ? observedHeight : lastHeight;
  if (overflow === lastOverflow && height === lastHeight) return;
  const params = height === lastHeight ? { x, y } : { x, y, height };
  if (height !== lastHeight) live = true;
  lastOverflow = overflow;
  lastHeight = height;
  const message = JSON.stringify({ jsonrpc: "2.0", method: NATIVE_FRAME_METHOD, params });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
  window.ReactNativeWebView.postMessage(message);
}

function follow(event) {
  if (!event.isTrusted) return;
  const now = performance.now();
  // A checkbox is already checked when its click arrives, so the height to compare with is the
  // last one seen, not the one now. Only what the reader changed moves the frame.
  if (!live && now >= followUntil) lastHeight = observedHeight;
  followUntil = now + FOLLOW_MS;
}

report();
const observer = window.ResizeObserver && new ResizeObserver(report);
observer?.observe(document.documentElement);
if (document.body) observer?.observe(document.body);
window.addEventListener("resize", report);
window.addEventListener("click", follow, true);
