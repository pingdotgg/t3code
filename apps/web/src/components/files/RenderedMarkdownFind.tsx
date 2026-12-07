import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, XIcon } from "lucide-react";
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";

import { MarkdownFindContext } from "~/components/chat/markdownFindContext";
import { formatThreadFindCount } from "~/components/chat/threadFind";
import { collectFindRanges, revealFolded } from "~/components/chat/threadFindHighlights";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { registerCommands } from "~/shortcuts/dispatcher";
import { cn } from "~/lib/utils";

const ROW_SELECTOR = "[data-markdown-find-row]";
// Long files are counted in slices this long, so typing stays responsive.
const SLICE_MS = 8;
// A revealed match keeps this distance from the scroller's edges.
const REVEAL_MARGIN_PX = 24;
// Blink rebuilds every registered range on a DOM or style change. A row with more matches
// than this (one letter in a long document that is not virtualized) shows only the active one.
const MAX_PAINTED_PER_ROW = 2000;

interface Match {
  readonly row: number;
  readonly occurrence: number;
}

interface Search {
  /** Match counts per row from text outside the DOM; null until that count ends. */
  readonly indexed: readonly number[] | null;
  /** Match counts read from mounted rows. They win: the DOM is what the reader sees. */
  readonly measured: ReadonlyMap<number, number>;
  readonly active: Match | null;
  /** Each step bumps this, so stepping to the same match scrolls it back into view. */
  readonly revealId: number;
}

const EMPTY_SEARCH: Search = { indexed: null, measured: new Map(), active: null, revealId: 0 };

const countAt = (search: Search, row: number) =>
  search.measured.get(row) ?? search.indexed?.[row] ?? 0;

/** The first match at or after `from`, wrapping to the start of the file. */
function firstMatchFrom(search: Search, from: Match, rowCount: number): Match | null {
  for (let step = 0; step <= rowCount; step++) {
    const row = (from.row + step) % rowCount;
    // `from` can be the row after the last one, which is the first row again.
    const occurrence = step === 0 && from.row < rowCount ? from.occurrence : 0;
    if (occurrence < countAt(search, row)) return { row, occurrence };
  }
  return null;
}

function stepMatch(search: Search, direction: 1 | -1, rowCount: number): Match | null {
  const { active } = search;
  if (!active) return firstMatchFrom(search, { row: 0, occurrence: 0 }, rowCount);
  const occurrence = active.occurrence + direction;
  if (occurrence >= 0 && occurrence < countAt(search, active.row)) {
    return { row: active.row, occurrence };
  }
  for (let step = 1; step <= rowCount; step++) {
    const row = (((active.row + direction * step) % rowCount) + rowCount) % rowCount;
    const count = countAt(search, row);
    if (count > 0) return { row, occurrence: direction > 0 ? 0 : count - 1 };
  }
  return null;
}

/** Keeps the active match on a real match after counts change, or picks the first one. */
function withActiveMatch(search: Search, from: Match, rowCount: number, counted: boolean): Search {
  const { active } = search;
  // Until every row is counted, the first match could be in a row not counted yet.
  if (!active)
    return counted ? { ...search, active: firstMatchFrom(search, from, rowCount) } : search;
  const count = countAt(search, active.row);
  if (active.occurrence < count) return search;
  // The mounted row shows fewer matches than its text outside the DOM predicted.
  return {
    ...search,
    active:
      count > 0
        ? { row: active.row, occurrence: count - 1 }
        : firstMatchFrom(search, { row: active.row + 1, occurrence: 0 }, rowCount),
  };
}

let fileHighlights: { readonly all: Highlight; readonly active: Highlight } | null = null;

// Every file Find adds and removes only its own ranges here. The registrations stay, and the
// names differ from thread find's, so closing one search never clears another.
function fileFindHighlights() {
  if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") {
    return null;
  }
  if (!fileHighlights) {
    fileHighlights = { all: new Highlight(), active: new Highlight() };
    CSS.highlights.set("t3-file-find", fileHighlights.all);
    CSS.highlights.set("t3-file-find-active", fileHighlights.active);
  }
  return fileHighlights;
}

