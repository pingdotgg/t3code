import { contentHeight } from "./contentHeight.js";
import { NATIVE_FRAME_METHOD } from "./protocol.ts";

// The height is reported only this long after the reader acts in the page. A page that loads,
// scrolls past or resizes by itself posts nothing beyond its overflow, and a page that chases
// its frame stops.
const FOLLOW_MS = 2000;

let followUntil = 0;
let lastOverflow;
let lastHeight;

function report() {
  const root = document.documentElement;
  const body = document.body;
  const x = Math.max(root.scrollWidth, body?.scrollWidth ?? 0) > window.innerWidth + 1;
  const y = Math.max(root.scrollHeight, body?.scrollHeight ?? 0) > window.innerHeight + 1;
  const overflow = `${x},${y}`;
  const height = performance.now() < followUntil ? contentHeight() : lastHeight;
  if (overflow === lastOverflow && height === lastHeight) return;
  const params = height === lastHeight ? { x, y } : { x, y, height };
  lastOverflow = overflow;
  lastHeight = height;
  const message = JSON.stringify({ jsonrpc: "2.0", method: NATIVE_FRAME_METHOD, params });
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- React Native accepts a single serialized message.
  window.ReactNativeWebView.postMessage(message);
}

function follow(event) {
  if (!event.isTrusted) return;
  const now = performance.now();
  // Read before the page handles the event, so only what the reader changed moves the frame.
  if (now >= followUntil) lastHeight = contentHeight();
  followUntil = now + FOLLOW_MS;
}

report();
const observer = window.ResizeObserver && new ResizeObserver(report);
observer?.observe(document.documentElement);
if (document.body) observer?.observe(document.body);
window.addEventListener("resize", report);
window.addEventListener("click", follow, true);
window.addEventListener("input", follow, true);
