/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { cn } from "~/lib/utils";
import { itemKey } from "../panel/workItem";
import { STATE_DOT, type WorkRowView } from "../products/model";
import { WorkItemRow } from "../shared/WorkItemRow";
import { PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";

const FILTERS = [
  { key: "all", label: "All open" },
  { key: "accepted", label: "Ready" },
  { key: "in_progress", label: "In progress" },
  { key: "proposed", label: "Proposed" },
] as const;
export type WorkFilter = (typeof FILTERS)[number]["key"];

/** The rows a filter and a search leave. */
export function filterWork(rows: ReadonlyArray<WorkRowView>, filter: WorkFilter, query: string) {
  const needle = query.trim().toLowerCase();
  return rows.filter(
    (row) =>
      (filter === "all" || row.state === filter) &&
      (needle === "" ||
        String(row.number).startsWith(needle) ||
        row.title.toLowerCase().includes(needle)),
  );
}

function StateMark({ state }: { readonly state: WorkFilter }) {
  return (
    <span className="grid size-4 shrink-0 place-items-center">
      <span
        className={cn(
          "size-2 rounded-full",
          state === "all" ? "border border-muted-foreground" : STATE_DOT[state],
        )}
      />
    </span>
  );
}

export function WorkSidebar({
  rows,
  filter,
  query,
  onFilter,
  onQuery,
}: {
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly filter: WorkFilter;
  readonly query: string;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly onQuery: (query: string) => void;
}) {
  return (
    <>
      <PageSidebarSection>
        <Input
          size="sm"
          aria-label="Find work by number or title"
          placeholder="Find by number or title"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
        />
      </PageSidebarSection>
      <PageSidebarChoices
        title="State"
        value={filter}
        options={FILTERS.map((entry) => ({
          value: entry.key,
          label: entry.label,
          icon: <StateMark state={entry.key} />,
          count: filterWork(rows, entry.key, "").length,
        }))}
        onChange={onFilter}
      />
    </>
  );
}

export function WorkMain({
  rows,
  shown,
  selected,
  showProject,
  onOpen,
}: {
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly shown: ReadonlyArray<WorkRowView>;
  /** The open item, as `project:number`: two Projects can use the same number. */
  readonly selected: string | null;
  readonly showProject: boolean;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="flex flex-col gap-0.5 p-2">
        {shown.map((row) => (
          <WorkItemRow
            key={itemKey(row)}
            row={row}
            selected={selected === itemKey(row)}
            showProject={showProject}
            onOpen={onOpen}
          />
        ))}
      </div>
      {shown.length === 0 ? (
        <p className="px-4 py-6 text-center text-sm text-muted-foreground">
          {rows.length === 0 ? "No open work." : "Nothing matches these filters."}
        </p>
      ) : null}
    </ScrollArea>
  );
}
