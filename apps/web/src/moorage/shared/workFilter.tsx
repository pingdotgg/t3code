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

export type WorkKind = WorkRowView["kind"];

export const WORK_KINDS: ReadonlyArray<WorkKind> = ["epic", "feature", "story", "bug"];

/** The kinds the address names, in their usual order. None shows every kind. */
export function readWorkKinds(raw: unknown): ReadonlyArray<WorkKind> {
  const named = Array.isArray(raw) ? raw : [raw];
  return WORK_KINDS.filter((kind) => named.includes(kind));
}

/** The rows a filter, a search and the chosen kinds leave. */
export function filterWork(
  rows: ReadonlyArray<WorkRowView>,
  filter: WorkFilter,
  query = "",
  kinds: ReadonlyArray<WorkKind> = [],
): ReadonlyArray<WorkRowView> {
  const needle = query.trim().toLowerCase();
  return rows.filter((row) => {
    if (kinds.length > 0 && !kinds.includes(row.kind)) return false;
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
  kinds,
}: {
  readonly filter: WorkFilter;
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly kinds: ReadonlyArray<WorkKind>;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <WorkFilterIcon filter={filter} />
      <span className="min-w-0 flex-1 truncate">
        {WORK_FILTERS.find((entry) => entry.key === filter)!.label}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
        {filterWork(rows, filter, "", kinds).length}
      </span>
    </span>
  );
}

/** The filter as one control, where the choices don't stand on the left. */
export function WorkFilterSelect({
  rows,
  kinds = [],
  value,
  onChange,
}: {
  readonly rows: ReadonlyArray<WorkRowView>;
  /** The kinds the counts take in. */
  readonly kinds?: ReadonlyArray<WorkKind>;
  readonly value: WorkFilter;
  readonly onChange: (filter: WorkFilter) => void;
}) {
  return (
    <Select value={value} onValueChange={(next) => (next === null ? undefined : onChange(next))}>
      <SelectTrigger size="sm" aria-label="Show">
        <SelectValue>
          <Choice filter={value} rows={rows} kinds={kinds} />
        </SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {WORK_FILTERS.map(({ key }) => (
          <SelectItem key={key} value={key} hideIndicator>
            <Choice filter={key} rows={rows} kinds={kinds} />
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
