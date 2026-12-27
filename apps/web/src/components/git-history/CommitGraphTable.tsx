import type {
  GitHistoryCommit,
  GitHistoryMutationAction,
  GitHistoryMutationResult,
  GitHistoryRef,
  GitHistoryRepository,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useClientSettings } from "~/hooks/useSettings";
import { gitHistory } from "~/state/gitHistory";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import type { GitDialogRequest } from "./BranchActionDialogs";
import {
  COMMIT_ROW_HEIGHT,
  CommitContextMenu,
  CommitGraphRow,
  type CommitContextState,
} from "./CommitGraphRow";
import { historyGraph } from "./graph";
import { HistoryNotice } from "./HistoryControls";
import { buildLogQueryFilters, type LogFilters, type LogPresentationSettings } from "./LogToolbar";
import type { HistoryTarget } from "./windows";

const VIRTUAL_THRESHOLD = 160;
const VIRTUAL_OVERSCAN = 18;

function resolveLogTips(repository: GitHistoryRepository, selectedBranch: string): string[] {
  if (selectedBranch === "HEAD") return repository.head ? [repository.head] : [];
  if (selectedBranch) {
    return repository.refs.filter((ref) => ref.name === selectedBranch).map((ref) => ref.sha);
  }
  return [
    ...new Set([
      ...repository.refs.map((ref) => ref.sha),
      ...(repository.head ? [repository.head] : []),
    ]),
  ];
}

function mergeCommitPages(
  pages: ReadonlyMap<number, readonly GitHistoryCommit[]>,
): GitHistoryCommit[] {
  const seen = new Set<string>();
  const result: GitHistoryCommit[] = [];
  for (const offset of [...pages.keys()].toSorted((a, b) => a - b)) {
    for (const commit of pages.get(offset) ?? []) {
      if (seen.has(commit.sha)) continue;
      seen.add(commit.sha);
      result.push(commit);
    }
  }
  return result;
}

function groupRefsBySha(repository: GitHistoryRepository): Map<string, GitHistoryRef[]> {
  const map = new Map<string, GitHistoryRef[]>();
  for (const ref of repository.refs) {
    const list = map.get(ref.sha) ?? [];
    list.push(ref);
    map.set(ref.sha, list);
  }
  return map;
}

function useAccumulatedCommitPages(
  target: HistoryTarget,
  repository: GitHistoryRepository,
  selectedBranch: string,
  filters: LogFilters,
) {
  const queryScopeKey = JSON.stringify([
    target.environmentId,
    target.cwd,
    selectedBranch,
    filters,
    repository.head,
    repository.refs,
  ]);
  const [pageState, setPageState] = useState<{
    scope: string;
    offset: number;
    pages: ReadonlyMap<number, readonly GitHistoryCommit[]>;
  }>({ scope: queryScopeKey, offset: 0, pages: new Map() });

  const activeOffset = pageState.scope === queryScopeKey ? pageState.offset : 0;
  const logQuery = useEnvironmentQuery(
    gitHistory.log({
      environmentId: target.environmentId,
      input: {
        cwd: target.cwd,
        tips: resolveLogTips(repository, selectedBranch),
        offset: activeOffset,
        ...buildLogQueryFilters(filters),
      },
    }),
  );

  const accumulatedPages =
    pageState.scope === queryScopeKey
      ? new Map(pageState.pages)
      : new Map<number, readonly GitHistoryCommit[]>();
  if (logQuery.data) accumulatedPages.set(activeOffset, logQuery.data.commits);

  const commits = mergeCommitPages(accumulatedPages);
  const nextOffset = logQuery.data?.nextOffset ?? null;
  const requestNextPage = () => {
    if (nextOffset === null || logQuery.isPending) return;
    setPageState({ scope: queryScopeKey, offset: nextOffset, pages: accumulatedPages });
  };

  return { commits, logQuery, nextOffset, requestNextPage };
}

interface CommitGraphTableProps {
  readonly target: HistoryTarget;
  readonly repository: GitHistoryRepository;
  readonly selectedBranch: string;
  readonly filters: LogFilters;
  readonly selectedSha: string | null;
  readonly selectedFullMessage: string | null;
  readonly onSelectCommit: (sha: string) => void;
  readonly onCompareWithLocal: (sha: string) => void;
  readonly presentation: LogPresentationSettings;
  readonly canMutate: boolean;
  readonly mutationPending: boolean;
  readonly runMutation: (
    action: GitHistoryMutationAction,
    options?: { readonly silentError?: boolean; readonly successMessage?: string },
  ) => Promise<GitHistoryMutationResult | null>;
  readonly onOpenDialog: (request: GitDialogRequest) => void;
}

