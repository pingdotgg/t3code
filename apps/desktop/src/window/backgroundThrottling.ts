import type * as Electron from "electron";

import { WINDOW_HIDDEN_STATE_CHANNEL } from "../ipc/channels.ts";

const holds = new WeakMap<Electron.WebContents, Set<string>>();
const toldHidden = new WeakSet<Electron.WebContents>();

/** Reading the state of a crashed page's frame throws. */
const pageVisibility = ({ mainFrame }: Electron.WebContents) =>
  mainFrame.isDestroyed() ? undefined : mainFrame.visibilityState;

/**
 * Keeps a hidden page running while `reason` needs it. Chromium has one throttling switch per
 * page, so each feature holds it by name and throttling returns when the last hold is released.
 */
export function holdBackgroundThrottlingOff(
  contents: Electron.WebContents,
  reason: "frame-capture" | "startup-reveal" | "thread-popouts",
  held: boolean,
): void {
  const reasons = holds.get(contents) ?? new Set<string>();
  holds.set(contents, reasons);
  if (held) reasons.add(reason);
  else reasons.delete(reason);
  const throttled = reasons.size === 0;
  // An unthrottled page reads as visible, so a hidden one is told first that nobody came back.
  if (!throttled && pageVisibility(contents) === "hidden") {
    toldHidden.add(contents);
    contents.send(WINDOW_HIDDEN_STATE_CHANNEL, true);
  }
  contents.setBackgroundThrottling(throttled);
  // Still visible once throttled: the window came into view during the hold.
  if (throttled && toldHidden.delete(contents) && pageVisibility(contents) === "visible") {
    contents.send(WINDOW_HIDDEN_STATE_CHANNEL, false);
  }
}
