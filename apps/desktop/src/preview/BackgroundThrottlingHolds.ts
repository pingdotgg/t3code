import type * as Electron from "electron";

import { holdBackgroundThrottlingOff } from "../window/backgroundThrottling.ts";

type DrivenGuest = Pick<
  Electron.WebContents,
  | "id"
  | "hostWebContents"
  | "once"
  | "off"
  | "isDestroyed"
  | "getBackgroundThrottling"
  | "setBackgroundThrottling"
>;

const drivenGuests = new Map<number, () => void>();

/**
 * Windows stops drawing a minimized, covered or display-off window, so the guest an agent
 * drives gets no frames: screenshots and native clicks stall. The guest and the app window
 * that paints it stay unthrottled while the agent drives it. macOS keeps drawing them.
 */
export function keepDrivenGuestPainting(
  guest: DrivenGuest,
  driven: boolean,
  platform: NodeJS.Platform,
): void {
  if (platform !== "win32") return;
  const release = drivenGuests.get(guest.id);
  if (driven === (release !== undefined)) return;
  try {
    if (release) {
      guest.off("destroyed", release);
      release();
      holdBackgroundThrottlingOff(guest, "driven-guest", false);
      return;
    }
    const host = guest.hostWebContents;
    const hostReason = `driven-guest:${guest.id}` as const;
    const releaseHost = () => {
      drivenGuests.delete(guest.id);
      if (host) holdBackgroundThrottlingOff(host, hostReason, false);
    };
    drivenGuests.set(guest.id, releaseHost);
    guest.once("destroyed", releaseHost);
    holdBackgroundThrottlingOff(guest, "driven-guest", true);
    if (host) holdBackgroundThrottlingOff(host, hostReason, true);
  } catch {
    // A guest or window torn down mid-change has nothing left to paint.
  }
}
