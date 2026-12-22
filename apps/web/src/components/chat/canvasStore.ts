import type { ScopedThreadRef } from "@t3tools/contracts";
import { createStore } from "zustand";
import type { ThreadPanelPresentation } from "../../rightPanelLayout";
import type { DetailsCardMeasurement } from "./ChatCanvasContext";
import {
  DETAILS_CARD_CLEARANCE,
  resolveChatCanvasLayout,
  type ChatCanvasPreview,
} from "./chatCanvasLayout";
import { resolveThreadDetailsCardLayout } from "./threadDetailsCardLayout";

interface CanvasEdges {
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
}

/** One frame of the lane the chat keeps beside an open inline details card. */
export interface CardLaneAnchor {
  readonly width: number;
  /** How far from the canvas's end edge the card, or its stand-in during a transition, starts. */
  readonly cardReserve: number;
  /** Extra right-edge clearance beyond padding kept for the card or its stand-in. */
  readonly laneReserve: number;
  readonly chatLeft: number;
}

export interface ChatCanvasMeasurements {
  readonly width: number;
  readonly narrowestWidth?: number;
  /** Set while panel transitions resize the canvas. */
  readonly transition?: {
    /** The last frame before these transitions took over. */
    readonly from: CardLaneAnchor;
    readonly endWidth: number;
  };
  readonly height: number;
  readonly padding: number;
  readonly maxChatWidth: number;
  readonly maxHtmlPreviewWidth: number;
  readonly minChatWidth: number;
  readonly detailsCardWidth: number;
  readonly composerHeight: number;
  readonly timelineGutter: number;
  /** The find bar's box in canvas coordinates while it is shown. */
  readonly findBar: CanvasEdges | null;
}

interface ChatCanvasStoreState {
  readonly measurements: ChatCanvasMeasurements;
  /**
   * The last measurement taken with the right panel open and with it closed. A thread switch can
   * open or close the panel, and laying out with the other state's width costs a second layout
   * pass before the first paint.
   */
  readonly measurementsByRightPanel: {
    readonly open?: ChatCanvasMeasurements;
    readonly closed?: ChatCanvasMeasurements;
  };
  readonly detailsCardMeasurement: DetailsCardMeasurement | null;
  readonly setMeasurements: (next: ChatCanvasMeasurements, rightPanelOpen: boolean) => void;
  readonly measureDetailsCard: (next: DetailsCardMeasurement) => void;
}

const INITIAL_MEASUREMENTS: ChatCanvasMeasurements = {
  width: 0,
  height: 0,
  padding: 48,
  maxChatWidth: 768,
  maxHtmlPreviewWidth: 768,
  minChatWidth: 640,
  detailsCardWidth: 320,
  composerHeight: 0,
  timelineGutter: 0,
  findBar: null,
};

const sameEdges = (a: CanvasEdges | null, b: CanvasEdges | null) =>
  a === b ||
  (a !== null && b !== null && a.left === b.left && a.right === b.right && a.bottom === b.bottom);

const sameMeasurements = (a: ChatCanvasMeasurements, b: ChatCanvasMeasurements) =>
  a.width === b.width &&
  a.narrowestWidth === b.narrowestWidth &&
  a.transition?.from.width === b.transition?.from.width &&
  a.transition?.from.cardReserve === b.transition?.from.cardReserve &&
  a.transition?.from.laneReserve === b.transition?.from.laneReserve &&
  a.transition?.from.chatLeft === b.transition?.from.chatLeft &&
  a.transition?.endWidth === b.transition?.endWidth &&
  a.height === b.height &&
  a.padding === b.padding &&
  a.maxChatWidth === b.maxChatWidth &&
  a.maxHtmlPreviewWidth === b.maxHtmlPreviewWidth &&
  a.minChatWidth === b.minChatWidth &&
  a.detailsCardWidth === b.detailsCardWidth &&
  a.composerHeight === b.composerHeight &&
  a.timelineGutter === b.timelineGutter &&
  sameEdges(a.findBar, b.findBar);

/**
 * One store per chat view: the canvas measures into it, and the chat view's
 * header controls derive the details card presentation from the same inputs.
 */
