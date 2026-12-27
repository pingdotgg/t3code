import { startTransition, useEffect, useLayoutEffect, useState, type ReactElement } from "react";

import { MAX_FADED_ROWS_PER_UPDATE } from "../Sidebar.motion";

type ListItem = ReactElement;

const SHORTEST_ROW_HEIGHT_PX = 36;
const ROWS_PER_SLICE = 20;
const NONE_HELD: ReadonlySet<ListItem["key"]> = new Set();

const windowfulOfRows = () => Math.ceil(window.innerHeight / SHORTEST_ROW_HEIGHT_PX);

/**
 * Renders the sidebar list's children. When one update adds more rows than the list fades in,
 * such as expanding a large group, the first windowful mounts at once and the rest follow in
 * slices, so the page keeps responding.
 */
export function SidebarListItems({
  items,
  mountAll,
  onFillingChange,
}: {
  items: readonly ListItem[];
  /** A drag measures every row, so none may be missing. */
  mountAll: boolean;
  onFillingChange: (filling: boolean) => void;
}) {
  const [list, setList] = useState({ items, held: NONE_HELD });
  let { held } = list;
  if (mountAll) held = NONE_HELD;
  else if (
    list.items !== items &&
    items.length - list.items.length + held.size > MAX_FADED_ROWS_PER_UPDATE
  ) {
    const mounted = new Set(list.items.map((item) => item.key));
    for (const key of held) mounted.delete(key);
    const added = items.flatMap((item) => (mounted.has(item.key) ? [] : [item.key]));
    held = new Set(added.slice(windowfulOfRows()));
  }
  if (list.items !== items || list.held !== held) setList({ items, held });

  const filling = held.size > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the list's DOM motion, before its own layout pass, whether rows are still missing
  useLayoutEffect(() => onFillingChange(filling), [filling, onFillingChange]);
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
