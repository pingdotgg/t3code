import { startTransition, useEffect, useLayoutEffect, useState, type ReactElement } from "react";
import { flushSync } from "react-dom";

import { MAX_FADED_ROWS_PER_UPDATE } from "../Sidebar.motion";

type ListItem = ReactElement;

const SHORTEST_ROW_HEIGHT_PX = 36;
const ROWS_PER_SLICE = 20;
const NONE_HELD: ReadonlySet<ListItem["key"]> = new Set();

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
  const [list, setList] = useState({ items, collapsedGroups, held: NONE_HELD });
  let { held } = list;
  if (mountAll) held = NONE_HELD;
  else if (
    list.collapsedGroups !== collapsedGroups &&
    items.length - list.items.length + held.size > MAX_FADED_ROWS_PER_UPDATE
  ) {
    const mounted = new Set(list.items.map((item) => item.key));
    for (const key of held) mounted.delete(key);
    const added = items.flatMap((item) => (mounted.has(item.key) ? [] : [item.key]));
    held = new Set(added.slice(windowfulOfRows()));
  }
  if (list.items !== items || list.collapsedGroups !== collapsedGroups || list.held !== held) {
    setList({ items, collapsedGroups, held });
  }

  const filling = held.size > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the list's DOM motion, before its own layout pass, whether rows are still missing
  useLayoutEffect(() => onFillingChange(filling), [filling, onFillingChange]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the keys that move focus between rows, which find their target among the mounted ones
  useLayoutEffect(() => {
    if (!filling) return;
    const mountRest = (event: KeyboardEvent) => {
      const inList = event.target instanceof Element && event.target.closest("[data-sidebar-row]");
      if (!inList && event.key !== "Tab") return;
      flushSync(() => setList((current) => ({ ...current, held: NONE_HELD })));
    };
    // The window's capture phase runs before the list's own key handler.
    window.addEventListener("keydown", mountRest, { capture: true });
    return () => window.removeEventListener("keydown", mountRest, { capture: true });
  }, [filling]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts the next slice only after the browser has the previous one
  useEffect(() => {
    if (held.size === 0) return;
    startTransition(() =>
      setList((current) =>
        current.held === held
          ? { ...current, held: new Set([...held].slice(ROWS_PER_SLICE)) }
          : current,
      ),
    );
  }, [held]);

  return filling ? items.filter((item) => !held.has(item.key)) : items;
}