export const createChatCanvasStore = () =>
  createStore<ChatCanvasStoreState>()((set) => ({
    measurements: INITIAL_MEASUREMENTS,
    measurementsByRightPanel: {},
    detailsCardMeasurement: null,
    setMeasurements: (next, rightPanelOpen) =>
      set((state) => {
        const key = rightPanelOpen ? "open" : "closed";
        const known = state.measurementsByRightPanel[key];
        const measurements = known && sameMeasurements(known, next) ? known : next;
        if (measurements === known && measurements === state.measurements) return state;
        return {
          measurements,
          measurementsByRightPanel: { ...state.measurementsByRightPanel, [key]: measurements },
        };
      }),
    measureDetailsCard: (next) =>
      set((state) => {
        const current = state.detailsCardMeasurement;
        return current?.threadRef.environmentId === next.threadRef.environmentId &&
          current.threadRef.threadId === next.threadRef.threadId &&
          current.width === next.width &&
          current.fullContentHeight === next.fullContentHeight
          ? state
          : { detailsCardMeasurement: next };
      }),
  }));

export type ChatCanvasStore = ReturnType<typeof createChatCanvasStore>;

export const selectCanvasMeasurements = (state: ChatCanvasStoreState, rightPanelOpen: boolean) =>
  state.measurementsByRightPanel[rightPanelOpen ? "open" : "closed"] ?? state.measurements;

export function resolveChatCanvasModel({
  measurements,
  detailsCardMeasurement,
  threadRef,
  preview,
  detailsCardInlineOpen,
}: {
  measurements: ChatCanvasMeasurements;
  detailsCardMeasurement: DetailsCardMeasurement | null;
  /** The thread whose details card sits on the canvas; other threads' measurements are stale. */
  threadRef: ScopedThreadRef | null;
  preview: ChatCanvasPreview | null;
  detailsCardInlineOpen: boolean;
}) {
  const container = { width: measurements.width, height: measurements.height };
  const { findBar } = measurements;
  const detailsCardTopInset = findBar?.bottom ?? 0;
  const lane = { padding: measurements.padding, minChatWidth: measurements.minChatWidth };
  // The preview avoids where an open inline card would sit, whether or not a
  // preview overlap has pushed the card itself into popover mode.
  const preferredDetailsCard = resolveThreadDetailsCardLayout({
    container,
    narrowestWidth: measurements.narrowestWidth ?? measurements.width,
    width: measurements.detailsCardWidth,
    lane,
    frame: null,
    topInset: detailsCardTopInset,
  });
  const measuredHeight =
    threadRef !== null &&
    detailsCardMeasurement !== null &&
    detailsCardMeasurement.threadRef.environmentId === threadRef.environmentId &&
    detailsCardMeasurement.threadRef.threadId === threadRef.threadId &&
    detailsCardMeasurement.width === preferredDetailsCard?.width
      ? detailsCardMeasurement.fullContentHeight
      : null;
  // Only the mini player uses detailsCard.bottom; reserve the card's lane immediately on thread
  // switch when no preview is active so chat width stays steady until the card measures.
  const detailsCard =
    threadRef !== null &&
    preferredDetailsCard &&
    (measuredHeight === null ? preview === null : measuredHeight > 0)
      ? {
          left: preferredDetailsCard.x,
          right: preferredDetailsCard.x + preferredDetailsCard.width,
          bottom:
            preferredDetailsCard.y + Math.min(measuredHeight ?? 0, preferredDetailsCard.height),
        }
      : null;
  const resolveLayout = (card: typeof detailsCard) =>
    resolveChatCanvasLayout({
      container,
      preview,
      padding: measurements.padding,
      maxChatWidth: measurements.maxChatWidth,
      maxHtmlPreviewWidth: measurements.maxHtmlPreviewWidth,
      minChatWidth: measurements.minChatWidth,
      composerHeight: measurements.composerHeight,
      detailsCard: card,
      findBar,
    });
  const { layout: cardLayout, chatLaneInsetEnd: cardLaneInsetEnd } = reserveWaitingCardLane(
    resolveLayout(detailsCardInlineOpen ? detailsCard : null),
    {
      measurements,
      preview,
      cardWaitsForTransition:
        detailsCardInlineOpen && threadRef !== null && preferredDetailsCard === null,
    },
  );
  // A closed card reports the presentation it would open in; otherwise opening it under a
  // dragged preview lands inline, flips to a closed popover, and the click does nothing.
  // Before it has measured, it is assumed to fill its column.
  const openCard =
    detailsCard ??
    (threadRef !== null && preferredDetailsCard && measuredHeight === null
      ? {
          left: preferredDetailsCard.x,
          right: preferredDetailsCard.x + preferredDetailsCard.width,
          bottom: preferredDetailsCard.y + preferredDetailsCard.height,
        }
      : null);
  const openLayout =
    detailsCardInlineOpen || !openCard || !preview ? cardLayout : resolveLayout(openCard);
  const detailsCardPlacement = resolveThreadDetailsCardLayout({
    container,
    narrowestWidth: measurements.narrowestWidth ?? measurements.width,
    width: measurements.detailsCardWidth,
    lane,
    frame: openLayout.frame,
    overlapsDetailsCard: openLayout.overlapsDetailsCard,
    topInset: detailsCardTopInset,
  });
  const detailsCardMode: ThreadPanelPresentation = detailsCardPlacement ? "inline" : "popover";
  // When a preview pushes an open card into a popover, no inline card is drawn on the canvas.
  const fallbackLayout =
    detailsCardInlineOpen && detailsCard !== null && detailsCardPlacement === null
      ? resolveLayout(null)
      : null;
  const layout = fallbackLayout ?? cardLayout;
  const chatLaneInsetEnd = fallbackLayout ? `${fallbackLayout.chat.insetEnd}px` : cardLaneInsetEnd;
  return {
    container,
    lane,
    layout,
    chatLaneInsetEnd,
    detailsCardTopInset,
    preferredDetailsCard,
    detailsCardPlacement,
    detailsCardMode,
  };
}

