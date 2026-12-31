import { graphemePrefix } from "@t3tools/shared/graphemes";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { part, plural, T, useGT, Var } from "gt-react";
import { PlusIcon, SearchIcon } from "lucide-react";

import { openCommandPalette } from "../../commandPaletteBus";
import { Button } from "../ui/button";
import { PullRequestListGhost } from "./PullRequestGhosts";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";

function shortQuery(query: string): string {
  return query.length <= 48 ? query : `${graphemePrefix(query, 48).trimEnd()}…`;
}

function BranchMark({ joined }: { joined: boolean }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 120 72"
      className="h-20 w-32 text-muted-foreground/60"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M10 58h100" className="text-muted-foreground/30" stroke="currentColor" />
      <circle cx="10" cy="58" r="5" fill="currentColor" fillOpacity={0.25} />
      <circle cx="110" cy="58" r="5" fill="currentColor" fillOpacity={0.25} />
      {joined ? (
        <path d="M30 58c0-18 8-26 24-26h12c16 0 24 8 24 26" />
      ) : (
        <>
          <path d="M30 58c0-18 8-26 24-26h4" />
          <path
            d="M90 58c0-18-8-26-24-26h-4"
            strokeDasharray="2 7"
            className="text-muted-foreground/50"
          />
        </>
      )}
      <circle
        cx="60"
        cy="32"
        r={joined ? 5 : 4}
        fill={joined ? "currentColor" : "none"}
        fillOpacity={0.25}
        className={joined ? undefined : "text-muted-foreground/45"}
      />
    </svg>
  );
}

export function PullRequestListEmptyState({
  query,
  filtered,
  searching,
  listErrors,
  hasProjects,
  canLoadMore,
  loadingMore,
  refreshing,
  onClearQuery,
  onLoadMore,
  onRefresh,
}: {
  query: string;
  filtered: boolean;
  searching: boolean;
  listErrors: ReadonlyArray<{ readonly message: string }>;
  hasProjects: boolean;
  canLoadMore: boolean;
  loadingMore: boolean;
  refreshing: boolean;
  onClearQuery: () => void;
  onLoadMore: () => void;
  onRefresh: () => void;
}) {
  const gt = useGT();
  const shownQuery = shortQuery(query);
  const loadMoreButton = canLoadMore ? (
    <Button size="sm" variant="outline" disabled={loadingMore} onClick={onLoadMore}>
      {loadingMore ? gt`Loading...` : gt`Load more pull requests`}
    </Button>
  ) : null;
  if (!hasProjects) {
    return (
      <Empty>
        <BranchMark joined={false} />
        <EmptyHeader>
          <EmptyTitle>
            <T>No projects in this workspace</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Add a project, and the pull requests from its repository appear here.</T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" onClick={() => openCommandPalette({ open: "add-project" })}>
            <PlusIcon className="size-3.5" />
            <T>Add project</T>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  if (searching) {
    return (
      <PullRequestListGhost
        rows={5}
        caption={gt`Searching every host for “${{ query: shownQuery }}”`}
        reserveGlyphSlot
      />
    );
  }

  const listError = listErrors[0];
  const otherErrorCount = listErrors.length - 1;
  const errorDetail =
    listError === undefined || otherErrorCount === 0
      ? listError?.message
      : gt`${{ error: listError.message }} ${plural(
          { count: otherErrorCount },
          {
            one: part`${{ count: otherErrorCount }} more project could not be searched.`,
            other: part`${{ count: otherErrorCount }} more projects could not be searched.`,
          },
        )}`;

  if (query.length > 0) {
    return (
      <Empty>
        <BranchMark joined={false} />
        <EmptyHeader>
          <EmptyTitle>
            {listError ? (
              <T>
                Could not finish searching for “<Var>{shownQuery}</Var>”
              </T>
            ) : (
              <T>
                Nothing matches “<Var>{shownQuery}</Var>”
              </T>
            )}
          </EmptyTitle>
          <EmptyDescription>
            {listError === undefined ? (
              canLoadMore ? (
                <T>
                  Nothing loaded so far matches it. Load more pull requests to search older ones, or
                  try fewer words.
                </T>
              ) : (
                <T>
                  The hosts were searched for it. Try fewer words, or search by number, author or
                  branch.
                </T>
              )
            ) : (
              errorDetail
            )}
          </EmptyDescription>
        </EmptyHeader>
        <div className="flex flex-wrap justify-center gap-2">
          {loadMoreButton}
          <Button size="sm" variant="outline" onClick={onClearQuery}>
            <SearchIcon className="size-3.5" />
            <T>Clear search</T>
          </Button>
          <Button size="sm" variant="outline" disabled={refreshing} onClick={onRefresh}>
            <RefreshIcon size="sm" refreshing={refreshing} />
            {refreshing ? gt`Checking...` : gt`Check again`}
          </Button>
        </div>
      </Empty>
    );
  }

  return (
    <Empty>
      <BranchMark joined={false} />
      <EmptyHeader>
        <EmptyTitle>
          {listError
            ? gt`Could not load pull requests`
            : filtered
              ? gt`Nothing under these filters`
              : gt`No pull requests`}
        </EmptyTitle>
        <EmptyDescription>
          {errorDetail ??
            (filtered
              ? gt`Widen the state, involvement or project filter to see more.`
              : gt`Pull requests from every project in this workspace appear here.`)}
        </EmptyDescription>
      </EmptyHeader>
      <div className="flex flex-wrap justify-center gap-2">
        {loadMoreButton}
        <Button size="sm" variant="outline" disabled={refreshing} onClick={onRefresh}>
          <RefreshIcon size="sm" refreshing={refreshing} />
          {refreshing ? gt`Checking...` : gt`Check again`}
        </Button>
      </div>
    </Empty>
  );
}
