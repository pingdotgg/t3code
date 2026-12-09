import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { useGT } from "gt-react";
import { ArrowDownWideNarrowIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";

import type { BoardFocusProps, IssuesBoardProps } from "./IssuesBoard";
import {
  byAgeOldestFirst,
  columnFlows,
  formatAverageDays,
  formatOldestDays,
  type ColumnFlow,
} from "./flowHeat.logic";

/**
 * The flow strip under the board's column headers, and the age order a click on it puts that
 * column in. `ageOf` is a card's days in its column, null where its history is unread.
 */
export function useFlowStrip(
  ageOf: (entry: EnvironmentIssueEntry) => number | null,
): Pick<IssuesBoardProps, "columnStrip" | "columnOrder"> {
  const [byAge, setByAge] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) =>
    setByAge((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  const oldestFirst = byAgeOldestFirst(ageOf);
  return {
    columnOrder: (column) => (byAge.has(column.key) ? oldestFirst : undefined),
    columnStrip: (columns) => {
      const flows = columnFlows(
        columns.map(({ column, items }) => ({ kind: column.kind, items })),
        ageOf,
      );
      return (index, focus) => {
        const column = columns[index]!.column;
        return (
          <FlowCell
            name={column.name}
            flow={flows[index]!}
            sorted={byAge.has(column.key)}
            focus={focus}
            onToggle={() => toggle(column.key)}
          />
        );
      };
    },
  };
}

function FlowCell(props: {
  readonly name: string;
  readonly flow: ColumnFlow;
  readonly sorted: boolean;
  readonly focus: BoardFocusProps;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  const { flow } = props;
  const average = flow.averageDays === null ? null : formatAverageDays(flow.averageDays);
  const oldest = flow.oldestDays === null ? null : formatOldestDays(flow.oldestDays);
  const summary =
    average === null || oldest === null
      ? gt`No column ages yet`
      : gt`Average ${{ average }} days in column, oldest ${{ oldest }} days`;
  const label = [
    gt`${{ column: props.name }} flow: ${{ summary }}`,
    flow.bottleneck ? gt`Bottleneck: the most waiting work of any in-progress column` : null,
    props.sorted
      ? gt`Sorted oldest first; press to restore the board's order`
      : gt`Press to sort oldest first`,
  ]
    .filter((part) => part !== null)
    .join(". ");
  return (
    <button
      type="button"
      {...props.focus}
      data-flow-strip={props.name}
      aria-pressed={props.sorted}
      aria-label={label}
      onClick={props.onToggle}
      className={cn(
        "mt-0.5 flex w-full min-w-0 items-center gap-1 rounded-md px-2 py-0.5 text-left text-3xs tabular-nums text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        props.sorted && "bg-muted text-foreground",
      )}
    >
      <span aria-hidden className="min-w-0 truncate">
        {average === null || oldest === null
          ? gt`no ages yet`
          : gt`avg ${{ average }}d · oldest ${{ oldest }}d`}
      </span>
      {flow.bottleneck ? (
        <span
          aria-hidden
          className="shrink-0 rounded border border-warning/60 px-1 font-medium text-foreground"
        >
          {gt`Bottleneck`}
        </span>
      ) : null}
      {props.sorted ? (
        <ArrowDownWideNarrowIcon aria-hidden className="ml-auto size-3 shrink-0" />
      ) : null}
    </button>
  );
}
