import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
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
import {
  collectFindRuns,
  findMatchRect,
  type FindRun,
  findRunRange,
  revealFolded,
  splitMathRange,
} from "~/components/chat/threadFindHighlights";
import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "~/components/ui/input-group";
import { findBarStepFromKey } from "~/keybindings";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { registerCommands } from "~/shortcuts/dispatcher";
import { cn } from "~/lib/utils";
import {
  EMPTY_FIND_SEARCH,
  findCountAt,
  type FindMatch,
  stepFindMatch,
  withActiveFindMatch,
} from "./RenderedMarkdownFind.logic";

const ROW_SELECTOR = "[data-markdown-find-row]";
// Long files are counted in slices this long, so typing stays responsive.
const SLICE_MS = 8;
// A revealed match keeps this distance from the scroller's edges.
const REVEAL_MARGIN_PX = 24;
// Blink rebuilds every registered range on a DOM or style change, and one letter in a large
// code fence matches tens of thousands of times. A row with more matches than this shows only
// the active one; its other matches stay numbers, and are still counted and stepped through.
const MAX_PAINTED_PER_ROW = 2000;
// Up to this many matches, the first one in view is found exactly. Above it, by bisection.
const MAX_SCANNED_FOR_VIEW = 64;

/** One mounted row's matches. No object per match: a dense row has too many. */
interface RowMatches {
  readonly runs: readonly FindRun[];
  /** Each match's offset in the text of its run. */
  readonly offsets: Int32Array;
  /** Each match's length, as whitespace in the query matches any run of it. */
  readonly lengths: Int32Array;
  /** The index of each run's first match, then the row's match count. */
  readonly runStarts: Int32Array;
  /** The registered text ranges of the row's matches; none when there are too many. */
  readonly painted: readonly Range[];
  /** Typeset formula elements touched by the row's painted matches. */
  readonly paintedMath: ReadonlySet<HTMLElement>;
}

function matchRange(
  matches: Pick<RowMatches, "runs" | "offsets" | "lengths" | "runStarts">,
  index: number,
): Range | null {
  const { runStarts } = matches;
  // The last run that starts at or before the match.
  let low = 0;
  let high = matches.runs.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if (runStarts[mid]! <= index) low = mid;
    else high = mid - 1;
  }
  const run = matches.runs[low];
  return run ? findRunRange(run, matches.offsets[index]!, matches.lengths[index]!) : null;
}

function indexRowMatches(row: Element, query: string): RowMatches {
  const runs = collectFindRuns(row, true, true);
  const foundLengths = runs.map((): number[] => []);
  const found = runs.map((run, index) =>
    findThreadSearchOccurrences(run.text, query, foundLengths[index]),
  );
  const runStarts = new Int32Array(runs.length + 1);
  for (const [index, offsets] of found.entries()) {
    runStarts[index + 1] = runStarts[index]! + offsets.length;
  }
  const offsets = new Int32Array(runStarts[runs.length]!);
  const lengths = new Int32Array(offsets.length);
  for (const [index, runOffsets] of found.entries()) {
    offsets.set(runOffsets, runStarts[index]!);
    lengths.set(foundLengths[index]!, runStarts[index]!);
  }
  const painted: Range[] = [];
  const paintedMath = new Set<HTMLElement>();
  if (offsets.length <= MAX_PAINTED_PER_ROW) {
    for (let index = 0; index < offsets.length; index++) {
      const range = matchRange({ runs, offsets, lengths, runStarts }, index);
      if (!range) continue;
      const parts = splitMathRange(range);
      painted.push(...parts.text);
      for (const element of parts.math) paintedMath.add(element);
    }
  }
  return { runs, offsets, lengths, runStarts, painted, paintedMath };
}

