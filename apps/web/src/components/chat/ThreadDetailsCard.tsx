import { useGT } from "gt-react";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  useLayoutEffect,
  useState,
  type MouseEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ScrollArea } from "../ui/scroll-area";
import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverCreateHandle } from "../ui/popover";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { useChatCanvas } from "./ChatCanvasContext";
import {
  THREAD_DETAILS_CARD_GAP,
  resolveThreadDetailsCardDensity,
} from "./threadDetailsCardLayout";
import { observeResize } from "../../lib/observeResize";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";

interface CardDensityHeights {
  readonly full: number;
  readonly compact: number;
}

const EMPTY_CARD_DENSITY_HEIGHTS: CardDensityHeights = { full: 0, compact: 0 };
const MAX_CACHED_CARD_DENSITY_HEIGHTS = 32;
const MAX_CACHED_SHAPE_DENSITY_HEIGHTS = 16;
const cachedCardDensityHeights = new Map<string, CardDensityHeights>();
const cachedShapeDensityHeights = new Map<string, CardDensityHeights>();

function rememberCardDensityHeights(
  key: string,
  shapeKey: string,
  heights: CardDensityHeights,
): void {
  cachedCardDensityHeights.delete(key);
  cachedCardDensityHeights.set(key, heights);
  if (cachedCardDensityHeights.size > MAX_CACHED_CARD_DENSITY_HEIGHTS) {
    const oldest = cachedCardDensityHeights.keys().next().value;
    if (oldest !== undefined) cachedCardDensityHeights.delete(oldest);
  }
  cachedShapeDensityHeights.delete(shapeKey);
  cachedShapeDensityHeights.set(shapeKey, heights);
  if (cachedShapeDensityHeights.size > MAX_CACHED_SHAPE_DENSITY_HEIGHTS) {
    const oldest = cachedShapeDensityHeights.keys().next().value;
    if (oldest !== undefined) cachedShapeDensityHeights.delete(oldest);
  }
}

function readCachedCardDensityHeights(key: string, shapeKey: string): CardDensityHeights {
  return (
    cachedCardDensityHeights.get(key) ??
    cachedShapeDensityHeights.get(shapeKey) ??
    EMPTY_CARD_DENSITY_HEIGHTS
  );
}

function ThreadDetailsCardSurface({
  mode,
  placementHeight,
  onContextMenu,
  setContentElement,
  density,
  children,
}: {
  mode: "inline" | "popover";
  placementHeight: number | null;
  onContextMenu?: MouseEventHandler<HTMLDivElement> | undefined;
  setContentElement: (element: HTMLDivElement | null) => void;
  density: "full" | "compact" | "essential";
  children: (density: "full" | "compact" | "essential") => ReactNode;
}) {
  return (
    <div
      className={cn(
        "dropdown-glass isolate contain-paint grid max-h-full grid-rows-[minmax(0,1fr)] overflow-hidden rounded-2xl",
        mode === "popover" &&
          "max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))]",
      )}
      style={placementHeight !== null ? { maxHeight: placementHeight } : undefined}
      onContextMenu={onContextMenu}
      data-thread-details-card
    >
      <ScrollArea scrollFade className="min-h-0">
        <div ref={setContentElement}>{children(density)}</div>
      </ScrollArea>
    </div>
  );
}

