import { viewerAndroidModel } from "@t3tools/client-runtime/device/own-device";

// Undefined until the browser has answered. A browser's model cannot change, so it is asked for
// once per page, and only when a listed device could be the one running this browser.
let model: string | null | undefined;
let reading = false;
const listeners = new Set<() => void>();

export function subscribeViewerModel(listener: () => void) {
  listeners.add(listener);
  if (!reading) {
    reading = true;
    void viewerAndroidModel(navigator).then((value) => {
      model = value;
      for (const notify of listeners) notify();
    });
  }
  return () => {
    listeners.delete(listener);
  };
}

export const viewerModel = () => model;

/** Only an Android browser can run on a device a host lists as itself and say which one it is. */
export const viewerPlatform = () => (navigator.userAgent.includes("Android") ? "android" : "web");
