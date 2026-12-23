import { viewerAndroidModel } from "@t3tools/client-runtime/device/own-device";

// Undefined until the browser has answered, null when it will not say. A browser's model cannot
// change, so it is asked for once per page.
let model: string | null | undefined;
let reading = false;
const listeners = new Set<() => void>();

function read() {
  if (reading) return;
  reading = true;
  void viewerAndroidModel(navigator).then((value) => {
    model = value;
    for (const notify of listeners) notify();
  });
}

export function subscribeViewerModel(listener: () => void) {
  listeners.add(listener);
  read();
  return () => {
    listeners.delete(listener);
  };
}

export const viewerModel = () => model;

/** Only an Android browser can run on a device a host lists as itself and say which one it is. */
export const viewerPlatform = () => (navigator.userAgent.includes("Android") ? "android" : "web");

// Asked ahead of the first device view, which holds its stream until the answer is in.
if (viewerPlatform() === "android") read();