export function ThreadDetailsCard({
  threadRef,
  anchor,
  handle,
  contentKey,
  onContextMenu,
  children,
}: {
  threadRef: ScopedThreadRef;
  anchor: RefObject<Element | null>;
  handle: ReturnType<typeof PopoverCreateHandle>;
  /** Changes when the set of rendered items changes, so cached heights are measured again. */
  contentKey: string;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  children: (density: "full" | "compact" | "essential") => ReactNode;
}) {
  const gt = useGT();
  const detailsArea = workspaceAreaProps("details", 3, gt`Thread details`);
  const canvas = useChatCanvas();
  const preferredPlacement = canvas?.preferredDetailsCard ?? null;
  const placement = canvas?.detailsCardPlacement ?? null;
  const mode = placement ? "inline" : "popover";
  const topInset = canvas?.detailsCardTopInset ?? 0;
  const inlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const popoverOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "popover"),
  );
  const shapeKey = `${preferredPlacement?.width ?? "popup"}:${contentKey}`;
  const measurementKey = `${threadRef.environmentId}:${threadRef.threadId}:${shapeKey}`;
  const [measurements, setMeasurements] = useState<{
    readonly key: string;
    readonly heights: CardDensityHeights;
  }>(() => ({
    key: measurementKey,
    heights: readCachedCardDensityHeights(measurementKey, shapeKey),
  }));
  const contentHeights =
    measurements.key === measurementKey
      ? measurements.heights
      : readCachedCardDensityHeights(measurementKey, shapeKey);
  const height = placement?.height ?? Math.max(0, (canvas?.container.height ?? 0) - 52);
  const density = resolveThreadDetailsCardDensity(height, contentHeights);
  const measureDetailsCard = canvas?.measureDetailsCard;
  const cardWidth = preferredPlacement?.width;
  const { environmentId, threadId } = threadRef;
  // The mode derives from canvas measurements, the preview frame and the
  // inline flag, which live in three stores, so no single write site sees the
  // card leave popover mode. A flag left set would reopen the popover unasked
  // when the card returns to popover mode, so an open popover moves to inline; a card
  // opened as a popover before it measured can turn out to fit beside a preview.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves the open flag in the right panel store from popover to inline when the derived mode turns inline
  useLayoutEffect(() => {
    if (mode !== "inline" || !popoverOpen) return;
    const panels = useRightPanelStore.getState();
    const targetRef = { environmentId, threadId };
    panels.setThreadPanelOpen(targetRef, "popover", false);
    panels.setThreadPanelOpen(targetRef, "inline", true);
  }, [mode, popoverOpen, environmentId, threadId]);
  const [contentElement, setContentElement] = useState<HTMLDivElement | null>(null);
  // Re-measures when the density or measurement key changes, so each density's
  // height is measured once it renders.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the card's DOM height via ResizeObserver and reports it to the canvas
  useLayoutEffect(() => {
    const element = contentElement;
    if (!element || density === "essential") return;
    let lastElementHeight = -1;
    let lastReportedFullHeight = -1;
    const measure = () => {
      const elementHeight = element.offsetHeight;
      if (elementHeight === lastElementHeight) return;
      lastElementHeight = elementHeight;
      const frame = element.closest<HTMLElement>("[data-thread-details-card]");
      const next = elementHeight + (frame ? frame.offsetHeight - frame.clientHeight : 0);
      // PR and issue lists, servers, repositories, tasks, lineage, side chats and automations scroll as they grow.
      // Counting them toward density would hide the section and workspace controls when the user asks to see more.
      const lists = element.querySelectorAll<HTMLElement>(
        "[data-thread-relationships-panel], [data-thread-side-chats-panel], [data-thread-details-pr-list], [data-thread-details-issue-list], [data-thread-automations-panel], [data-thread-details-server-overflow], [data-thread-details-repository-overflow], [data-thread-details-task-list]",
      );
      let listsHeight = 0;
      for (const list of lists) listsHeight += list.offsetHeight;
      const fittingHeight = next - listsHeight;
      setMeasurements((current) => {
        const heights =
          current.key === measurementKey
            ? current.heights
            : readCachedCardDensityHeights(measurementKey, shapeKey);
        if (heights[density] === fittingHeight) {
          rememberCardDensityHeights(measurementKey, shapeKey, heights);
          return current;
        }
        const nextHeights = { ...heights, [density]: fittingHeight };
        rememberCardDensityHeights(measurementKey, shapeKey, nextHeights);
        return { key: measurementKey, heights: nextHeights };
      });
      // Only the laid-out DOM knows the full card height, and the canvas keeps preview
      // frames clear of it, so it is reported from this measure effect.
      if (density === "full" && cardWidth !== undefined && next !== lastReportedFullHeight) {
        lastReportedFullHeight = next;
        measureDetailsCard?.({
          threadRef: { environmentId, threadId },
          width: cardWidth,
          fullContentHeight: next,
        });
      }
    };
    measure();
    return observeResize(element, measure, { flush: false });
  }, [
    contentElement,
    density,
    measurementKey,
    shapeKey,
    cardWidth,
    measureDetailsCard,
    environmentId,
    threadId,
  ]);
  return (
    <Popover
      handle={handle}
      open={mode === "popover" && popoverOpen}
      onOpenChange={(open, details) => {
        // Escape during a block drag cancels the drag, which listens on the document.
        if (
          !open &&
          details.reason === "escape-key" &&
          details.event.target instanceof Element &&
          details.event.target.closest("[aria-roledescription='sortable'][aria-pressed='true']")
        ) {
          details.cancel();
          details.allowPropagation();
          return;
        }
        const target =
          details.reason === "focus-out"
            ? (details.event as FocusEvent).relatedTarget
            : details.reason === "outside-press"
              ? details.event.target
              : null;
        if (!open && target instanceof Element && target.closest("[data-thread-find-bar]")) {
          details.cancel();
          return;
        }
        useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", open);
      }}
    >
      {placement && inlineOpen ? (
        <aside
          {...detailsArea}
          data-workspace-focus-key={`details:${threadRef.environmentId}:${threadRef.threadId}`}
          // Skip the return transition to avoid overlapping the rising preview.
          className={cn(
            "absolute z-20",
            topInset > 0 && "transition-[top] duration-150 ease-out motion-reduce:transition-none",
          )}
          style={{
            right: placement.right,
            top: placement.y,
            width: placement.width,
            maxHeight: height,
          }}
          data-density={density}
          data-thread-details-panel="inline"
        >
          <ThreadDetailsCardSurface
            mode={mode}
            placementHeight={height}
            onContextMenu={onContextMenu}
            setContentElement={setContentElement}
            density={density}
          >
            {children}
          </ThreadDetailsCardSurface>
        </aside>
      ) : null}
      {/* Rendered in both modes: base-ui keeps a popup that unmounts mid-open
          mounted, because its exit animation never finishes. Staying in the tree
          lets it close cleanly when the card switches inline. */}
      <PopoverPopup
        {...(mode === "popover" ? detailsArea : {})}
        role="dialog"
        data-workspace-focus-key={`details:${threadRef.environmentId}:${threadRef.threadId}`}
        initialFocus={() => {
          requestWorkspaceFocus({ area: "details" });
          return false;
        }}
        anchor={anchor}
        align="end"
        // Account for the find panel's 8px card padding.
        alignOffset={THREAD_DETAILS_CARD_GAP - 8}
        collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
        side="bottom"
        sideOffset={topInset}
        variant="panel"
        padding="none"
      >
        {mode === "popover" ? (
          <div data-density={density} data-thread-details-panel="popover">
            <ThreadDetailsCardSurface
              mode={mode}
              placementHeight={null}
              onContextMenu={onContextMenu}
              setContentElement={setContentElement}
              density={density}
            >
              {children}
            </ThreadDetailsCardSurface>
          </div>
        ) : null}
      </PopoverPopup>
    </Popover>
  );
}
