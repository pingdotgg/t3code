import type { GhosttyHost } from "@t3tools/terminal-ghostty/host";

import { isMonospaceFamily } from "../../appearanceFonts";
import { SELECTION_MULTI_CLICK_INTERVAL_MS } from "../../lib/selectionActions";
import { observeResize } from "../../lib/observeResize";
import { isPressMove } from "../../lib/pressPointer";

// Chromium's page zoom levels, with 1 first so it wins when the window size says nothing.
const BROWSER_ZOOM_LEVELS = [
  1,
  0.25,
  1 / 3,
  0.5,
  2 / 3,
  0.75,
  0.8,
  0.9,
  1.1,
  1.25,
  1.5,
  1.75,
  2,
  2.5,
  3,
  4,
  5,
];

// A tab cannot read its zoom. devicePixelRatio is zoom times display scale, usually in quarter
// steps, which leaves a few levels; 1 always stays, for odd scales. The window's outer to inner
// size picks one. Browser panels only make that ratio larger, so the smaller axis is closer.
// Firefox scales the outer size too, which gives 1, and its wheelDelta ignores zoom.
function browserZoomFactor(): number {
  const { devicePixelRatio, innerHeight, innerWidth, outerHeight, outerWidth } = window;
  const levels = BROWSER_ZOOM_LEVELS.filter((level) => {
    const quarters = (devicePixelRatio / level) * 4;
    return level === 1 || (quarters > 3.99 && Math.abs(quarters - Math.round(quarters)) < 0.01);
  });
  const estimate = Math.min(outerWidth / innerWidth, outerHeight / innerHeight);
  const distance = (level: number) => Math.abs(Math.log(level / estimate));
  return levels.reduce((best, level) => (distance(level) < distance(best) ? level : best));
}

/** The web app's resize batching and font probe, for every surface it creates. */
export const webGhosttyHost: Omit<GhosttyHost, "labels"> = {
  observeResize: (element, callback) => observeResize(element, () => callback()),
  isMonospaceFamily,
  selectionMultiClickIntervalMs: SELECTION_MULTI_CLICK_INTERVAL_MS,
  primaryPasteEnabled: () => window.desktopBridge?.getPrimaryPasteEnabled?.() !== false,
  windowZoomFactor: () => window.desktopBridge?.getWindowZoomFactor() ?? browserZoomFactor(),
  isPressMove,
};
