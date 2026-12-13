import { RefreshIcon } from "~/components/ui/refresh-icon";
import { T, useGT, Var } from "gt-react";
import { PlusIcon, SearchIcon } from "lucide-react";

import { openCommandPalette } from "../../commandPaletteBus";
import { CapyEmptyState, CapyListSkeleton, CapyTextButton } from "../capy/CapyListKit";
import { PullRequestGlyph } from "./pullRequestIcons";

const queryGraphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function shortQuery(query: string): string {
  if (query.length <= 48) return query;
  // Cut between grapheme clusters so a flag or joined emoji is never left half drawn.
  let shown = "";
  for (const { segment } of queryGraphemes.segment(query)) {
    if (shown.length + segment.length > 48) break;
    shown += segment;
  }
  return `${shown.trimEnd()}…`;
}

const EMPTY_ICON = <PullRequestGlyph.pullRequest aria-hidden className="size-4" />;

export function PullRequestListEmptyState({
  query,
  filtered,
  searching,
  hasProjects,
  canLoadMore,
  loadingMore,
  refreshing,
  onClearQuery,
  onClearFilters,
  onLoadMore,
  onRefresh,
}: {
  query: string;
  filtered: boolean;
  searching: boolean;
  hasProjects: boolean;
  canLoadMore: boolean;
  loadingMore: boolean;
  refreshing: boolean;
  onClearQuery: () => void;
  onClearFilters?: (() => void) | undefined;
  onLoadMore: () => void;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const shownQuery = shortQuery(query);
  const checkAgain = (
    <CapyTextButton disabled={refreshing} onClick={onRefresh}>
      <RefreshIcon size="sm" refreshing={refreshing} />
      {refreshing ? gt`Checking...` : gt`Check again`}
    </CapyTextButton>
  );
  if (!hasProjects) {
    return (
      <CapyEmptyState
        icon={EMPTY_ICON}
        title={<T>No projects in this workspace</T>}
        description={<T>Add a project, and the pull requests from its repository appear here.</T>}
      >
        <CapyTextButton onClick={() => openCommandPalette({ open: "add-project" })}>
          <PlusIcon aria-hidden className="size-3.5" />
          <T>Add project</T>
        </CapyTextButton>
      </CapyEmptyState>
    );
  }

  if (searching) {
    return (
      <CapyListSkeleton
        rows={5}
        caption={gt`Searching every host for “${{ query: shownQuery }}”`}
      />
    );
  }

  if (query.length > 0) {
    return (
      <CapyEmptyState
        icon={<SearchIcon aria-hidden className="size-4" />}
        title={
          <T>
            Nothing matches “<Var>{shownQuery}</Var>”
          </T>
        }
        description={
          <T>
            The hosts were searched for it. Try fewer words, or search by number, author or branch.
          </T>
        }
      >
        <CapyTextButton onClick={onClearQuery}>
          <SearchIcon aria-hidden className="size-3.5" />
          <T>Clear search</T>
        </CapyTextButton>
        {checkAgain}
      </CapyEmptyState>
    );
  }

  return (
    <CapyEmptyState
      icon={EMPTY_ICON}
      title={filtered ? gt`Nothing under these filters` : gt`No pull requests`}
      description={
        filtered
          ? gt`Widen the state, involvement or project filter to see more.`
          : gt`Pull requests from every project in this workspace appear here.`
      }
    >
      {filtered && onClearFilters ? (
        <CapyTextButton onClick={onClearFilters}>
          <T>Clear filters</T>
        </CapyTextButton>
      ) : null}
      {canLoadMore ? (
        <CapyTextButton disabled={loadingMore} onClick={onLoadMore}>
          {loadingMore ? gt`Loading...` : gt`Load more pull requests`}
        </CapyTextButton>
      ) : null}
      {checkAgain}
    </CapyEmptyState>
  );
}
