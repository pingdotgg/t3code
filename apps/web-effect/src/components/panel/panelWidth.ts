import {
  keptPanelWidth,
  panelWidth,
  PREVIEW_PANEL_MIN_WIDTH,
  previewPanelCaps,
  previewPanelSoftMaxWidth,
  StoredPanelWidth,
  storedPanelWidth,
} from "@t3tools/client-runtime/panel-width";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Mount from "effect/ui/Mount";

export { StoredPanelWidth };

/** The panel's window and the row it shares with the chat, as last measured. */
export const PanelRoom = Schema.Struct({ viewportWidth: Schema.Number, rowWidth: Schema.Number });
export type PanelRoom = typeof PanelRoom.Type;

/** apps/web usePreviewPanelInlineSize's state: the saved width and what it is capped by. */
export const PanelSizing = Schema.Struct({
  stored: StoredPanelWidth,
  /** Null until the panel first measures its row. */
  room: Schema.NullOr(PanelRoom),
  /** The smallest default the window has given: one that follows the window only shrinks. */
  defaultWidth: Schema.Number,
});
export type PanelSizing = typeof PanelSizing.Type;

/** apps/web's Issues and Pull requests panels: half the window until the user drags one. */
export const halfWindowWidth = (viewportWidth: number) => Math.floor(viewportWidth / 2);
export const initialHalfWindowWidth = () =>
  typeof window === "undefined" ? 640 : halfWindowWidth(window.innerWidth);

export const panelSizing = (stored: StoredPanelWidth, defaultWidth: number): PanelSizing => ({
  stored,
  room: null,
  defaultWidth,
});

export const panelBounds = (sizing: PanelSizing) => {
  const caps =
    sizing.room === null
      ? { maxWidth: Infinity, comfortableWidth: Infinity }
      : previewPanelCaps(sizing.room.viewportWidth, sizing.room.rowWidth);
  return {
    defaultWidth: sizing.defaultWidth,
    minWidth: PREVIEW_PANEL_MIN_WIDTH,
    maxWidth: caps.maxWidth,
    softMaxWidth: previewPanelSoftMaxWidth(sizing.defaultWidth, caps.comfortableWidth),
  };
};

/** The width the panel shows. */
export const shownPanelWidth = (sizing: PanelSizing) =>
  panelWidth(sizing.stored, panelBounds(sizing));

/** A width the user dragged to: past the soft cap it is kept as overshoot. */
export const resizedPanel = (sizing: PanelSizing, width: number): PanelSizing => ({
  ...sizing,
  stored: storedPanelWidth(width, panelBounds(sizing).softMaxWidth),
});

/**
 * A new measurement. When the window grows, the width on screen is saved first, so a wider saved
 * one does not come back; `saved` says whether to persist `sizing.stored`.
 */
export const measuredPanelRoom = (
  sizing: PanelSizing,
  room: PanelRoom,
  defaultWidth: number,
): { readonly sizing: PanelSizing; readonly saved: boolean } => {
  const grew = sizing.room !== null && room.viewportWidth > sizing.room.viewportWidth;
  const bounds = panelBounds(sizing);
  const kept = grew ? keptPanelWidth(sizing.stored, bounds) : null;
  return {
    sizing: {
      stored: kept === null ? sizing.stored : storedPanelWidth(kept, bounds.softMaxWidth),
      room,
      defaultWidth: Math.min(sizing.defaultWidth, defaultWidth),
    },
    saved: kept !== null,
  };
};

export const sameStoredPanelWidth = (a: StoredPanelWidth, b: StoredPanelWidth) =>
  typeof a === "object" && a !== null && typeof b === "object" && b !== null
    ? a.width === b.width && a.overshoot === b.overshoot
    : a === b;

// A `display: contents` wrapper has no box to measure.
const layoutRow = (host: HTMLElement) => {
  let row = host.parentElement;
  while (row !== null && getComputedStyle(row).display === "contents") row = row.parentElement;
  return row;
};

/** Measures the panel's window and the row it shares, as apps/web usePreviewPanelInlineSize. */
export const TrackPanelRoom = Mount.makeStream(
  "TrackPanelRoom",
  { args: {} },
  (host: HTMLElement) =>
    Stream.callback<PanelRoom>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const row = layoutRow(host);
          // The panel's own window: a thread pop-out has its own width.
          const view = host.ownerDocument.defaultView ?? window;
          let last: PanelRoom | undefined;
          const measure = () => {
            if (row === null) return;
            const next = {
              viewportWidth: view.innerWidth,
              rowWidth: Math.floor(row.getBoundingClientRect().width),
            };
            // A sidebar drag resizes the row every frame; only a changed size re-renders.
            if (last?.viewportWidth === next.viewportWidth && last.rowWidth === next.rowWidth)
              return;
            last = next;
            Queue.offerUnsafe(queue, next);
          };
          // A pop-out's own window reports its resizes; the main window's reports them late.
          const observer = new view.ResizeObserver(measure);
          if (row !== null) observer.observe(row);
          view.addEventListener("resize", measure);
          return { observer, view, measure };
        }),
        ({ observer, view, measure }) =>
          Effect.sync(() => {
            observer.disconnect();
            view.removeEventListener("resize", measure);
          }),
      ),
    ),
);
