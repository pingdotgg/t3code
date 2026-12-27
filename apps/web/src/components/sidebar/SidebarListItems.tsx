import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import { flushSync } from "react-dom";

import { MAX_FADED_ROWS_PER_UPDATE } from "../Sidebar.motion";

type ListItem = ReactElement;

const SHORTEST_ROW_HEIGHT_PX = 36;
const ROWS_PER_SLICE = 20;
const NO_ROWS: ReadonlyMap<ListItem["key"], number> = new Map();

const windowfulOfRows = () => Math.ceil(window.innerHeight / SHORTEST_ROW_HEIGHT_PX);

/**
 * Renders the sidebar list's children. When expanding a group adds more rows than the list fades
 * in, the first windowful mounts at once and the rest follow in slices, so the page keeps
 * responding. Rows that arrive any other way, such as from a connecting environment, mount at once.
 */
export function SidebarListItems({
  items,
  collapsedGroups,
  mountAll,
  onFillingChange,
}: {
  items: readonly ListItem[];
  collapsedGroups: readonly string[];
  /** A drag measures every row, so none may be missing. */
  mountAll: boolean;
  onFillingChange: (filling: boolean) => void;
}) {
  // `late` numbers the rows that mount in slices; `mounted` of them have.
  const [list, setList] = useState({ items, collapsedGroups, late: NO_ROWS, mounted: 0 });
  let { late, mounted } = list;
  if (mountAll) late = NO_ROWS;
  else if (list.collapsedGroups !== collapsedGroups) {
    const shown = new Set(
      list.items.flatMap(({ key }) => ((late.get(key) ?? -1) >= mounted ? [] : [key])),
    );
    const added = items.flatMap(({ key }, index) => (shown.has(key) ? [] : [{ key, index }]));
    // One spacer stands in for the missing rows, so they have to be one run.
    const oneRun = added.length > 0 && added.at(-1)!.index - added[0]!.index < added.length;
    late =
      oneRun && added.length > MAX_FADED_ROWS_PER_UPDATE
        ? new Map(added.slice(windowfulOfRows()).map(({ key }, order) => [key, order]))
        : NO_ROWS;
    mounted = 0;
  }
  if (list.items !== items || list.collapsedGroups !== collapsedGroups || list.late !== late) {
    setList({ items, collapsedGroups, late, mounted });
  }

  const isMissing = (item: ListItem) => (late.get(item.key) ?? -1) >= mounted;
  const firstMissing = late.size > mounted ? items.findIndex(isMissing) : -1;
  const filling = firstMissing !== -1;
  const present = filling ? items.filter((item) => !isMissing(item)) : items;
  const missingCount = items.length - present.length;

  const spacerRef = useRef<HTMLLIElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sizes the spacer from the rendered rows, so the list keeps its scroll range
  useLayoutEffect(() => {
    const spacer = spacerRef.current;
    if (!spacer) return;
    let first: Element = spacer;
    let rows = 0;
    for (; rows < ROWS_PER_SLICE && first.previousElementSibling; rows++) {
      first = first.previousElementSibling;
    }
    const rowPitch = (spacer.offsetTop - (first as HTMLElement).offsetTop) / Math.max(rows, 1);
    spacer.style.height = `${rowPitch * missingCount}px`;
  }, [missingCount]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the list's DOM motion, before its own layout pass, whether rows are still missing
  useLayoutEffect(() => onFillingChange(filling), [filling, onFillingChange]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the scrolling and keys that can reach a missing row
  useLayoutEffect(() => {
    if (!filling) return;
    const mountRest = () => flushSync(() => setList((current) => ({ ...current, late: NO_ROWS })));
    const onKeyDown = (event: KeyboardEvent) => {
      const inList = event.target instanceof Element && event.target.closest("[data-sidebar-row]");
      if (inList || event.key === "Tab") mountRest();
    };
    const spacer = spacerRef.current;
    const scroller = spacer?.closest('[data-slot="scroll-area-viewport"]');
    // Scroll events run before the frame paints, so the spacer is never seen.
    const onScroll = () => {
      if (spacer!.getBoundingClientRect().top < scroller!.getBoundingClientRect().bottom) {
        mountRest();
      }
    };
    // The window's capture phase runs before the list's own key handler.
    window.addEventListener("keydown", onKeyDown, { capture: true });
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      scroller?.removeEventListener("scroll", onScroll);
    };
  }, [filling]);
  // A transition would wait for every async transition still running in the app, such as a checkout.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the next slice in a later task, so input can run in between
  useEffect(() => {
    if (!filling) return;
    const timer = setTimeout(() =>
      setList((current) =>
        current.late === late ? { ...current, mounted: mounted + ROWS_PER_SLICE } : current,
      ),
    );
    return () => clearTimeout(timer);
  }, [filling, late, mounted]);

  if (!filling) return items;
  return [
    ...present.slice(0, firstMissing),
    <li key="missing-rows" ref={spacerRef} aria-hidden className="list-none" />,
    ...present.slice(firstMissing),
  ];
}
