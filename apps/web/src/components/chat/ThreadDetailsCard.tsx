import { useGT } from "gt-react";
import {
  useLayoutEffect,
  useState,
  type MouseEventHandler,
  type PointerEventHandler,
  type ReactNode,
  type RefObject,
} from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ScrollArea } from "../ui/scroll-area";
import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverCreateHandle } from "../ui/popover";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { useChatCanvas } from "./ChatCanvasContext";
import { THREAD_DETAILS_CARD_GAP } from "./threadDetailsCardLayout";
import { observeResize } from "../../lib/observeResize";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { requestWorkspaceFocus, workspaceAreaProps } from "../../lib/workspaceFocus";

const round = (value: number) => Math.round(value * 100) / 100;

export function ThreadDetailsCard({
  threadRef,
  anchor,
  handle,
  onContextMenu,
  onPointerDownCapture,
  onFocusRequest,
  children,
}: {
  threadRef: ScopedThreadRef;
  anchor: RefObject<Element | null>;
  handle: ReturnType<typeof PopoverCreateHandle>;
  onContextMenu?: MouseEventHandler<HTMLDivElement>;
  onPointerDownCapture?: PointerEventHandler<HTMLDivElement>;
  onFocusRequest?: () => boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  const ownerDocument = useOwnerWindow().document;
  const detailsArea = workspaceAreaProps("details", 3, gt`Thread details`);
  const canvas = useChatCanvas();
  const placement = canvas?.detailsCardPlacement ?? null;
  const mode = placement ? "inline" : "popover";
  const topInset = canvas?.detailsCardTopInset ?? 0;
  const inlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "inline"),
  );
  const popoverOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "popover"),
  );
  const measureDetailsCard = canvas?.measureDetailsCard;
  const inlineWidth = placement?.width;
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
    panels.setThreadPanelOpen({ environmentId, threadId }, "popover", false);
    panels.setThreadPanelOpen({ environmentId, threadId }, "inline", true);
  }, [mode, popoverOpen, environmentId, threadId]);
  const [contentElement, setContentElement] = useState<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the card's DOM height via ResizeObserver and reports it to the canvas
  useLayoutEffect(() => {
    const element = contentElement;
    if (!element || !measureDetailsCard || inlineWidth === undefined) return;
    const measure = () => {
      const frame = element.closest<HTMLElement>("[data-thread-details-frame]");
      const frameBorder = frame ? frame.offsetHeight - frame.clientHeight : 0;
      const fullContentHeight = round(element.getBoundingClientRect().height + frameBorder);
      measureDetailsCard({
        threadRef: { environmentId, threadId },
        width: inlineWidth,
        fullContentHeight,
      });
    };
    measure();
    return observeResize(element, measure);
  }, [contentElement, inlineWidth, measureDetailsCard, environmentId, threadId]);

  const card = (
    <div
      className={cn(
        "isolate grid min-w-0 max-h-full grid-rows-[minmax(0,1fr)]",
        mode === "popover" &&
          "max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))]",
      )}
      style={placement ? { maxHeight: placement.height } : undefined}
      onContextMenu={onContextMenu}
      onPointerDownCapture={onPointerDownCapture}
      data-thread-details-frame
    >
      <ScrollArea orientation="vertical" scrollFade className="min-h-0 min-w-0">
        <div ref={setContentElement} className="min-w-0 overflow-x-clip">
          {children}
        </div>
      </ScrollArea>
    </div>
  );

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
            maxHeight: placement.height,
          }}
          data-thread-details-panel="inline"
          data-sidebar-slide-track="end"
        >
          {card}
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
          if (onFocusRequest?.()) return false;
          requestWorkspaceFocus({ area: "details" }, ownerDocument);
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
        {mode === "popover" ? <div data-thread-details-panel="popover">{card}</div> : null}
      </PopoverPopup>
    </Popover>
  );
}
