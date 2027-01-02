const CARD_GAP = 12;
const CARD_CLEARANCE = 32;

/** What the chat lane is made of, in px, as apps/web's ChatCanvasMeasurements. */
export interface CanvasLane {
  readonly padding: number;
  readonly maxChatWidth: number;
  readonly minChatWidth: number;
  readonly cardWidth: number;
  /** The canvas leaves the inline card its 160px of height. */
  readonly roomy: boolean;
}

/** apps/web's CardLaneAnchor: one frame of the lane the chat keeps beside an open inline card. */
export interface CardLaneAnchor {
  readonly width: number;
  /** How far from the canvas's end edge the card, or its stand-in during a transition, starts. */
  readonly cardReserve: number;
  readonly chatLeft: number;
}

/** A panel width transition resizing the canvas. */
export interface LaneTransition {
  /** The last frame before it took over. */
  readonly from: CardLaneAnchor;
  readonly endWidth: number;
}

export const cardFitsAt = (lane: CanvasLane, width: number) =>
  width - lane.cardWidth - CARD_GAP - CARD_CLEARANCE - lane.padding >= lane.minChatWidth;

// apps/web's resolveChatCanvasLayout without a preview, beside a card `cardReserve` from the end.
const chatLeftBeside = (lane: CanvasLane, width: number, cardReserve: number) => {
  const laneRight = width - cardReserve - CARD_CLEARANCE;
  const chatWidth = Math.max(
    0,
    Math.min(lane.maxChatWidth, width - lane.padding * 2, laneRight - lane.padding),
  );
  return Math.max(lane.padding, Math.min((width - chatWidth) / 2, laneRight - chatWidth));
};

// The lane once the canvas settles at `width`; without a card the reserve leaves the chat its padding.
const settledCardLane = (lane: CanvasLane, width: number): CardLaneAnchor => {
  const cardReserve =
    lane.roomy && cardFitsAt(lane, width)
      ? lane.cardWidth + CARD_GAP
      : lane.padding - CARD_CLEARANCE;
  return { width, cardReserve, chatLeft: chatLeftBeside(lane, width, cardReserve) };
};

/**
 * apps/web's waitingCardLane: the lane across a panel transition. The reserve is a line over the
 * canvas width, clamped between both ends' reserves; where the canvas grows by more than the
 * reserve does, it follows the canvas edge from the wide end, so the chat stands still while a
 * panel slides past it. The chat's left edge never passes the further of both ends.
 */
export const waitingCardLane = (
  lane: CanvasLane,
  width: number,
  transition: LaneTransition | null,
) => {
  const to = settledCardLane(lane, transition?.endWidth ?? width);
  const from = transition?.from ?? to;
  const [narrow, wide] = from.width < to.width ? [from, to] : [to, from];
  const rise =
    from.width === to.width
      ? 0
      : (wide.cardReserve - narrow.cardReserve) / (wide.width - narrow.width);
  const anchor = from.width === to.width ? to : wide;
  const slope = rise > 0 ? Math.max(1, rise) : rise;
  const min = rise === 0 ? to.cardReserve : Math.min(from.cardReserve, to.cardReserve);
  const max = rise === 0 ? to.cardReserve : Math.max(from.cardReserve, to.cardReserve);
  const cardReserve = Math.min(
    max,
    Math.max(min, anchor.cardReserve + (width - anchor.width) * slope),
  );
  const maxChatLeft = Math.max(from.chatLeft, to.chatLeft);
  return {
    cardReserve,
    chatLeft: Math.min(chatLeftBeside(lane, width, cardReserve), maxChatLeft),
    maxChatLeft,
    /** The reserve against the live canvas width, for the lane CSS. */
    liveCardReserve: `clamp(${min}px, ${anchor.cardReserve}px + (var(--chat-canvas) - ${anchor.width}px) * ${slope}, ${max}px)`,
  };
};

/** This frame of the lane; a transition that replaces a running one carries on from it. */
export const cardLaneAnchor = (
  lane: CanvasLane,
  width: number,
  transition: LaneTransition | null,
): CardLaneAnchor => {
  const { cardReserve, chatLeft } = waitingCardLane(lane, width, transition);
  return { width, cardReserve, chatLeft };
};