function layoutBesideCard(
  measurements: ChatCanvasMeasurements,
  width: number,
  cardReserve: number,
  laneReserve: number,
) {
  return resolveChatCanvasLayout({
    container: { width, height: measurements.height },
    preview: null,
    padding: measurements.padding,
    maxChatWidth: measurements.maxChatWidth,
    maxHtmlPreviewWidth: measurements.maxHtmlPreviewWidth,
    minChatWidth: measurements.minChatWidth,
    detailsCard: {
      left: width - cardReserve,
      right: width - cardReserve + measurements.detailsCardWidth,
      bottom: 0,
    },
    detailsCardClearance: measurements.padding + laneReserve - cardReserve,
  });
}

// An open inline card's lane once the canvas settles at `width`. Without a card both reserves
// are zero, leaving the chat centered in the full canvas width with its normal padding.
function settledCardLane(measurements: ChatCanvasMeasurements, width: number): CardLaneAnchor {
  const card = resolveThreadDetailsCardLayout({
    container: { width, height: measurements.height },
    width: measurements.detailsCardWidth,
    lane: { padding: measurements.padding, minChatWidth: measurements.minChatWidth },
    frame: null,
    topInset: measurements.findBar?.bottom ?? 0,
  });
  const cardReserve = card ? width - card.x : 0;
  const laneReserve = card
    ? Math.max(0, cardReserve + DETAILS_CARD_CLEARANCE - measurements.padding)
    : 0;
  return {
    width,
    cardReserve,
    laneReserve,
    chatLeft: layoutBesideCard(measurements, width, cardReserve, laneReserve).chat.left,
  };
}

function interpolateReserve(
  narrowWidth: number,
  narrowValue: number,
  wideWidth: number,
  wideValue: number,
  fallbackValue: number,
  width: number,
) {
  if (narrowWidth === wideWidth) {
    return { value: fallbackValue, live: `${fallbackValue}px` };
  }
  const rise = (wideValue - narrowValue) / (wideWidth - narrowWidth);
  const slope = rise > 0 ? Math.max(1, rise) : rise;
  const min = Math.min(narrowValue, wideValue);
  const max = Math.max(narrowValue, wideValue);
  return {
    value: Math.min(max, Math.max(min, wideValue + (width - wideWidth) * slope)),
    live: `clamp(${min}px, ${wideValue}px + (100% - ${wideWidth}px) * ${slope}, ${max}px)`,
  };
}

