import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import {
  useEffect,
  useLayoutEffect,
  useRef,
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
import {
  THREAD_DETAILS_CARD_GAP,
  THREAD_DETAILS_CUT_ORDER,
  resolveThreadDetailsCut,
  type ThreadDetailsCutUnit,
  type ThreadDetailsList,
  type ThreadDetailsListBudgets,
} from "./threadDetailsCardLayout";
import { ThreadDetailsListBudgetsContext } from "./ThreadDetailsSqueezeList";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { observeResize } from "../../lib/observeResize";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";

export interface ThreadDetailsCardLayout {
  /** Sections a squeezed card hides whole; they carry `data-thread-details-unit`. */
  readonly cut: ReadonlySet<ThreadDetailsCutUnit>;
  /** The row that shows or hides the cut sections, placed last in the workspace tray. */
  readonly reveal: ReactNode;
}

type Slots = Partial<Record<ThreadDetailsCutUnit, number>>;
type Lists = Partial<Record<ThreadDetailsCutUnit, ReadonlyArray<ThreadDetailsList>>>;

const NO_BUDGETS: ThreadDetailsListBudgets = {};

const isCutUnit = (value: string | undefined): value is ThreadDetailsCutUnit =>
  THREAD_DETAILS_CUT_ORDER.some((unit) => unit === value);

// Fractional, so a height summed from a shortened card's parts equals the full card's exactly.
const boxHeight = (element: Element) => element.getBoundingClientRect().height;
const round = (value: number) => Math.round(value * 100) / 100;

// A cut section takes its stack gap with it, so its slot is its boxes plus the gap before each.
const unitHeight = (unit: HTMLElement) => {
  let stack = unit.parentElement;
  while (stack && getComputedStyle(stack).display === "contents") stack = stack.parentElement;
  const gap = stack ? parseFloat(getComputedStyle(stack).rowGap) || 0 : 0;
  if (getComputedStyle(unit).display !== "contents")
    return boxHeight(unit) > 0 ? boxHeight(unit) + gap : 0;
  let height = 0;
  for (const child of unit.children) {
    if (boxHeight(child) > 0) height += boxHeight(child) + gap;
  }
  return height;
};

// A shortened list keeps its full rows laid out under its clip, so this reads the full list.
const measureList = (root: HTMLElement): ThreadDetailsList | null => {
  const content = root.firstElementChild;
  const rows = content?.firstElementChild;
  if (!content || !rows) return null;
  const top = content.getBoundingClientRect().top;
  const full = boxHeight(content);
  const rowBottoms: number[] = [];
  for (const row of rows.children) {
    const box = row.getBoundingClientRect();
    // Rows a list scrolls to are not part of its full height.
    if (box.height > 0 && box.bottom - top <= full + 0.5) rowBottoms.push(round(box.bottom - top));
  }
  const unit = root.closest<HTMLElement>("[data-thread-details-unit]")?.dataset.threadDetailsUnit;
  return {
    id: root.dataset.threadDetailsList!,
    unit: isCutUnit(unit) ? unit : null,
    full: round(full),
    rowBottoms,
  };
};

const sameList = (a: ThreadDetailsList, b: ThreadDetailsList) =>
  a.id === b.id &&
  a.unit === b.unit &&
  a.full === b.full &&
  a.rowBottoms.length === b.rowBottoms.length &&
  a.rowBottoms.every((bottom, index) => bottom === b.rowBottoms[index]);

const sameSlots = (a: Slots, b: Slots) =>
  THREAD_DETAILS_CUT_ORDER.every((unit) => a[unit] === b[unit]);

// Lists a "Show N more" row opened. Cutting their section would hide the row that folds them.
const OPEN_LIST_SELECTOR =
  "[data-thread-details-pr-list], [data-thread-details-issue-list], [data-thread-details-open-list]";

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
  children: (layout: ThreadDetailsCardLayout) => ReactNode;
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
  const height = placement?.height ?? Math.max(0, (canvas?.container.height ?? 0) - 52);
  const measureDetailsCard = canvas?.measureDetailsCard;
  const cardWidth = preferredPlacement?.width;
  const { environmentId, threadId } = threadRef;
  const fitKey = `${environmentId}:${threadId}:${cardWidth ?? "popup"}`;
  const [fit, setFit] = useState({
    key: fitKey,
    full: 0,
    slots: {} as Slots,
    reveal: 0,
    keep: THREAD_DETAILS_CUT_ORDER.length as number,
    lists: [] as ReadonlyArray<ThreadDetailsList>,
    more: 0,
  });
  // Last measured height and lists of each section, kept while the section is cut and has no box.
  const slotCache = useRef<{ key: string; slots: Slots; lists: Lists }>({
    key: fitKey,
    slots: {},
    lists: {},
  });
  // The "Show N more" row's height, from the last one shown; it stays when none shows.
  const moreHeight = useRef(0);
  const layout =
    mode === "inline" && fit.key === fitKey && fit.full > 0
      ? resolveThreadDetailsCut(height, fit)
      : null;
  const neededCut = layout?.cut ?? 0;
  // Expanding holds for the height it was asked at; a moved or closed preview brings back the short card.
  const expandKey = `${fitKey}:${height}`;
  const [expandedAt, setExpandedAt] = useState<string | null>(null);
  const expanded = neededCut > 0 && expandedAt === expandKey;
  const cutCount = expanded ? 0 : neededCut;
  const cut = new Set(THREAD_DETAILS_CUT_ORDER.slice(0, cutCount));
  const budgets = (!expanded && layout?.budgets) || NO_BUDGETS;
  const asideRef = useRef<HTMLElement>(null);
  const revealRef = useRef<HTMLButtonElement>(null);
  const collapse = (refocus: boolean) => {
    setExpandedAt(null);
    if (refocus) revealRef.current?.focus();
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a document listener collapses the expanded card on a press outside it
  useEffect(() => {
    if (!expanded) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        !(target instanceof Element) ||
        asideRef.current?.contains(target) ||
        // Menus the card opens portal out of it.
        target.closest('[data-slot$="-popup"], [data-slot$="-positioner"]')
      )
        return;
      setExpandedAt(null);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [expanded]);
  // The mode derives from canvas measurements, the preview frame and the
  // inline flag, which live in three stores, so no single write site sees the
  // card leave popover mode. A flag left set would reopen the popover unasked
  // when the card returns to popover mode.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the popover flag in the right panel store when the derived mode turns inline
  useLayoutEffect(() => {
    if (mode === "inline" && popoverOpen)
      useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", false);
  }, [mode, popoverOpen, threadRef]);
  const [contentElement, setContentElement] = useState<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measures the card's DOM height via ResizeObserver and reports it to the canvas
  useLayoutEffect(() => {
    const element = contentElement;
    if (!element) return;
    // A clipped list's rows can change size without changing the card's, so each list is watched too.
    const watched = new Map<Element, () => void>();
    const measure = () => {
      const frame = element.closest<HTMLElement>("[data-thread-details-frame]");
      const cached =
        slotCache.current.key === fitKey
          ? slotCache.current
          : { slots: {} as Slots, lists: {} as Lists };
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const slots: Slots = {};
      const listsByUnit: Record<string, ThreadDetailsList[]> = {};
      const hidden = new Set<ThreadDetailsCutUnit>();
      let keep: number = THREAD_DETAILS_CUT_ORDER.length;
      // What shortened lists take off the full card: the clipped rows less their Show more rows.
      const shortenedBy: Record<string, number> = {};
      const unitOf = (node: Element) => {
        const name = node.closest<HTMLElement>("[data-thread-details-unit]")?.dataset
          .threadDetailsUnit;
        return isCutUnit(name) ? name : "none";
      };
      const listContents = new Set<Element>();
      for (const root of element.querySelectorAll<HTMLElement>("[data-thread-details-list]")) {
        if (root.firstElementChild) listContents.add(root.firstElementChild);
        if (root.closest("[hidden]")) continue;
        const list = measureList(root);
        if (!list) continue;
        const unit = list.unit ?? "none";
        (listsByUnit[unit] ??= []).push(list);
        shortenedBy[unit] = (shortenedBy[unit] ?? 0) + list.full - boxHeight(root);
      }
      for (const [content, unwatch] of watched) {
        if (listContents.has(content)) continue;
        unwatch();
        watched.delete(content);
      }
      for (const content of listContents) {
        if (!watched.has(content)) watched.set(content, observeResize(content, measure));
      }
      for (const more of element.querySelectorAll("[data-thread-details-squeeze-more]")) {
        if (more.closest("[hidden]")) continue;
        moreHeight.current = boxHeight(more);
        const unit = unitOf(more);
        shortenedBy[unit] = (shortenedBy[unit] ?? 0) - moreHeight.current;
      }
      for (const unit of element.querySelectorAll<HTMLElement>("[data-thread-details-unit]")) {
        const name = unit.dataset.threadDetailsUnit;
        if (!isCutUnit(name)) continue;
        if (unit.querySelector(OPEN_LIST_SELECTOR))
          keep = Math.min(keep, THREAD_DETAILS_CUT_ORDER.indexOf(name));
        if (unit.hidden) hidden.add(name);
        else slots[name] = (slots[name] ?? 0) + unitHeight(unit);
      }
      let hiddenHeight = 0;
      const lists: Lists = {};
      for (const name of THREAD_DETAILS_CUT_ORDER) {
        if (hidden.has(name)) {
          slots[name] = cached.slots[name] ?? 0;
          hiddenHeight += slots[name];
          lists[name] = cached.lists[name] ?? [];
        } else {
          if (slots[name] !== undefined)
            slots[name] = round(slots[name] + (shortenedBy[name] ?? 0));
          lists[name] = listsByUnit[name] ?? [];
        }
      }
      slotCache.current = { key: fitKey, slots, lists };
      const allLists = [
        ...THREAD_DETAILS_CUT_ORDER.flatMap((name) => lists[name] ?? []),
        ...(listsByUnit.none ?? []),
      ];
      const revealElement = element.querySelector<HTMLElement>("[data-thread-details-reveal]");
      // Before the row first shows, its size is its padding plus one 1.75rem row.
      const reveal = revealElement?.offsetHeight || rem * 1.875;
      const more = moreHeight.current || rem * 1.75;
      // The full height counts cut sections and shortened rows, so the canvas and the cut never
      // chase each other.
      const full = round(
        boxHeight(element) -
          (revealElement ? boxHeight(revealElement) : 0) +
          hiddenHeight +
          Object.values(shortenedBy).reduce((sum, value) => sum + value, 0) +
          (frame ? frame.offsetHeight - frame.clientHeight : 0),
      );
      setFit((current) =>
        current.key === fitKey &&
        current.full === full &&
        current.reveal === reveal &&
        current.keep === keep &&
        current.more === more &&
        sameSlots(current.slots, slots) &&
        current.lists.length === allLists.length &&
        current.lists.every((list, index) => sameList(list, allLists[index]!))
          ? current
          : { key: fitKey, full, slots, reveal, keep, lists: allLists, more },
      );
      // Only the laid-out DOM knows the full card height, and the canvas keeps preview
      // frames clear of it, so it is reported from this measure effect.
      if (cardWidth !== undefined) {
        measureDetailsCard?.({
          threadRef: { environmentId, threadId },
          width: cardWidth,
          fullContentHeight: full,
        });
      }
    };
    measure();
    const stop = observeResize(element, measure);
    return () => {
      stop();
      for (const unwatch of watched.values()) unwatch();
    };
  }, [contentElement, cardWidth, measureDetailsCard, environmentId, threadId, fitKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus off a row the squeeze just hid, before the browser drops it to the page
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (cutCount === 0 && Object.keys(budgets).length === 0) return;
    if (!active || !contentElement?.contains(active)) return;
    if (cutCount > 0 && active.closest("[hidden]")) revealRef.current?.focus();
    // A row past a shortened list's clip hands focus to the list's "Show N more" row.
    else if (getComputedStyle(active).visibility === "hidden") {
      const more = active.closest("[data-thread-details-list]")?.nextElementSibling;
      if (more instanceof HTMLElement) more.focus();
    }
  }, [cutCount, budgets, contentElement]);
  const reveal =
    neededCut > 0 ? (
      <div className="px-0.5 pt-0.5" data-thread-details-reveal>
        <ThreadDetailsControl
          ref={revealRef}
          variant="ghost"
          size="sm"
          tone="muted"
          aria-expanded={expanded}
          onClick={() => (expanded ? collapse(false) : setExpandedAt(expandKey))}
          className="w-full active:scale-100"
        >
          {expanded ? (
            <ChevronUpIcon aria-hidden className="size-4 shrink-0" />
          ) : (
            <ChevronDownIcon aria-hidden className="size-4 shrink-0" />
          )}
          {expanded ? <T>Show fewer</T> : <T>Show all details</T>}
        </ThreadDetailsControl>
      </div>
    ) : null;
  const fullHeight = preferredPlacement?.height ?? height;
  const card = (
    <div
      className={cn(
        "isolate grid min-w-0 max-h-full grid-rows-[minmax(0,1fr)]",
        mode === "popover" &&
          "max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))]",
        // Over the preview, the gaps between cards get a fill; no rim, so rows keep their width.
        expanded && "rounded-pane border-0 surface-popover",
      )}
      // Expanded, the card is only as tall as its content so the preview below stays reachable.
      style={expanded ? { maxHeight: fullHeight } : { height }}
      onContextMenu={onContextMenu}
      onPointerDownCapture={onPointerDownCapture}
      data-thread-details-frame
      data-thread-details-squeezed={cutCount > 0 || Object.keys(budgets).length > 0 || undefined}
    >
      <ScrollArea orientation="vertical" className="min-h-0 min-w-0">
        <div ref={setContentElement} className="min-w-0 overflow-x-clip">
          <ThreadDetailsListBudgetsContext value={budgets}>
            {children({ cut, reveal: mode === "inline" ? reveal : null })}
          </ThreadDetailsListBudgetsContext>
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
          ref={asideRef}
          data-workspace-focus-key={`details:${threadRef.environmentId}:${threadRef.threadId}`}
          // Skip the return transition to avoid overlapping the rising preview.
          className={cn(
            // Expanded, the card covers the floating preview (z-47 to z-49).
            expanded ? "absolute z-50" : "absolute z-20",
            topInset > 0 && "transition-[top] duration-150 ease-out motion-reduce:transition-none",
          )}
          style={{
            right: placement.right,
            top: placement.y,
            width: placement.width,
            maxHeight: expanded ? fullHeight : height,
          }}
          onKeyDown={(event) => {
            if (!expanded || event.key !== "Escape" || event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            collapse(true);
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
        {mode === "popover" ? <div data-thread-details-panel="popover">{card}</div> : null}
      </PopoverPopup>
    </Popover>
  );
}
