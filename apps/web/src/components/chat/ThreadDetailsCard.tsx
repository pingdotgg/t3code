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
  resolveThreadDetailsCut,
  type ThreadDetailsFoldSection,
  type ThreadDetailsList,
  type ThreadDetailsSqueeze,
  type ThreadDetailsUnit,
} from "./threadDetailsCardLayout";
import { ThreadDetailsSqueezeContext } from "./ThreadDetailsSqueezeList";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import { observeResize } from "../../lib/observeResize";
import { requestWorkspaceFocus } from "../../lib/workspaceFocus";

export interface ThreadDetailsCardLayout {
  /** Sections a squeezed card hides whole; they carry `data-thread-details-unit`. */
  readonly cut: ReadonlySet<string>;
  /** The row that shows or hides the cut sections, placed last in the workspace tray. */
  readonly reveal: ReactNode;
}

interface Fit {
  readonly full: number;
  readonly units: ReadonlyArray<ThreadDetailsUnit>;
  readonly reveal: number;
  readonly keep: ReadonlyArray<string>;
  readonly lists: ReadonlyArray<ThreadDetailsList>;
  readonly sections: ReadonlyArray<ThreadDetailsFoldSection>;
  readonly more: number;
}

/** What a section held when last shown, kept while it is cut and has no box. */
interface UnitCache {
  readonly slot: number;
  readonly lists: ReadonlyArray<ThreadDetailsList>;
  readonly sections: ReadonlyArray<ThreadDetailsFoldSection>;
}

const NO_SQUEEZE: ThreadDetailsSqueeze = {
  cut: new Set(),
  budgets: {},
  peeks: new Set(),
  headers: {},
};
const EMPTY_FIT: Fit = {
  full: 0,
  units: [],
  reveal: 0,
  keep: [],
  lists: [],
  sections: [],
  more: 0,
};

// Fractional, so a height summed from a shortened card's parts equals the full card's exactly.
const boxHeight = (element: Element) => element.getBoundingClientRect().height;
const round = (value: number) => Math.round(value * 100) / 100;

const stackGap = (element: HTMLElement, cache?: Map<HTMLElement, number>) => {
  let stack = element.parentElement;
  if (stack && cache?.has(stack)) return cache.get(stack)!;
  const start = stack;
  while (stack && getComputedStyle(stack).display === "contents") stack = stack.parentElement;
  const gap = stack ? parseFloat(getComputedStyle(stack).rowGap) || 0 : 0;
  if (start && cache) cache.set(start, gap);
  return gap;
};

// A cut section takes its stack gap with it, so its slot is its boxes plus the gap before each.
const unitHeight = (unit: HTMLElement, gapCache?: Map<HTMLElement, number>) => {
  const gap = stackGap(unit, gapCache);
  if (getComputedStyle(unit).display !== "contents")
    return boxHeight(unit) > 0 ? boxHeight(unit) + gap : 0;
  let height = 0;
  for (const child of unit.children) {
    if (boxHeight(child) > 0) height += boxHeight(child) + gap;
  }
  return height;
};

// The section a squeezed card drops a node with; none inside a block that has nowhere to reveal it.
const unitOf = (node: Element) => {
  const unit = node.closest<HTMLElement>("[data-thread-details-unit]");
  return unit && !unit.closest("[data-thread-details-no-cut]")
    ? unit.dataset.threadDetailsUnit!
    : null;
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
  return {
    id: root.dataset.threadDetailsList!,
    unit: unitOf(root),
    section:
      root.closest<HTMLElement>("[data-thread-details-fold-section]")?.dataset
        .threadDetailsFoldSection ?? null,
    active: root.dataset.threadDetailsListActive !== undefined,
    full: round(full),
    rowBottoms,
  };
};