// The lane across a panel transition. Each reserve is a line over the canvas width, clamped
// between both ends' reserves. Where the canvas grows by more than a reserve does, the line
// follows the canvas edge from the wide end, so the chat stands still while a panel slides past
// it. The chat's left edge never passes the further of both ends, so it moves one way only.
function waitingCardLane(measurements: ChatCanvasMeasurements) {
  const { transition, width } = measurements;
  const to = settledCardLane(measurements, transition?.endWidth ?? width);
  const from = transition?.from ?? to;
  const [narrow, wide] = from.width < to.width ? [from, to] : [to, from];
  const cardReserve = interpolateReserve(
    narrow.width,
    narrow.cardReserve,
    wide.width,
    wide.cardReserve,
    to.cardReserve,
    width,
  );
  const laneReserve = interpolateReserve(
    narrow.width,
    narrow.laneReserve,
    wide.width,
    wide.laneReserve,
    to.laneReserve,
    width,
  );
  const maxChatLeft = Math.max(from.chatLeft, to.chatLeft);
  const layout = layoutBesideCard(measurements, width, cardReserve.value, laneReserve.value);
  return {
    layout,
    cardReserve: cardReserve.value,
    laneReserve: laneReserve.value,
    chatLeft: Math.min(layout.chat.left, maxChatLeft),
    maxChatLeft,
    // The reserves against the live width, which the measured one trails by a frame.
    liveCardReserve: cardReserve.live,
    liveLaneReserve: laneReserve.live,
  };
}

/**
 * This measurement's frame of the lane beside an open inline card. Panel transitions start from
 * it, so one that replaces a running transition carries on from the frame it interrupted.
 */
export function resolveCardLaneAnchor(measurements: ChatCanvasMeasurements): CardLaneAnchor {
  const { cardReserve, laneReserve, chatLeft } = waitingCardLane(measurements);
  return { width: measurements.width, cardReserve, laneReserve, chatLeft };
}

// An open card that does not fit throughout a panel transition is hidden until it ends. Meanwhile
// the chat keeps clear of a stand-in for it, so both ends match their settled layouts and the chat
// never recenters or resizes when the card appears.
function reserveWaitingCardLane(
  layout: ReturnType<typeof resolveChatCanvasLayout>,
  {
    measurements,
    preview,
    cardWaitsForTransition,
  }: {
    measurements: ChatCanvasMeasurements;
    preview: ChatCanvasPreview | null;
    cardWaitsForTransition: boolean;
  },
) {
  if (!cardWaitsForTransition || preview !== null || !measurements.transition) {
    return { layout, chatLaneInsetEnd: `${layout.chat.insetEnd}px` };
  }
  const { width, padding, maxChatWidth } = measurements;
  const lane = waitingCardLane(measurements);
  const { chat, htmlPreview } = lane.layout;
  const spanThreshold = padding * 2 + maxChatWidth;
  const laneClearanceInset = `2 * ${lane.liveLaneReserve} + ${spanThreshold}px - 100%`;
  return {
    layout: {
      ...layout,
      htmlPreview: {
        left: Math.max(padding, htmlPreview.left - (chat.left - lane.chatLeft)),
        width: htmlPreview.width,
      },
      chat: {
        left: lane.chatLeft,
        width: chat.width,
        insetStart: 0,
        insetEnd: Math.max(0, width - lane.chatLeft * 2 - chat.width),
      },
    },
    // resolveChatCanvasLayout's end inset beside the stand-in, for the live width: the chat
    // centers within the space left of the stand-in, stops at its clearance when narrowed, and
    // keeps its left edge within maxChatLeft.
    chatLaneInsetEnd: `max(0px, min(100% - ${spanThreshold}px, max(${lane.liveCardReserve}, ${laneClearanceInset})), min(${lane.liveLaneReserve}, ${laneClearanceInset}), 100% - ${lane.maxChatLeft * 2 + maxChatWidth}px)`,
  };
}
