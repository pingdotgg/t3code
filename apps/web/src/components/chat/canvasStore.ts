import type { ScopedThreadRef } from "@t3tools/contracts";
import { createStore } from "zustand";
import type { ThreadPanelPresentation } from "../../rightPanelLayout";
import type { DetailsCardMeasurement } from "./ChatCanvasContext";
import { resolveChatCanvasLayout, type ChatCanvasPreview } from "./chatCanvasLayout";
import { resolveThreadDetailsCardLayout } from "./threadDetailsCardLayout";
import { resolvePreviewMiniPlayerFrame } from "../preview/previewMiniPlayerLayout";

interface CanvasEdges {
  readonly left: number;
  readonly right: number;
  readonly bottom: number;
}

export interface ChatCanvasMeasurements {
  readonly direction: "ltr" | "rtl";
  readonly width: number;
  readonly narrowestWidth?: number;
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
  direction: "ltr",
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
  a.direction === b.direction &&
  a.width === b.width &&
  a.narrowestWidth === b.narrowestWidth &&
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
  const rtl = measurements.direction === "rtl";
  // Layout uses inline coordinates; DOM measurements and preview gestures use physical coordinates.
  const findBar =
    rtl && measurements.findBar
      ? {
          ...measurements.findBar,
          left: container.width - measurements.findBar.right,
          right: container.width - measurements.findBar.left,
        }
      : measurements.findBar;
  const logicalPreview =
    rtl && preview?.position
      ? {
          ...preview,
          position: {
            ...preview.position,
            x:
              container.width -
              preview.position.x -
              resolvePreviewMiniPlayerFrame({ ...preview, container }).width,
          },
        }
      : preview;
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
    detailsCardInlineOpen &&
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
  const layout = resolveChatCanvasLayout({
    container,
    preview: logicalPreview,
    padding: measurements.padding,
    maxChatWidth: measurements.maxChatWidth,
    maxHtmlPreviewWidth: measurements.maxHtmlPreviewWidth,
    minChatWidth: measurements.minChatWidth,
    composerHeight: measurements.composerHeight,
    detailsCard,
    findBar,
  });
  const detailsCardPlacement = resolveThreadDetailsCardLayout({
    container,
    narrowestWidth: measurements.narrowestWidth ?? measurements.width,
    width: measurements.detailsCardWidth,
    lane,
    frame: layout.frame,
    overlapsDetailsCard: layout.overlapsDetailsCard,
    topInset: detailsCardTopInset,
  });
  const detailsCardMode: ThreadPanelPresentation = detailsCardPlacement ? "inline" : "popover";
  const physicalCard = (card: typeof preferredDetailsCard) =>
    rtl && card ? { ...card, x: container.width - card.x - card.width } : card;
  return {
    container,
    lane,
    layout: rtl
      ? {
          ...layout,
          chat: { ...layout.chat, left: container.width - layout.chat.left - layout.chat.width },
          frame: layout.frame
            ? { ...layout.frame, x: container.width - layout.frame.x - layout.frame.width }
            : null,
        }
      : layout,
    detailsCardTopInset,
    preferredDetailsCard: physicalCard(preferredDetailsCard),
    detailsCardPlacement: physicalCard(detailsCardPlacement),
    detailsCardMode,
  };
}