// Lists a "Show N more" row or a folded header line opened. Cutting their section would hide
// the row that folds them.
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
  const [fit, setFit] = useState<Fit & { key: string }>({ key: fitKey, ...EMPTY_FIT });
  // Opening or folding back a card from its header line keeps its size, so no observer sees it.
  const remeasure = useRef(() => {});
  const unitCache = useRef<{ key: string; units: Record<string, UnitCache> }>({
    key: fitKey,
    units: {},
  });
  // The "Show N more" row's height, from the last one shown; it stays when none shows.
  const moreHeight = useRef(0);
  const layout =
    mode === "inline" && fit.key === fitKey && fit.full > 0
      ? resolveThreadDetailsCut(height, fit)
      : null;
  const neededCut = layout?.cut.size ?? 0;
  // Expanding holds for the height it was asked at; a moved or closed preview brings back the short card.
  const expandKey = `${fitKey}:${height}`;
  const [expandedAt, setExpandedAt] = useState<string | null>(null);
  const expanded = neededCut > 0 && expandedAt === expandKey;
  const squeeze = (!expanded && layout) || NO_SQUEEZE;
  const squeezed =
    squeeze.cut.size > 0 ||
    Object.keys(squeeze.budgets).length > 0 ||
    squeeze.peeks.size > 0 ||
    Object.keys(squeeze.headers).length > 0;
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
    const measuredBorderBox = new Map<Element, readonly [width: number, height: number]>();
    const onObservedResize = (entries: readonly ResizeObserverEntry[]) => {
      if (
        entries.length > 0 &&
        entries.every((entry) => {
          const box = entry.borderBoxSize?.[0];
          const prev = measuredBorderBox.get(entry.target);
          return (
            box !== undefined &&
            prev !== undefined &&
            Math.abs(box.inlineSize - prev[0]) < 0.5 &&
            Math.abs(box.blockSize - prev[1]) < 0.5
          );
        })
      ) {
        return;
      }
      measure();
    };
    const measure = () => {
      const frame = element.closest<HTMLElement>("[data-thread-details-frame]");
      const cached = unitCache.current.key === fitKey ? unitCache.current.units : {};
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const gapCache = new Map<HTMLElement, number>();
      // What squeezing takes off the full card, by section: clipped rows less their Show more
      // rows, and folded card bodies.
      const shortenedBy = new Map<string | null, number>();
      const shorten = (unit: string | null, value: number) =>
        shortenedBy.set(unit, (shortenedBy.get(unit) ?? 0) + value);
      const lists = new Map<Element, ThreadDetailsList>();
      const listContents = new Set<Element>();
      for (const root of element.querySelectorAll<HTMLElement>("[data-thread-details-list]")) {
        if (root.firstElementChild) listContents.add(root.firstElementChild);
        if (root.closest("[hidden]")) continue;
        const list = measureList(root);
        if (!list) continue;
        lists.set(root, list);
        shorten(list.unit, list.full - boxHeight(root));
      }
      for (const [content, unwatch] of watched) {
        if (listContents.has(content)) continue;
        unwatch();
        watched.delete(content);
        measuredBorderBox.delete(content);
      }
      for (const content of listContents) {
        const rect = content.getBoundingClientRect();
        measuredBorderBox.set(content, [rect.width, rect.height]);
        if (!watched.has(content)) watched.set(content, observeResize(content, onObservedResize));
      }
      const moreRows = [...element.querySelectorAll("[data-thread-details-squeeze-more]")].filter(
        (more) => !more.closest("[hidden]"),
      );
      for (const more of moreRows) {
        moreHeight.current = boxHeight(more);
        shorten(unitOf(more), -moreHeight.current);
      }
      const sections: ThreadDetailsFoldSection[] = [];
      for (const section of element.querySelectorAll<HTMLElement>(
        "[data-thread-details-fold-section]",
      )) {
        const body = section.querySelector(":scope > [data-thread-details-section-body]");
        if (!body || section.closest("[hidden]")) continue;
        let shortened = 0;
        for (const [root, list] of lists) {
          if (body.contains(root)) shortened += list.full - boxHeight(root);
        }
        for (const more of moreRows) if (body.contains(more)) shortened -= boxHeight(more);
        // A folded body stays laid out under its card's clip.
        const folded = section.dataset.threadDetailsFolded !== undefined;
        if (folded) shorten(unitOf(section), boxHeight(body));
        sections.push({
          id: section.dataset.threadDetailsFoldSection!,
          unit: unitOf(section),
          active: section.dataset.threadDetailsSqueezeActive !== undefined,
          full: round(boxHeight(section) + (folded ? boxHeight(body) : 0) + shortened),
          body: round(boxHeight(body) + shortened),
        });
      }
      const units = new Map<
        string,
        { slot: number; hidden: boolean; active: boolean; group: string | null; gap: number }
      >();
      const keep = new Set<string>();
      for (const node of element.querySelectorAll<HTMLElement>("[data-thread-details-unit]")) {
        const name = unitOf(node);
        if (name === null) continue;
        if (node.querySelector(OPEN_LIST_SELECTOR)) keep.add(name);
        // Cards alone in their block: the block hides, with its stack gap, once all are cut.
        const block = node.parentElement?.closest<HTMLElement>("[data-thread-details-block]");
        const wrapper =
          block && [...block.children].every((child) => child.matches("[data-thread-details-unit]"))
            ? block.parentElement
            : null;
        const unit = units.get(name) ?? {
          slot: 0,
          hidden: false,
          active: false,
          group: wrapper?.dataset.threadDetailsBlockId ?? null,
          gap: wrapper ? stackGap(wrapper, gapCache) : 0,
        };
        units.set(name, {
          ...unit,
          hidden: unit.hidden || Boolean(node.hidden),
          active: unit.active || node.dataset.threadDetailsSqueezeActive !== undefined,
          slot: node.hidden ? unit.slot : unit.slot + unitHeight(node, gapCache),
        });
      }
      let hiddenHeight = 0;
      const cache: Record<string, UnitCache> = {};
      const allLists = [...lists.values()];
      for (const [name, unit] of units) {
        if (unit.hidden) {
          cache[name] = cached[name] ?? { slot: 0, lists: [], sections: [] };
          hiddenHeight += cache[name].slot;
          allLists.push(...cache[name].lists);
          sections.push(...cache[name].sections);
        } else {
          cache[name] = {
            slot: round(unit.slot + (shortenedBy.get(name) ?? 0)),
            lists: allLists.filter((list) => list.unit === name),
            sections: sections.filter((section) => section.unit === name),
          };
        }
      }
      // A block whose cards are all cut hides, and its stack gap goes with it.
      const groups = new Set([...units.values()].flatMap((unit) => unit.group ?? []));
      for (const group of groups) {
        const members = [...units.values()].filter((unit) => unit.group === group);
        if (members.every((unit) => unit.hidden)) hiddenHeight += members[0]!.gap;
      }
      unitCache.current = { key: fitKey, units: cache };
      const revealElement = element.querySelector<HTMLElement>("[data-thread-details-reveal]");
      // Before the row first shows, its size is its padding plus one 1.75rem row.
      const reveal = revealElement?.offsetHeight || rem * 1.875;
      const more = moreHeight.current || rem * 1.75;
      // The full height counts cut sections, shortened rows and folded cards, so the canvas and
      // the cut never chase each other.
      const elementRect = element.getBoundingClientRect();
      measuredBorderBox.set(element, [elementRect.width, elementRect.height]);
      const full = round(
        elementRect.height -
          (revealElement ? boxHeight(revealElement) : 0) +
          hiddenHeight +
          [...shortenedBy.values()].reduce((sum, value) => sum + value, 0) +
          (frame ? frame.offsetHeight - frame.clientHeight : 0),
      );
      const next: Fit & { key: string } = {
        key: fitKey,
        full,
        units: [...units].map(([id, unit]) => ({
          id,
          slot: cache[id]!.slot,
          active: unit.active,
          group: unit.group,
          gap: unit.gap,
        })),
        reveal,
        keep: [...keep],
        lists: allLists,
        sections,
        more,
      };
      setFit((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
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
    remeasure.current = measure;
    const stop = observeResize(element, onObservedResize);
    return () => {
      remeasure.current = () => {};
      stop();
      for (const unwatch of watched.values()) unwatch();
    };
  }, [contentElement, cardWidth, measureDetailsCard, environmentId, threadId, fitKey]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus off a row the squeeze just hid, before the browser drops it to the page
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (squeeze === NO_SQUEEZE) return;
    if (!active || !contentElement?.contains(active)) return;
    if (squeeze.cut.size > 0 && active.closest("[hidden]")) revealRef.current?.focus();
    // A row past a shortened list's clip hands focus to the list's "Show N more" row, and a row
    // of a folded card to the card's header line.
    else if (getComputedStyle(active).visibility === "hidden") {
      const more = active.closest("[data-thread-details-list]")?.nextElementSibling;
      const header = active
        .closest("[data-thread-details-folded]")
        ?.querySelector<HTMLElement>("[data-part=row]");
      if (more instanceof HTMLElement && more.matches("[data-thread-details-squeeze-more]"))
        more.focus();
      else header?.focus();
    }
  }, [squeeze, contentElement]);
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
      data-thread-details-squeezed={squeezed || undefined}
    >
      <ScrollArea orientation="vertical" className="min-h-0 min-w-0">
        <div ref={setContentElement} className="min-w-0 overflow-x-clip">
          <ThreadDetailsSqueezeContext
            value={{
              ...squeeze,
              threadKey: `${environmentId}:${threadId}`,
              squeezable: true,
              peeking: false,
              // After React commits the toggle, before the browser paints.
              onOpenChange: () => queueMicrotask(() => remeasure.current()),
            }}
          >
            {children({ cut: squeeze.cut, reveal: mode === "inline" ? reveal : null })}
          </ThreadDetailsSqueezeContext>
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