export function CommitGraphTable(props: CommitGraphTableProps) {
  const gt = useGT();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const [contextMenu, setContextMenu] = useState<CommitContextState | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const { commits, logQuery, nextOffset, requestNextPage } = useAccumulatedCommitPages(
    props.target,
    props.repository,
    props.selectedBranch,
    props.filters,
  );
  const graph = historyGraph(commits);
  const refsBySha = groupRefsBySha(props.repository);

  const selectIndexAndReveal = (nextIndex: number) => {
    const clamped = Math.max(0, Math.min(commits.length - 1, nextIndex));
    props.onSelectCommit(commits[clamped]!.sha);
    const el = scrollRef.current;
    if (!el) return;
    const rowTop = clamped * COMMIT_ROW_HEIGHT;
    const rowBottom = rowTop + COMMIT_ROW_HEIGHT;
    if (rowTop < el.scrollTop) {
      el.scrollTop = rowTop;
    } else if (rowBottom > el.scrollTop + el.clientHeight) {
      el.scrollTop = rowBottom - el.clientHeight;
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (commits.length === 0) return;
    const idx = commits.findIndex((item) => item.sha === props.selectedSha);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      selectIndexAndReveal(idx < 0 ? 0 : idx + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      selectIndexAndReveal(idx <= 0 ? 0 : idx - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectIndexAndReveal(0);
    } else if (event.key === "End") {
      event.preventDefault();
      selectIndexAndReveal(commits.length - 1);
    }
  };

  const shouldVirtualize = commits.length > VIRTUAL_THRESHOLD;
  const startIndex = shouldVirtualize
    ? Math.max(0, Math.floor(scrollTop / COMMIT_ROW_HEIGHT) - VIRTUAL_OVERSCAN)
    : 0;
  const endIndex = shouldVirtualize
    ? Math.min(
        commits.length,
        Math.ceil((scrollTop + viewportHeight) / COMMIT_ROW_HEIGHT) + VIRTUAL_OVERSCAN,
      )
    : commits.length;

  return (
    <section
      aria-label={gt("Commits")}
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
    >
      {logQuery.error ? <HistoryNotice message={logQuery.error} retry={logQuery.refresh} /> : null}
      <div
        ref={scrollRef}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onScroll={(event) => {
          const el = event.currentTarget;
          setScrollTop(el.scrollTop);
          setViewportHeight(el.clientHeight || 600);
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 280) requestNextPage();
        }}
        aria-busy={logQuery.isPending}
        className="min-h-0 flex-1 overflow-auto focus-visible:outline-none"
      >
        {shouldVirtualize && startIndex > 0 ? (
          <div style={{ height: `${startIndex * COMMIT_ROW_HEIGHT}px` }} aria-hidden />
        ) : null}

        {commits.slice(startIndex, endIndex).map((commit, offset) => {
          const index = startIndex + offset;
          return (
            <CommitGraphRow
              key={commit.sha}
              commit={commit}
              graph={graph[index]!}
              refs={refsBySha.get(commit.sha) ?? []}
              isHead={props.repository.head === commit.sha}
              currentBranch={props.repository.branch}
              selected={props.selectedSha === commit.sha}
              presentation={props.presentation}
              timestampFormat={timestampFormat}
              onSelect={props.onSelectCommit}
              onContextMenu={(x, y) => setContextMenu({ commit, x, y })}
            />
          );
        })}

        {shouldVirtualize && endIndex < commits.length ? (
          <div
            style={{ height: `${(commits.length - endIndex) * COMMIT_ROW_HEIGHT}px` }}
            aria-hidden
          />
        ) : null}

        <CommitListFooter
          commitsCount={commits.length}
          isPending={logQuery.isPending}
          hasError={Boolean(logQuery.error)}
          isEmptyRepo={props.repository.head === null && props.repository.refs.length === 0}
          nextOffset={nextOffset}
          onLoadMore={requestNextPage}
        />
      </div>

      <CommitContextMenu
        state={contextMenu}
        selectedSha={props.selectedSha}
        selectedFullMessage={props.selectedFullMessage}
        repository={props.repository}
        canMutate={props.canMutate}
        pending={props.mutationPending}
        onClose={() => setContextMenu(null)}
        runMutation={props.runMutation}
        onOpenDialog={props.onOpenDialog}
        onCompareWithLocal={props.onCompareWithLocal}
      />
    </section>
  );
}

function CommitListFooter(props: {
  readonly commitsCount: number;
  readonly isPending: boolean;
  readonly hasError: boolean;
  readonly isEmptyRepo: boolean;
  readonly nextOffset: number | null;
  readonly onLoadMore: () => void;
}) {
  const gt = useGT();
  return (
    <>
      {props.isPending && props.commitsCount === 0 ? (
        <HistoryNotice message={gt("Loading commits…")} />
      ) : null}
      {!props.isPending && !props.hasError && props.commitsCount === 0 ? (
        <HistoryNotice
          message={
            props.isEmptyRepo
              ? gt("This repository has no commits yet.")
              : gt("No commits match these filters.")
          }
        />
      ) : null}
      {props.nextOffset !== null ? (
        <div className="flex items-center justify-center border-t py-2">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={props.isPending}
            onClick={props.onLoadMore}
          >
            {props.isPending ? gt("Loading more commits…") : gt("Load more commits")}
          </Button>
        </div>
      ) : null}
    </>
  );
}
