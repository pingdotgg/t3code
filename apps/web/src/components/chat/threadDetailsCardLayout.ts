import type { PreviewMiniPlayerFrame } from "../preview/previewMiniPlayerLayout";
import { DETAILS_CARD_CLEARANCE } from "./chatCanvasLayout";
import { TIMELINE_MINIMAP_HIT_STRIP_END } from "./MessagesTimeline.logic";

export const THREAD_DETAILS_CARD_GAP = 12;

export function resolveThreadDetailsCardDensity(
  height: number,
  content: { full: number; compact: number },
) {
  if (content.full === 0 || content.full <= height) return "full";
  if (content.compact === 0 || content.compact <= height) return "compact";
  return "essential";
}

export function resolveThreadDetailsCardLayout({
  container,
  narrowestWidth = container.width,
  width,
  lane,
  frame,
  overlapsDetailsCard = false,
  topInset = 0,
}: {
  container: { width: number; height: number };
  // While a panel animates the container, the card fits only if it fits at both ends.
  narrowestWidth?: number;
  /** The measured --thread-details-panel-width, which scales with the interface font size. */
  width: number;
  lane: { padding: number; minChatWidth: number };
  frame: PreviewMiniPlayerFrame | null;
  overlapsDetailsCard?: boolean;
  topInset?: number;
}) {
  const gap = THREAD_DETAILS_CARD_GAP;
  const x = container.width - width - gap;
  // The transition ends are sampled once, so a resize mid-animation can leave them
  // wider than the container is now.
  const fitWidth = Math.min(narrowestWidth, container.width);
  if (fitWidth - width - gap - DETAILS_CARD_CLEARANCE - lane.padding < lane.minChatWidth)
    return null;
  const y = gap + topInset;
  const height =
    overlapsDetailsCard && frame && frame.x + frame.width > x - gap && frame.x < x + width + gap
      ? Math.min(container.height - y - gap, frame.y - y - gap)
      : container.height - y - gap;
  if (height < 160) return null;
  return {
    x,
    right: gap,
    width,
    y,
    height,
  } as const;
}

/**
 * Where the usage card sits left of the chat, past the timeline minimap. Null when that would
 * cover the chat or a preview; the details card shows usage instead, so the chat never moves for it.
 */
export function resolveThreadUsageCardLayout({
  container,
  width,
  contentLeft,
  frame,
}: {
  container: { width: number; height: number };
  width: number;
  /** The left edge of the chat column, or of a wider HTML preview in it. */
  contentLeft: number;
  frame: PreviewMiniPlayerFrame | null;
}) {
  const gap = THREAD_DETAILS_CARD_GAP;
  const left = TIMELINE_MINIMAP_HIT_STRIP_END + gap;
  if (left + width + DETAILS_CARD_CLEARANCE > contentLeft) return null;
  if (frame && frame.x < left + width + gap) return null;
  return { left, y: gap, width, height: container.height - gap * 2 } as const;
}
