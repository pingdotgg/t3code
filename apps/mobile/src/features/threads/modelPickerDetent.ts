import { Dimensions, Platform } from "react-native";
import { initialWindowMetrics } from "react-native-safe-area-context";

import type { NativeLayoutMetrics } from "../../lib/reserved-regions";

// Partial iOS sheets float this far above the window's bottom edge; a full-height one does not.
const FLOATING_SHEET_BOTTOM_GAP = 10;
const STATUS_CLEARANCE = 8;

let lastFit: { readonly windowHeight: number; readonly detent: number } | null = null;
let statusColumnBottom: number | null = null;

/**
 * The picker opens at the height it last fit, so it rarely resizes once open. Until then it takes
 * the safe height, at least 620pt, the space Nitro keeps for the list and options.
 */
export function modelPickerDetent(): number {
  if (Platform.OS !== "ios" || Platform.isPad || !initialWindowMetrics) return 0.8;
  if (lastFit?.windowHeight === Dimensions.get("window").height) return lastFit.detent;
  const { frame, insets } = initialWindowMetrics;
  const height = frame.height - insets.top - insets.bottom;
  return height <= 620 ? 1 : Math.max(0.8, 620 / height);
}

/**
 * Where the Duo's status column ends, or null without one. A full-height sheet moves the status
 * into a top bar, so the column is remembered from before the sheet covered it.
 */
function duoStatusColumnBottom(metrics: NativeLayoutMetrics | null) {
  if (metrics?.hasHinge !== true || metrics.verticalBarEdge === "none") return null;
  for (const region of metrics.reservedRegions) {
    if (region.kind === "occlusion" && region.y <= 0 && region.height > region.width) {
      statusColumnBottom = region.y + region.height;
    }
  }
  return statusColumnBottom;
}

/**
 * The detent that fits `contentHeight`, measured in a sheet `sheetHeight` tall at `currentDetent`.
 * Where it would reach the Duo's status column it goes full height, which moves the status out of
 * the way instead.
 */
export function fitModelPickerDetent(input: {
  readonly contentHeight: number;
  readonly sheetHeight: number;
  readonly currentDetent: number;
  readonly windowHeight: number;
  readonly metrics: NativeLayoutMetrics | null;
}): number {
  const maxHeight = input.sheetHeight / input.currentDetent;
  const statusBottom = duoStatusColumnBottom(input.metrics);
  const top = input.windowHeight - FLOATING_SHEET_BOTTOM_GAP - input.contentHeight;
  const detent =
    statusBottom !== null && top < statusBottom + STATUS_CLEARANCE
      ? 1
      : Math.min(1, input.contentHeight / maxHeight);
  lastFit = { windowHeight: input.windowHeight, detent };
  return detent;
}
