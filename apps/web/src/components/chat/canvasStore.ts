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

export interface ChatCanvasMeasurements {
  readonly width: number;
  readonly narrowestWidth?: number;
  /** The canvas widths before and after the running panel transitions. */
  readonly startWidth?: number;
  readonly endWidth?: number;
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
  detailsCardWidth: 280,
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
  a.startWidth === b.startWidth &&
  a.endWidth === b.endWidth &&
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
  const { layout, chatLaneInsetEnd } = clampToSettledLane(
    resolveLayout(detailsCardInlineOpen ? detailsCard : null),
    {
      measurements,
      preview,
      lane,
      topInset: detailsCardTopInset,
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
    detailsCardInlineOpen || !openCard || !preview ? layout : resolveLayout(openCard);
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

// An open card waiting on a panel transition is hidden until it ends. Meanwhile the chat keeps
// clear of a stand-in card whose distance from the canvas's right edge moves, with the canvas
// width, from where the real card sits at the start to where it sits at the end. Without a card
// there, the stand-in sits just past the padding, so each end matches its settled layout exactly.
function clampToSettledLane(
  layout: ReturnType<typeof resolveChatCanvasLayout>,
  {
    measurements,
    preview,
    lane,
    topInset,
    cardWaitsForTransition,
  }: {
    measurements: ChatCanvasMeasurements;
    preview: ChatCanvasPreview | null;
    lane: { padding: number; minChatWidth: number };
    topInset: number;
    cardWaitsForTransition: boolean;
  },
) {
  const unchanged = { layout, chatLaneInsetEnd: `${layout.chat.insetEnd}px` };
  if (!cardWaitsForTransition || preview !== null) return unchanged;
  const { width, height, padding } = measurements;
  const cardOffsetAt = (endpointWidth: number) => {
    const card = resolveThreadDetailsCardLayout({
      container: { width: endpointWidth, height },
      width: measurements.detailsCardWidth,
      lane,
      frame: null,
      topInset,
    });
    return card ? endpointWidth - card.x : null;
  };
  const startWidth = measurements.startWidth ?? width;
  const endWidth = measurements.endWidth ?? width;
  const startOffset = cardOffsetAt(startWidth);
  const endOffset = cardOffsetAt(endWidth);
  if (startOffset === null && endOffset === null) return unchanged;
  const noCardOffset = padding - DETAILS_CARD_CLEARANCE;
  const progress =
    startWidth === endWidth
      ? 1
      : Math.min(1, Math.max(0, (width - startWidth) / (endWidth - startWidth)));
  const start = startOffset ?? noCardOffset;
  const cardLeft = width - (start + ((endOffset ?? noCardOffset) - start) * progress);
  const settled = resolveChatCanvasLayout({
    container: { width, height },
    preview: null,
    padding,
    maxChatWidth: measurements.maxChatWidth,
    maxHtmlPreviewWidth: measurements.maxHtmlPreviewWidth,
    minChatWidth: measurements.minChatWidth,
    detailsCard: { left: cardLeft, right: cardLeft + measurements.detailsCardWidth, bottom: 0 },
  });
  return {
    layout: { ...layout, chat: settled.chat, htmlPreview: settled.htmlPreview },
    chatLaneInsetEnd: `${settled.chat.insetEnd}px`,
  };
}