/** The first match whose bottom is below `top`, or the match count when there is none. */
function firstMatchBelow(row: Element, matches: RowMatches, top: number): number {
  const count = matches.offsets.length;
  const isBelow = (index: number) => {
    const range = matchRange(matches, index);
    return range !== null && findMatchRect(range, row).bottom > top;
  };
  if (count <= MAX_SCANNED_FOR_VIEW) {
    for (let index = 0; index < count; index++) if (isBelow(index)) return index;
    return count;
  }
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (isBelow(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

// File searches in the same window share registrations but remove only their own ranges.
function fileFindHighlights(doc: Document) {
  const view = doc.defaultView;
  const highlights = view?.CSS.highlights;
  if (!highlights || !view?.Highlight) return null;
  const register = (name: string, priority: number) => {
    const existing = highlights.get(name);
    if (existing) return existing;
    const highlight = new view.Highlight();
    highlight.priority = priority;
    highlights.set(name, highlight);
    return highlight;
  };
  return { all: register("t3-file-find", 0), active: register("t3-file-find-active", 1) };
}

/** Scrolls every scroller around a match, such as the list and a wide code block, to show it. */
function scrollRangeIntoView(range: Range, surface: HTMLElement) {
  for (
    let element =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement;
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
  /** Mounts a row that is outside the DOM. The promise ends when the list is at rest again. */
  readonly showRow?: ((row: number) => Promise<void> | void) | undefined;
  /** More text is still to come. Counts and steps wait for it, so each batch is not indexed. */
  readonly loading?: boolean;
  readonly children: ReactNode;
}) {
  const { fileKey, content, rowCount } = props;
  const view = useOwnerWindow();
  const gt = useGT();
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const [find, setFind] = useState({ fileKey, content, open: false, query: "", focusId: 0 });
  const [search, setSearch] = useState(EMPTY_FIND_SEARCH);
  if (find.fileKey !== fileKey) {
    setFind({ fileKey, content, open: false, query: "", focusId: 0 });
    setSearch(EMPTY_FIND_SEARCH);
  } else if (find.content !== content) {
    // An edit or more streamed text: count again, but keep the reader's place.
    setFind({ ...find, content });
    setSearch({ ...search, indexed: null, measured: new Map() });
  }
  const { open, query } = find;
  const hasQuery = query.trim().length > 0;
  const loading = props.loading === true;
  const searching = open && hasQuery && !loading;
  const indexes = props.rowText !== undefined;
  const searchComplete = indexes ? search.indexed !== null : search.measured.size >= rowCount;
  const findBarRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const previousFocus = useRef<Element | null>(null);
  // Set by the reader's own searches and steps; text that only changes must not scroll.
  const pendingReveal = useRef(false);
  const controller = useRef<{ sync: () => void; firstInView: () => FindMatch } | null>(null);
  // The list's jump to a row outside the DOM, while it is in progress.
  const jump = useRef<Promise<void> | null>(null);
  const latest = useEffectEvent(() => ({
    active: search.active,
    complete: searchComplete,
    showRow: props.showRow,
  }));
  const readRowText = useEffectEvent((row: number) => props.rowText?.(row) ?? "");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Paints CSS Highlight ranges for the query over the mounted rows, follows their DOM mutations, and scrolls the list to the active match.
  useEffect(() => {
    if (!surface || !searching) return;
    const highlights = fileFindHighlights(surface.ownerDocument);
    const rows = new Map<HTMLElement, RowMatches>();
    const reported = new Map<number, number>();
    let active: {
      readonly row: HTMLElement;
      readonly index: number;
      readonly range: Range;
      readonly text: readonly Range[];
      readonly math: readonly HTMLElement[];
    } | null = null;
    let requestedRow: number | null = null;
    let frame: number | null = null;
    const rowIndex = (row: HTMLElement) => Number(row.dataset.markdownFindRow);
    const clearActive = () => {
      if (!active) return;
      for (const part of active.text) highlights?.active.delete(part);
      const rowMath = rows.get(active.row)?.paintedMath;
      for (const element of active.math) {
        if (rowMath?.has(element)) element.dataset.fileFindMatch = "match";
        else delete element.dataset.fileFindMatch;
      }
      active = null;
    };
    const drop = (row: HTMLElement) => {
      const existing = rows.get(row);
      for (const range of existing?.painted ?? []) highlights?.all.delete(range);
      for (const element of existing?.paintedMath ?? []) delete element.dataset.fileFindMatch;
      rows.delete(row);
      if (active?.row === row) clearActive();
    };
    const sync = () => {
      const { active: match, complete, showRow } = latest();
      const row = match
        ? surface.querySelector<HTMLElement>(`[data-markdown-find-row="${match.row}"]`)
        : null;
      const matches = row ? rows.get(row) : undefined;
      const index = Math.min(match?.occurrence ?? 0, (matches?.offsets.length ?? 0) - 1);
      if (!row || !matches || index < 0) clearActive();
      else if (active?.row !== row || active.index !== index) {
        clearActive();
        const range = matchRange(matches, index);
        if (range) {
          const parts = splitMathRange(range);
          active = { row, index, range, text: parts.text, math: parts.math };
          for (const part of parts.text) highlights?.active.add(part);
          for (const element of parts.math) element.dataset.fileFindMatch = "active";
        }
      }
      if (!match) {
        if (complete) pendingReveal.current = false;
        return;
      }
      // The list finishes one jump before the next reveal, so an old jump cannot move the view
      // after it. When the jump ends, this runs again for the match that is active by then.
      if (!pendingReveal.current || jump.current) return;
      if (!row) {
        if (requestedRow === match.row) return;
        requestedRow = match.row;
        const done = () => {
          if (jump.current !== request) return;
          jump.current = null;
          controller.current?.sync();
        };
        const request = Promise.resolve(showRow?.(match.row)).then(done, done);
        jump.current = request;
        return;
      }
      requestedRow = null;
      // Opening a fold changes the DOM, and the repaint after it comes back here.
      if (!active || revealFolded(active.range, surface)) return;
      pendingReveal.current = false;
      scrollRangeIntoView(active.range, surface);
    };
    // The first match in view, as a browser's find picks; without one, the row after the mounted rows.
    const firstInView = (): FindMatch => {
      const top = surface.getBoundingClientRect().top;
      let last = -1;
      for (const row of [...rows.keys()].sort((a, b) => rowIndex(a) - rowIndex(b))) {
        last = rowIndex(row);
        if (row.getBoundingClientRect().bottom <= top) continue;
        const matches = rows.get(row)!;
        const occurrence = firstMatchBelow(row, matches, top);
        if (occurrence < matches.offsets.length) return { row: last, occurrence };
      }
      return { row: last + 1, occurrence: 0 };
    };
    const repaint = () => {
      frame = null;
      const mounted = new Set(surface.querySelectorAll<HTMLElement>(ROW_SELECTOR));
      for (const row of rows.keys()) if (!mounted.has(row)) drop(row);
      const changed = new Map<number, number>();
      for (const row of mounted) {
        let matches = rows.get(row);
        if (!matches) {
          rows.set(row, (matches = indexRowMatches(row, query)));
          for (const range of matches.painted) highlights?.all.add(range);
          for (const element of matches.paintedMath) element.dataset.fileFindMatch = "match";
        }
        const count = matches.offsets.length;
        const index = rowIndex(row);
        if (reported.get(index) === count) continue;
        reported.set(index, count);
        changed.set(index, count);
      }
      if (changed.size > 0) {
        const from = firstInView();
        setSearch((current) =>
          withActiveFindMatch(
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
      attributeFilter: ["hidden", "data-wrap", "data-thread-find-math"],
    });
    controller.current = { sync, firstInView };
    repaint();
    return () => {
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      for (const row of rows.keys()) drop(row);
      clearActive();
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
        withActiveFindMatch({ ...current, indexed: counts }, from, rowCount, true),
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
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The controller reads the active match itself; these say when it changed, completed, or was stepped to again.
    search.active,
    searchComplete,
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
    // A jump of a list that is gone, such as the last file's, never ends.
    jump.current = null;
    // The bar unmounts on close, so focus in it (a step button) is never the place to return to.
    const focused = view.document.activeElement;
    if (!findBarRef.current?.contains(focused)) {
      previousFocus.current = focused;
    }
    setFind((current) => ({ ...current, open: true, focusId: current.focusId + 1 }));
  };
  const closeFind = () => {
    pendingReveal.current = false;
    setFind((current) => ({ ...current, open: false, query: "" }));
    setSearch(EMPTY_FIND_SEARCH);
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
      active: stepFindMatch(current, direction, rowCount),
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
        view,
        // Ahead of the chat, which takes the find shortcut while focus is in a dialog.
        capture: true,
        context: () => ({ previewFocus: true }),
        // Focus anywhere in the panel or dialog that shows this preview, such as the header
        // after a mode change. The file tree beside the preview has its own search.
        when: () => {
          const focused = view.document.activeElement;
          const host = surface.closest('[role="dialog"], [data-preview-panel-mode]');
          return (
            host?.contains(focused) === true &&
            focused?.closest("[data-file-browser-panel]") == null
          );
        },
      },
    );
  }, [surface, view]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!open || event.key !== "Escape" || event.defaultPrevented) return;
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    // React bubbles keys from portaled children (the image dialog) through this surface.
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    closeFind();
  };

  const counting = loading || (indexes && search.indexed === null);
  let total = 0;
  let activeIndex = 0;
  if (searching) {
    for (let row = 0; row < rowCount; row++) {
      const count = findCountAt(search, row);
      if (search.active && row < search.active.row) activeIndex += count;
      total += count;
    }
    activeIndex += search.active?.occurrence ?? 0;
  }
  const cannotStep = counting || total === 0;
  const label = gt`Find in file`;

  const handleFindBarKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const direction = findBarStepFromKey(event.nativeEvent, inputRef.current);
    if (direction === null) return;
    event.preventDefault();
    event.stopPropagation();
    if (!cannotStep) step(direction);
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" onKeyDown={handleKeyDown}>
      {open ? (
        // In the layout, not over it: a narrow panel's bar would cover matches in the first lines.
        <div
          ref={findBarRef}
          className="flex shrink-0 justify-end px-3 pt-2"
          onKeyDown={handleFindBarKeyDown}
        >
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
                pendingReveal.current = next.trim().length > 0;
                setFind((current) => ({ ...current, query: next }));
                setSearch(EMPTY_FIND_SEARCH);
              }}
            />
            <InputGroupAddon align="inline-end" inset="pill">
              {hasQuery ? (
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
      <div
        ref={setSurface}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        // Turns on the file find highlight styles under this surface only; see index.css.
        data-file-find-highlights={searching ? "" : undefined}
      >
        <MarkdownFindContext value={searching}>{props.children}</MarkdownFindContext>
      </div>
    </div>
  );
}
