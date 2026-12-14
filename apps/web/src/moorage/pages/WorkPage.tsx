/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { SearchIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { useSidebarVisibility } from "~/components/ui/sidebar";
import { cn } from "~/lib/utils";
import { itemKey, KIND_LABEL } from "../panel/workItem";
import type { WorkRowView } from "../products/model";
import {
  filterWork,
  WORK_FILTERS,
  WorkFilterIcon,
  WorkFilterSelect,
  type WorkFilter,
} from "../shared/workFilter";
import { itemStatus, KIND_ICON, STATUS_LOOK } from "../shared/look";
import { StatusBadge } from "../shared/WorkItemRow";
import { PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";

interface ListChoices {
  /** Every item of the Project or Product, finished ones too. */
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly filter: WorkFilter;
  readonly query: string;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly onQuery: (query: string) => void;
}

export function WorkSidebar({ rows, filter, query, onFilter, onQuery }: ListChoices) {
  return (
    <>
      <PageSidebarSection>
        <Input
          aria-label="Find work by number or title"
          placeholder="Find by number or title"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </PageSidebarSection>
      <PageSidebarChoices
        title="Show"
        value={filter}
        options={WORK_FILTERS.map(({ key, label }) => ({
          value: key,
          label,
          icon: <WorkFilterIcon filter={key} />,
          count: filterWork(rows, key).length,
        }))}
        onChange={onFilter}
      />
    </>
  );
}

/** What the closed left side would say: which filter is on, and what was searched for. */
function ListBar({ rows, filter, query, onFilter, onQuery }: ListChoices) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
      <div className="w-44">
        <WorkFilterSelect rows={rows} value={filter} onChange={onFilter} />
      </div>
      {query.trim() ? (
        <Button
          size="sm"
          variant="ghost-muted"
          className="min-w-0 shrink"
          aria-label={`Clear the search for ${query.trim()}`}
          onClick={() => onQuery("")}
        >
          <SearchIcon />
          <span className="min-w-0 truncate">{query.trim()}</span>
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

const PRIORITY_LABEL = { p0: "Urgent", p1: "High", p2: "Medium", p3: "Low" } as const;

const shortAge = (hours: number) => (hours < 24 ? `${hours}h` : `${Math.round(hours / 24)}d`);

/** A column shows only once the titles keep enough room beside it. */
const COLUMN = {
  number: "w-9 shrink-0",
  state: "w-26 shrink-0",
  project: "hidden w-28 shrink-0 truncate @4xl/list:block",
  area: "hidden w-22 shrink-0 truncate @5xl/list:block",
  priority: "hidden w-16 shrink-0 @5xl/list:block",
  size: "hidden w-8 shrink-0 uppercase @5xl/list:block",
  updated: "hidden w-14 shrink-0 @2xl/list:block",
} as const;

const LINE = "flex w-full min-w-0 items-center gap-3 px-4 text-left";

function TableHead({ showProject }: { readonly showProject: boolean }) {
  return (
    <div
      className={cn(
        LINE,
        "sticky top-0 z-[1] h-9 border-b bg-background text-xs text-muted-foreground @max-lg/list:hidden",
      )}
    >
      <span className={COLUMN.number}>ID</span>
      <span className="min-w-0 flex-1">Title</span>
      {showProject ? <span className={COLUMN.project}>Project</span> : null}
      <span className={COLUMN.state}>State</span>
      <span className={COLUMN.area}>Area</span>
      <span className={COLUMN.priority}>Priority</span>
      <span className={cn(COLUMN.size, "normal-case")}>Size</span>
      <span className={COLUMN.updated}>Updated</span>
    </div>
  );
}

/** One line per item. On a phone the number and state stand above the title. */
function TableRow({
  row,
  selected,
  showProject,
  onOpen,
}: {
  readonly row: WorkRowView;
  readonly selected: boolean;
  readonly showProject: boolean;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  const Icon = KIND_ICON[row.kind];
  return (
    <button
      type="button"
      data-work-item={itemKey(row)}
      aria-current={selected ? "true" : undefined}
      onClick={() => onOpen(row)}
      className={cn(
        LINE,
        "h-10 border-b text-sm text-muted-foreground outline-none hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring @max-lg/list:h-auto @max-lg/list:flex-wrap @max-lg/list:gap-y-1 @max-lg/list:py-2.5",
        selected && "bg-accent text-accent-foreground hover:bg-accent",
      )}
    >
      <span className={cn(COLUMN.number, "tabular-nums @max-lg/list:w-auto @max-lg/list:text-xs")}>
        {row.number}
        <span className="@lg/list:hidden"> · {KIND_LABEL[row.kind]}</span>
      </span>
      <span className="flex min-w-0 flex-1 items-center gap-2 text-foreground @max-lg/list:order-last @max-lg/list:basis-full">
        <Icon
          aria-label={KIND_LABEL[row.kind]}
          className={cn("size-4 shrink-0", STATUS_LOOK[itemStatus(row).key].text)}
        />
        <SharedTooltipTrigger
          render={<span className="min-w-0 flex-1 truncate" />}
          label={row.title}
        >
          {row.title}
        </SharedTooltipTrigger>
      </span>
      {showProject ? <span className={COLUMN.project}>{row.project.name}</span> : null}
      <span className={cn(COLUMN.state, "@max-lg/list:ml-auto @max-lg/list:w-auto")}>
        {/* On the selected row's colour a tint of its own would be too faint. */}
        <span className={cn("inline-flex rounded-sm", selected && "bg-background")}>
          <StatusBadge row={row} />
        </span>
      </span>
      <span className={COLUMN.area}>{row.area}</span>
      <span className={COLUMN.priority}>{PRIORITY_LABEL[row.priority]}</span>
      <span className={COLUMN.size}>{row.size}</span>
      <span className={cn(COLUMN.updated, "tabular-nums")}>{shortAge(row.hoursAgo)}</span>
    </button>
  );
}

export function WorkMain({
  shown,
  selected,
  onOpen,
  ...choices
}: ListChoices & {
  readonly shown: ReadonlyArray<WorkRowView>;
  /** The open item, as `project:number`: two Projects can use the same number. */
  readonly selected: string | null;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  const { rows, query } = choices;
  const sidebarShown = useSidebarVisibility();
  const severalProjects = new Set(rows.map((row) => row.project.slug)).size > 1;
  return (
    <>
      {sidebarShown ? null : <ListBar {...choices} />}
      <ScrollArea className="min-h-0 flex-1">
        <div className="@container/list">
          {shown.length > 0 ? <TableHead showProject={severalProjects} /> : null}
          {shown.map((row) => (
            <TableRow
              key={itemKey(row)}
              row={row}
              selected={selected === itemKey(row)}
              showProject={severalProjects}
              onOpen={onOpen}
            />
          ))}
        </div>
        {shown.length === 0 ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {rows.length === 0
              ? "No work yet."
              : query.trim()
                ? "Nothing matches this search."
                : "Nothing here now."}
          </p>
        ) : null}
      </ScrollArea>
    </>
  );
}
