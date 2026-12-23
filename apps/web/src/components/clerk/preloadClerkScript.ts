import { preload } from "react-dom";

/**
 * Clerk loads its scripts with `async`, which Chromium holds back on a slow connection while a few
 * other requests are in flight. Saved LAN routes that never answer keep it held until Clerk gives up.
 */
export function preloadClerkScript(url: string) {
  preload(url, { as: "script", crossOrigin: "anonymous", fetchPriority: "high" });
}