/** Scrolls every scroller around a match, such as the list and a wide code block, to show it. */
function scrollRangeIntoView(range: Range, surface: HTMLElement) {
  for (
    let element = range.startContainer.parentElement;
    element && element !== surface;
    element = element.parentElement
  ) {
    const { overflowX, overflowY } = getComputedStyle(element);
    const scrollsY = /auto|scroll/.test(overflowY) && element.scrollHeight > element.clientHeight;
    const scrollsX = /auto|scroll/.test(overflowX) && element.scrollWidth > element.clientWidth;
    if (!scrollsY && !scrollsX) continue;
    const match = range.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    if (
      scrollsY &&
      (match.top < box.top + REVEAL_MARGIN_PX || match.bottom > box.bottom - REVEAL_MARGIN_PX)
    ) {
      element.scrollTop += match.top - box.top - box.height / 3;
    }
    if (scrollsX && (match.left < box.left || match.right > box.right)) {
      element.scrollLeft += match.left - box.left - box.width / 3;
    }
  }
}

/**
 * Find for rendered Markdown. Each searchable row is an element with `data-markdown-find-row`
 * set to its index. Mounted rows are searched in the DOM; `rowText` counts the others.
 */
export function RenderedMarkdownFind(props: {
  /** A new key ends the search: the surface can stay mounted while its file changes. */
  readonly fileKey: string;
  /** Changes when the text of the rows changes. */
  readonly content: unknown;
  readonly rowCount: number;
  /** The shown text of a row that may be outside the DOM. Omit when every row stays mounted. */
  readonly rowText?: ((row: number) => string) | undefined;
  /** Mounts a row that is outside the DOM. */
  readonly showRow?: ((row: number) => void) | undefined;
  readonly children: ReactNode;
}) {
  const { fileKey, content, rowCount } = props;
  const gt = useGT();
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const [find, setFind] = useState({ fileKey, content, open: false, query: "", focusId: 0 });
  const [search, setSearch] = useState(EMPTY_SEARCH);
  if (find.fileKey !== fileKey) {
    setFind({ fileKey, content, open: false, query: "", focusId: 0 });
    setSearch(EMPTY_SEARCH);
  } else if (find.content !== content) {
    // An edit or more streamed text: count again, but keep the reader's place.
    setFind({ ...find, content });
    setSearch({ ...search, indexed: null, measured: new Map() });
  }
  const { open, query } = find;
  const searching = open && query.length > 0;
  const indexes = props.rowText !== undefined;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocus = useRef<Element | null>(null);
  // Set by the reader's own searches and steps; text that only changes must not scroll.
  const pendingReveal = useRef(false);
  const controller = useRef<{ sync: () => void; firstInView: () => Match } | null>(null);
  const latest = useEffectEvent(() => ({ active: search.active, showRow: props.showRow }));
  const readRowText = useEffectEvent((row: number) => props.rowText?.(row) ?? "");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Paints CSS Highlight ranges for the query over the mounted rows, follows their DOM mutations, and scrolls the list to the active match.
  useEffect(() => {
    if (!surface || !searching) return;
    const highlights = fileFindHighlights();
    const rows = new Map<HTMLElement, Range[]>();
    const reported = new Map<number, number>();
    let active: { readonly range: Range; readonly painted: boolean } | null = null;
    let requestedRow: number | null = null;
    let frame: number | null = null;
    const rowIndex = (row: HTMLElement) => Number(row.dataset.markdownFindRow);
    const drop = (row: HTMLElement) => {
      for (const range of rows.get(row) ?? []) {
        highlights?.all.delete(range);
        if (range !== active?.range) continue;
        highlights?.active.delete(range);
        active = null;
      }
      rows.delete(row);
    };
    const markActive = (range: Range | null, painted: boolean) => {
      if (range === (active?.range ?? null)) return;
      if (active) {
        highlights?.active.delete(active.range);
        if (active.painted) highlights?.all.add(active.range);
      }
      active = range && { range, painted };
      if (!range) return;
      highlights?.all.delete(range);
      highlights?.active.add(range);
    };
    const sync = () => {
      const { active: match, showRow } = latest();
      const row = match
        ? surface.querySelector<HTMLElement>(`[data-markdown-find-row="${match.row}"]`)
        : null;
      const ranges = row ? rows.get(row) : undefined;
      const range = (match && ranges?.[Math.min(match.occurrence, ranges.length - 1)]) ?? null;
      markActive(range, (ranges?.length ?? 0) <= MAX_PAINTED_PER_ROW);
      if (!match || !pendingReveal.current) return;
      if (!row) {
        if (requestedRow !== match.row) {
          requestedRow = match.row;
          showRow?.(match.row);
        }
        return;
      }
      requestedRow = null;
      // Opening a fold changes the DOM, and the repaint after it comes back here.
      if (!range || revealFolded(range, surface)) return;
      pendingReveal.current = false;
      scrollRangeIntoView(range, surface);
    };
    // The first match in view, as a browser's find picks; without one, the row after the mounted rows.
    const firstInView = (): Match => {
      const top = surface.getBoundingClientRect().top;
      let last = -1;
      for (const row of [...rows.keys()].sort((a, b) => rowIndex(a) - rowIndex(b))) {
        last = rowIndex(row);
        if (row.getBoundingClientRect().bottom <= top) continue;
        const occurrence = rows
          .get(row)!
          .findIndex((range) => range.getBoundingClientRect().bottom > top);
        if (occurrence !== -1) return { row: last, occurrence };
      }
      return { row: last + 1, occurrence: 0 };
    };
    const repaint = () => {
      frame = null;
      const mounted = new Set(surface.querySelectorAll<HTMLElement>(ROW_SELECTOR));
      for (const row of rows.keys()) if (!mounted.has(row)) drop(row);
      const changed = new Map<number, number>();
      for (const row of mounted) {
        let ranges = rows.get(row);
        if (!ranges) {
          ranges = collectFindRanges(row, query);
          rows.set(row, ranges);
          if (ranges.length <= MAX_PAINTED_PER_ROW) {
            for (const range of ranges) highlights?.all.add(range);
          }
        }
        const index = rowIndex(row);
        if (reported.get(index) === ranges.length) continue;
        reported.set(index, ranges.length);
        changed.set(index, ranges.length);
      }
      if (changed.size > 0) {
        const from = firstInView();
        setSearch((current) =>
          withActiveMatch(
            { ...current, measured: new Map([...current.measured, ...changed]) },
            from,
            rowCount,
            !indexes || current.indexed !== null,
          ),
        );
      }
      sync();
    };
    const observer = new MutationObserver((records) => {
      let changed = false;
      for (const record of records) {
        const target =
          record.target instanceof Element ? record.target : record.target.parentElement;
        const row = target?.closest<HTMLElement>(ROW_SELECTOR);
        if (row) drop(row);
        // Outside a row, only rows that mount or unmount matter.
        if (row || record.type === "childList") changed = true;
      }
      if (changed && frame === null) frame = requestAnimationFrame(repaint);
    });
    observer.observe(surface, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "data-wrap"],
    });
    controller.current = { sync, firstInView };
    repaint();
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      for (const row of rows.keys()) drop(row);
      controller.current = null;
    };
  }, [
    surface,
    searching,
    query,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- New text can leave a mounted row's DOM as it was, so its count is read again.
    content,
    rowCount,
    indexes,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Counts matches in rows outside the DOM in time slices; a new query or new text cancels the count.
  useEffect(() => {
    if (!searching || !indexes) return;
    let cancelled = false;
    void (async () => {
      const counts: number[] = [];
      let sliceEnd = performance.now() + SLICE_MS;
      for (let row = 0; row < rowCount; row++) {
        if (performance.now() > sliceEnd) {
          await new Promise((resolve) => setTimeout(resolve));
          if (cancelled) return;
          sliceEnd = performance.now() + SLICE_MS;
        }
        counts.push(countThreadSearchOccurrences(readRowText(row), query));
      }
      const from = controller.current?.firstInView() ?? { row: 0, occurrence: 0 };
      setSearch((current) =>
        withActiveMatch({ ...current, indexed: counts }, from, rowCount, true),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [
    searching,
    query,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- rowText reads the latest rows, and new text needs a new count.
    content,
    rowCount,
    indexes,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Moves the active CSS Highlight and the scroll position to the selected match.
  useEffect(() => {
    controller.current?.sync();
  }, [
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The controller reads the active match itself; these say when it changed or was stepped to again.
    search.active,
    search.revealId,
  ]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Focuses and selects the Find input when it mounts and each time the shortcut fires again.
  useLayoutEffect(() => {
    if (!open) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [
    open,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Each find shortcut bumps the id, so an open bar takes focus and selects its query again.
    find.focusId,
  ]);

  const openFind = () => {
    if (document.activeElement !== inputRef.current) previousFocus.current = document.activeElement;
    setFind((current) => ({ ...current, open: true, focusId: current.focusId + 1 }));
  };
  const closeFind = () => {
    pendingReveal.current = false;
    setFind((current) => ({ ...current, open: false, query: "" }));
    setSearch(EMPTY_SEARCH);
    const previous = previousFocus.current;
    previousFocus.current = null;
    const target =
      previous instanceof HTMLElement && previous.isConnected
        ? previous
        : surface?.querySelector<HTMLElement>("[tabindex]");
    target?.focus({ preventScroll: true });
  };
  const step = (direction: 1 | -1) => {
    pendingReveal.current = true;
    setSearch((current) => ({
      ...current,
      active: stepMatch(current, direction, rowCount),
      revealId: current.revealId + 1,
    }));
  };

  const openFromShortcut = useEffectEvent(openFind);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Registers the find shortcut for this surface while it is mounted.
  useEffect(() => {
    if (!surface) return;
    return registerCommands(
      {
        "preview.find": (event) => {
          // Hidden panel tabs stay mounted. Only a find key pays for this layout read.
          if (surface.getClientRects().length === 0) return false;
          event.preventDefault();
          event.stopPropagation();
          openFromShortcut();
        },
      },
      {
        // Ahead of the chat, which takes the find shortcut while focus is in a dialog.
        capture: true,
        context: () => ({ previewFocus: true }),
        // Focus anywhere in the panel or dialog that shows this preview, such as the header
        // after a mode change. The file tree beside the preview has its own search.
        when: () => {
          const focused = document.activeElement;
          const host = surface.closest('[role="dialog"], [data-preview-panel-mode]');
          return (
            host?.contains(focused) === true &&
            focused?.closest("[data-file-browser-panel]") == null
          );
        },
      },
    );
  }, [surface]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open || event.key !== "Escape" || event.defaultPrevented) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    // React bubbles keys from portaled children (the image dialog) through this surface.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    closeFind();
  };

  const counting = indexes && search.indexed === null;
  let total = 0;
  let activeIndex = 0;
  if (searching) {
    for (let row = 0; row < rowCount; row++) {
      const count = countAt(search, row);
      if (search.active && row < search.active.row) activeIndex += count;
      total += count;
    }
    activeIndex += search.active?.occurrence ?? 0;
  }
  const cannotStep = counting || total === 0;
  const label = gt`Find in file`;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" onKeyDown={handleKeyDown}>
      {open ? (
        // In the layout, not over it: a narrow panel's bar would cover matches in the first lines.
        <div className="flex shrink-0 justify-end px-3 pt-2">
          <InputGroup
            variant="popover"
            size="lg"
            role="search"
            aria-label={label}
            className="w-full max-w-80"
          >
            <InputGroupInput
              ref={inputRef}
              size="sm"
              type="text"
              role="searchbox"
              aria-label={label}
              placeholder={label}
              maxLength={200}
              spellCheck={false}
              autoComplete="off"
              value={query}
              onChange={(event) => {
                const next = event.target.value;
                pendingReveal.current = true;
                setFind((current) => ({ ...current, query: next }));
                setSearch(EMPTY_SEARCH);
              }}
              onKeyDown={(event) => {
                if (
                  event.key !== "Enter" ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229
                ) {
                  return;
                }
                event.preventDefault();
                event.stopPropagation();
                if (!cannotStep) step(event.shiftKey ? -1 : 1);
              }}
            />
            <InputGroupAddon align="inline-end" inset="pill">
              {query ? (
                <span
                  role="status"
                  className={cn(
                    "min-w-10 text-center text-xs tabular-nums",
                    cannotStep && !counting ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  {counting ? gt`Searching…` : formatThreadFindCount(activeIndex, total)}
                </span>
              ) : null}
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Previous match`}
                disabled={cannotStep}
                onClick={() => step(-1)}
              >
                <ChevronUpIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Next match`}
                disabled={cannotStep}
                onClick={() => step(1)}
              >
                <ChevronDownIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Close find`}
                onClick={closeFind}
              >
                <XIcon />
              </Button>
            </InputGroupAddon>
          </InputGroup>
        </div>
      ) : null}
      <div ref={setSurface} className="flex min-h-0 min-w-0 flex-1 flex-col">
        <MarkdownFindContext value={searching}>{props.children}</MarkdownFindContext>
      </div>
    </div>
  );
}
