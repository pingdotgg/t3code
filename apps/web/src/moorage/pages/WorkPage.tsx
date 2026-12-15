/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { SearchIcon, XIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { ScrollArea } from "~/components/ui/scroll-area";
import { useSidebarVisibility } from "~/components/ui/sidebar";
import { itemKey } from "../panel/workItem";
import type { WorkRowView } from "../products/model";
import {
  filterWork,
  WORK_FILTERS,
  WorkFilterIcon,
  WorkFilterSelect,
  type WorkFilter,
  type WorkKind,
} from "../shared/workFilter";
import { WorkFiltersMenu } from "../shared/WorkFiltersMenu";
import { WorkItemHead, WorkItemRow } from "../shared/WorkItemRow";
import { WorkSortMenu } from "../shared/WorkSortMenu";
import type { WorkSort, WorkSortKey } from "../shared/workSort";
import { PageSidebarChoices, PageSidebarSection } from "../sidebar/PageSidebar";

interface ListChoices {
  /** Every item of the Project or Product, finished ones too. */
  readonly rows: ReadonlyArray<WorkRowView>;
  readonly filter: WorkFilter;
  readonly query: string;
  /** The kinds shown; none shows every kind. */
  readonly kinds: ReadonlyArray<WorkKind>;
  readonly sort: WorkSort;
  readonly onFilter: (filter: WorkFilter) => void;
  readonly onQuery: (query: string) => void;
  readonly onKinds: (kinds: ReadonlyArray<WorkKind>) => void;
  readonly onSort: (key: WorkSortKey) => void;
}

export function WorkSidebar({
  rows,
  filter,
  query,
  kinds,
  onFilter,
  onQuery,
  onKinds,
}: ListChoices) {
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
          count: filterWork(rows, key, "", kinds).length,
        }))}
        onChange={onFilter}
      />
      <PageSidebarSection>
        <div className="flex flex-wrap items-center gap-2 px-2 pt-1">
          <WorkFiltersMenu kinds={kinds} onKinds={onKinds} />
        </div>
      </PageSidebarSection>
    </>
  );
}

/** What the closed left side would say: which filter is on, and what was searched for. */
function ListBar({
  rows,
  filter,
  query,
  kinds,
  sort,
  onFilter,
  onQuery,
  onKinds,
  onSort,
}: ListChoices) {
  return (
    // As wide as the list below, so Sort shows exactly while the column headings are hidden.
    <div className="@container/bar shrink-0 border-b">
      <div className="flex items-center gap-2 px-3 py-2 @max-lg/bar:flex-wrap">
        <div className="w-44">
          <WorkFilterSelect rows={rows} kinds={kinds} value={filter} onChange={onFilter} />
        </div>
        <div className="@lg/bar:hidden">
          <WorkSortMenu sort={sort} onSort={onSort} />
        </div>
        <WorkFiltersMenu kinds={kinds} onKinds={onKinds} size="sm" />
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
    </div>
  );
}

/** Sort alone, for a list squeezed beside the open left side until its headings are hidden. */
function SortBar({ sort, onSort }: Pick<ListChoices, "sort" | "onSort">) {
  return (
    <div className="@container/bar shrink-0">
      <div className="flex border-b px-3 py-2 @lg/bar:hidden">
        <WorkSortMenu sort={sort} onSort={onSort} />
      </div>
    </div>
  );
}

export function WorkMain({
  shown,
  selected,
  onOpen,
  loading,
  error,
  ...choices
}: ListChoices & {
  /** The server's Work is not read yet: nothing is said about an empty list. */
  readonly loading: boolean;
  /** Why the Work could not be read. */
  readonly error: string | null;
  readonly shown: ReadonlyArray<WorkRowView>;
  /** The open item, as `project:number`: two Projects can use the same number. */
  readonly selected: string | null;
  readonly onOpen: (row: WorkRowView) => void;
}) {
  const { rows, query, sort, onSort } = choices;
  const sidebarShown = useSidebarVisibility();
  const severalProjects = new Set(rows.map((row) => row.project.slug)).size > 1;
  return (
    <>
      {sidebarShown ? <SortBar sort={sort} onSort={onSort} /> : <ListBar {...choices} />}
      <ScrollArea className="min-h-0 flex-1">
        <div>
          {shown.length > 0 ? (
            <WorkItemHead showProject={severalProjects} sort={sort} onSort={onSort} />
          ) : null}
          {shown.map((row) => (
            <WorkItemRow
              key={itemKey(row)}
              row={row}
              selected={selected === itemKey(row)}
              showProject={severalProjects}
              onOpen={onOpen}
            />
          ))}
        </div>
        {shown.length === 0 && !loading ? (
          <p className="px-4 py-6 text-center text-sm text-muted-foreground">
            {error && rows.length === 0
              ? error
              : rows.length === 0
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
