import { createContext, use, useRef, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import type { ThreadDetailsListBudgets } from "./threadDetailsCardLayout";
import { ThreadDetailsMoreButton } from "./ThreadDetailsControl";

/** Rows each list of a squeezed inline card shows; empty when every list is whole. */
export const ThreadDetailsListBudgetsContext = createContext<ThreadDetailsListBudgets>({});

// Rows past the budget stay laid out under the clip, so the card can still measure the full
// list; hidden, they leave the tab order. Class names must be literal for Tailwind.
const HIDE_FROM_ROW: Readonly<Record<number, string>> = {
  1: "[&>div>:first-child>:nth-child(n+2)]:invisible",
  2: "[&>div>:first-child>:nth-child(n+3)]:invisible",
  3: "[&>div>:first-child>:nth-child(n+4)]:invisible",
  4: "[&>div>:first-child>:nth-child(n+5)]:invisible",
  5: "[&>div>:first-child>:nth-child(n+6)]:invisible",
  6: "[&>div>:first-child>:nth-child(n+7)]:invisible",
  7: "[&>div>:first-child>:nth-child(n+8)]:invisible",
  8: "[&>div>:first-child>:nth-child(n+9)]:invisible",
};

/**
 * A list a squeezed card can shorten: it clips after its budgeted rows, fades the last one and
 * ends in "Show N more", which opens every row in place, like the pull request list.
 */
export function ThreadDetailsSqueezeList(props: {
  readonly id: string;
  /** Opening holds for this thread only. */
  readonly threadKey: string;
  /** The rows the full card shows. */
  readonly rows: ReadonlyArray<ReactNode>;
  /** Rows past `rows` that only an opened list shows. */
  readonly moreRows?: (() => ReadonlyArray<ReactNode>) | undefined;
  readonly moreCount?: number | undefined;
  /** What follows the rows in the full card, such as the list's own "Show more" row. */
  readonly footer?: ReactNode;
  /** False once the user paged or expanded the list itself: it is then never shortened or cut. */
  readonly squeezable?: boolean | undefined;
  /** The list element around rows; an opened list draws its rows in two, around Show less. */
  readonly renderRows: (
    rows: ReadonlyArray<ReactNode>,
    part: "rows" | "rest",
    shortened: boolean,
  ) => ReactNode;
}) {
  const budget = use(ThreadDetailsListBudgetsContext)[props.id];
  const [opened, setOpened] = useState<{ threadKey: string; rows: number } | null>(null);
  const refocus = useRef(false);
  const squeezable = props.squeezable ?? true;
  const total = props.rows.length + (props.moreCount ?? 0);
  if (opened?.threadKey === props.threadKey) {
    const all = [...props.rows, ...(props.moreRows?.() ?? [])];
    return (
      <>
        <div data-thread-details-open-list>
          {props.renderRows(all.slice(0, opened.rows), "rows", false)}
        </div>
        <ThreadDetailsMoreButton
          expanded
          remaining={0}
          onToggle={() => {
            refocus.current = true;
            setOpened(null);
          }}
        />
        <div>{props.renderRows(all.slice(opened.rows), "rest", false)}</div>
      </>
    );
  }
  const shortened = squeezable && budget !== undefined && budget.rows < props.rows.length;
  return (
    <>
      <div
        data-thread-details-list={squeezable ? props.id : undefined}
        data-thread-details-open-list={squeezable ? undefined : true}
        className={cn(
          shortened &&
            "overflow-clip [mask-image:linear-gradient(to_bottom,black_calc(100%-2rem),transparent)] has-focus-visible:mask-none [&>div>:not(:first-child)]:invisible",
          shortened && HIDE_FROM_ROW[budget.rows],
        )}
        style={shortened ? { maxHeight: budget.clip } : undefined}
      >
        <div>
          {props.renderRows(props.rows, "rows", shortened)}
          {props.footer}
        </div>
      </div>
      {shortened ? (
        <ThreadDetailsMoreButton
          // Show less folds the list back to the full card first; focus waits for this row.
          ref={(node) => {
            if (!node || !refocus.current) return;
            refocus.current = false;
            node.focus({ preventScroll: true });
          }}
          squeeze
          expanded={false}
          remaining={total - budget.rows}
          onToggle={() => setOpened({ threadKey: props.threadKey, rows: budget.rows })}
        />
      ) : null}
    </>
  );
}
