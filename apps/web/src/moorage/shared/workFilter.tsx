/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { LayersIcon, type LucideIcon } from "lucide-react";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "~/components/ui/select";
import { cn } from "~/lib/utils";
import type { WorkRowView } from "../products/model";
import { itemStatus, STATUS_LOOK } from "./look";

export type WorkFilter = "open" | "needs-you" | "in-progress" | "ready" | "finished";

/** Merged and On dev have no filter of their own: they are open, and wait for nobody here. */
export const WORK_FILTERS: ReadonlyArray<{
  readonly key: WorkFilter;
  readonly label: string;
  readonly icon: LucideIcon;
  readonly tone: string;
}> = [
  { key: "open", label: "All open", icon: LayersIcon, tone: "text-muted-foreground" },
  ...(
    [
      ["needs-you", "Needs you", "needs-you"],
      ["in-progress", "In progress", "in-progress"],
      ["ready", "Ready", "ready"],
      ["finished", "Finished", "done"],
    ] as const
  ).map(([key, label, status]) => ({
    key,
    label,
    icon: STATUS_LOOK[status].icon,
    tone: STATUS_LOOK[status].text,
  })),
];

export function readWorkFilter(raw: unknown): WorkFilter {
  return WORK_FILTERS.find((entry) => entry.key === raw)?.key ?? "open";
}

/** The rows a filter and a search leave. */
export function filterWork(
  rows: ReadonlyArray<WorkRowView>,
  filter: WorkFilter,
  query = "",
): ReadonlyArray<WorkRowView> {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => {
    const { key } = itemStatus(row);
    const finished = key === "done" || key === "rejected";
    const kept = filter === "open" ? !finished : filter === "finished" ? finished : key === filter;
    return (
      kept &&
      (needle === "" ||
        String(row.number).startsWith(needle) ||
        row.title.toLowerCase().includes(needle))
    );
  });
}

export function WorkFilterIcon({ filter }: { readonly filter: WorkFilter }) {
  const { icon: Icon, tone } = WORK_FILTERS.find((entry) => entry.key === filter)!;
  return (
    <span className="flex shrink-0">
      <Icon aria-hidden className={cn("size-4", tone)} />
    </span>
  );
}

function Choice({
  filter,
  rows,
}: {
  readonly filter: WorkFilter;
  readonly rows: ReadonlyArray<WorkRowView>;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <WorkFilterIcon filter={filter} />
      <span className="min-w-0 flex-1 truncate">
        {WORK_FILTERS.find((entry) => entry.key === filter)!.label}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {filterWork(rows, filter).length}
      </span>
    </span>
  );
}

/** The filter as one control, where the choices don't stand on the left. */
export function WorkFilterSelect({
  rows,
  value,
  onChange,
}: {
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly value: WorkFilter;
  readonly onChange: (filter: WorkFilter) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => (next === null ? undefined : onChange(next))}>
      <SelectTrigger size="sm" aria-label="Show">
        <SelectValue>
          <Choice filter={value} rows={rows} />
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {WORK_FILTERS.map(({ key }) => (
          <SelectItem key={key} value={key} hideIndicator>
            <Choice filter={key} rows={rows} />
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
