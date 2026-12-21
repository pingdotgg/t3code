import {
  formatBotMessageTimestamp,
  resolveBotLocale,
  type BotMessageTimestampParts,
} from "@t3tools/client-runtime/bot-message-timestamp";

export type BotSwipeTimestampParts = BotMessageTimestampParts;

export interface BotTimestampEdgeGuardInput {
  readonly x: number;
  readonly absoluteX: number;
  readonly paneWidth: number;
  readonly windowWidth: number;
  readonly safeLeft: number;
  readonly safeRight: number;
  readonly drawerEdge: "left" | "right" | null;
}

/** Width of the right-hand timestamp column revealed when dragging left. */
export const BOT_TIMESTAMP_REVEAL_WIDTH = 72;
/** Asymptotic extra travel beyond the full reveal width for rubber-band resistance. */
export const BOT_TIMESTAMP_MAX_OVERDRAG = 24;
export const BOT_TIMESTAMP_ACTIVATE_DX = -14;
export const BOT_TIMESTAMP_FAIL_DX = 10;
export const BOT_TIMESTAMP_FAIL_DY = 10;
export const BOT_TIMESTAMP_SLOPE_MIN_DISTANCE = 6;
/** Keeps Android/iOS left-edge system back gestures unimpeded. */
export const BOT_TIMESTAMP_LEFT_EDGE_GUARD = 36;
/** Keeps Android right-edge back and the 32pt BotWorkPanel edge drawer unimpeded. */
export const BOT_TIMESTAMP_RIGHT_EDGE_GUARD = 40;
/** Critically-damped-leaning return spring matching the bot sheet's motion feel. */
export const BOT_TIMESTAMP_SPRING = { duration: 300, dampingRatio: 0.92 } as const;

export function isBotTimestampEdgeGuardedTouch(input: BotTimestampEdgeGuardInput): boolean {
  "worklet";
  const leftScreenGuard = Math.max(BOT_TIMESTAMP_LEFT_EDGE_GUARD, input.safeLeft + 24);
  if (input.absoluteX < leftScreenGuard) return true;

  const rightScreenGuard = Math.max(BOT_TIMESTAMP_RIGHT_EDGE_GUARD, input.safeRight + 24);
  if (input.windowWidth > 0 && input.absoluteX > input.windowWidth - rightScreenGuard) {
    return true;
  }

  if (
    input.drawerEdge === "right" &&
    input.paneWidth > 0 &&
    input.x > input.paneWidth - BOT_TIMESTAMP_RIGHT_EDGE_GUARD
  ) {
    return true;
  }

  if (input.drawerEdge === "left" && input.x < BOT_TIMESTAMP_RIGHT_EDGE_GUARD) {
    return true;
  }

  return false;
}

export function decideBotTimestampTouchMove(
  dx: number,
  dy: number,
  longPressActive: boolean,
): "wait" | "activate" | "fail" {
  "worklet";
  if (longPressActive) return "fail";
  const absDy = Math.abs(dy);
  if (absDy >= BOT_TIMESTAMP_FAIL_DY) return "fail";
  if (dx >= BOT_TIMESTAMP_FAIL_DX) return "fail";
  if (absDy >= BOT_TIMESTAMP_SLOPE_MIN_DISTANCE && absDy > Math.abs(dx) * 0.85) {
    return "fail";
  }
  if (dx <= BOT_TIMESTAMP_ACTIVATE_DX) return "activate";
  return "wait";
}

export function computeBotTimestampDragOffset(deltaX: number): number {
  "worklet";
  if (deltaX >= 0) return 0;
  const pull = -deltaX;
  if (pull <= BOT_TIMESTAMP_REVEAL_WIDTH) return -pull;
  const excess = pull - BOT_TIMESTAMP_REVEAL_WIDTH;
  const damped =
    (BOT_TIMESTAMP_MAX_OVERDRAG * excess) / (excess + BOT_TIMESTAMP_MAX_OVERDRAG * 2.5);
  return -(BOT_TIMESTAMP_REVEAL_WIDTH + damped);
}

export function computeBotTimestampOpacity(dragOffset: number): number {
  "worklet";
  const reveal = -dragOffset;
  if (reveal <= 8) return 0;
  if (reveal >= 44) return 1;
  return (reveal - 8) / 36;
}

export const resolveBotDeviceLocale = resolveBotLocale;

/**
 * Formats a message's swipe-revealed timestamp: hours and minutes for today, leading with the
 * date for any other calendar day, honoring the device's locale and 12h/24h preference.
 */
export const formatBotSwipeTimestampParts = formatBotMessageTimestamp;
