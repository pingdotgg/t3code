import { useAtom, useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProjectEntry,
  ProjectListEntriesResult,
  ReviewDiffFileStat,
  VcsStatusResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  FileCodeIcon,
  FolderIcon,
  FolderOpenIcon,
  LoaderCircleIcon,
  SearchIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { useDebouncedValue } from "~/state/queries";
import { cn } from "~/lib/utils";
import { tvWorkbenchEntries } from "~/state/projects";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "~/state/query";
import { revisionedQuery } from "~/state/revisionedQuery";
import { TV_FIELD, TV_GLASS, TV_MUTED, TvButton } from "./TvControls";

export type TvCheckoutTarget = { environmentId: EnvironmentId; cwd: string };
export type TvWorkingTreeFiles = VcsStatusResult["workingTree"]["files"];

const ENTRY_PAGE_SIZE = 80;
const WORKBENCH_IDLE_TTL = 5 * 60_000;

export function tvWorkbenchKey({ environmentId, cwd }: TvCheckoutTarget) {
  return JSON.stringify([environmentId, cwd]);
}

export const tvWorkbenchRevision = Atom.family((_key: string) =>
  Atom.make<string | null>(null).pipe(Atom.setIdleTTL(WORKBENCH_IDLE_TTL)),
);

export const tvWorkbenchTreeState = Atom.family((_key: string) =>
  Atom.make({ expanded: new Set<string>(), offset: 0 }).pipe(Atom.setIdleTTL(WORKBENCH_IDLE_TTL)),
);

function listingState(listing: AsyncResult.AsyncResult<ProjectListEntriesResult, unknown>) {
  return {
    data: Option.getOrNull(AsyncResult.value(listing)),
    cause: listing._tag === "Failure" ? listing.cause : null,
    pending: listing.waiting,
  };
}

type TreeRow = {
  entry: ProjectEntry;
  depth: number;
  children: ReturnType<typeof listingState> | null;
};

const treePage = Atom.family((key: string) => {
  const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
  return Atom.make((get) => {
    const revision = get(tvWorkbenchRevision(key));
    const { expanded, offset } = get(tvWorkbenchTreeState(key));
    const directory = (directoryPath: string) =>
      listingState(
        get(
          revisionedQuery(
            tvWorkbenchEntries.listEntries({ environmentId, input: { cwd, directoryPath } }),
            revision,
          ),
        ),
      );
    const root = directory("");
    const rows: TreeRow[] = [];
    let seen = 0;
    function visit(entries: readonly ProjectEntry[], depth: number) {
      for (const entry of entries) {
        if (rows.length > ENTRY_PAGE_SIZE) return;
        const children =
          entry.kind === "directory" && expanded.has(entry.path) ? directory(entry.path) : null;
        if (seen++ >= offset) rows.push({ entry, depth, children });
        if (children?.data) visit(children.data.entries, depth + 1);
      }
    }
    if (root.data) visit(root.data.entries, 0);
    return { root, rows: rows.slice(0, ENTRY_PAGE_SIZE), more: rows.length > ENTRY_PAGE_SIZE };
  }).pipe(Atom.setIdleTTL(WORKBENCH_IDLE_TTL));
});

export function tvFileName(path: string) {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function TvWorkbenchExplorer({
  target,
  revision,
  changes,
  changeByPath,
  active,
  onOpen,
}: {
  target: TvCheckoutTarget;
  revision: string | null;
  changes: TvWorkingTreeFiles;
  changeByPath: ReadonlyMap<string, ReviewDiffFileStat>;
  active: string | null;
  onOpen: (path: string, mode: "code" | "diff") => void;
}) {
  const gt = useGT();
  const { environmentId, cwd } = target;
  const [filter, setFilter] = useState<"tree" | "changes">("tree");
  const [search, setSearch] = useState("");
  const term = useDebouncedValue(search.trim(), 250);
  const treeKey = tvWorkbenchKey(target);
  const results = useEnvironmentQuery(
    filter === "tree" && term
      ? revisionedQuery(
          tvWorkbenchEntries.searchEntries({
            environmentId,
            input: { cwd, query: term, kind: "file", limit: 40 },
          }),
          revision,
        )
      : null,
  );
  const matchingTerm = term.toLowerCase();
  const filteredChanges =
    filter !== "changes" || !matchingTerm
      ? changes
      : changes.filter((file) => file.path.toLowerCase().includes(matchingTerm));

  return (
    <aside
      className={`${TV_GLASS} flex min-h-0 min-w-0 flex-1 flex-col gap-2 p-2`}
      aria-label={gt("File explorer")}
    >
      <h2 className="flex items-center gap-2 px-1 text-tv-small font-semibold text-(--silk-violet)">
        <FolderOpenIcon className="size-4" aria-hidden="true" /> <T>File explorer</T>
      </h2>
      <label className="relative flex items-center">
        <SearchIcon
          className="pointer-events-none absolute start-2.5 size-4 text-(--silk-violet)"
          aria-hidden="true"
        />
        <input
          type="search"
          className={cn(TV_FIELD, "min-h-9 w-full ps-8 text-tv-small")}
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
          maxLength={256}
          placeholder={gt("Search files")}
          aria-label={gt("Search files")}
        />
      </label>
      <div className="flex flex-wrap gap-1" role="group" aria-label={gt("Explorer view")}>
        <TvButton compact aria-pressed={filter === "tree"} onClick={() => setFilter("tree")}>
          <T>File tree</T>
        </TvButton>
        <TvButton compact aria-pressed={filter === "changes"} onClick={() => setFilter("changes")}>
          {gt("Changes ({count})", { count: changes.length })}
        </TvButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-1">
        {filter === "changes" ? (
          filteredChanges.length ? (
            <TvWorkbenchChangeList
              key={term}
              changes={filteredChanges}
              active={active}
              changeByPath={changeByPath}
              onOpen={(path) => onOpen(path, "diff")}
            />
          ) : (
            <p className={`p-2 text-tv-small ${TV_MUTED}`}>
              <T>No matching changes.</T>
            </p>
          )
        ) : term ? (
          results.error ? (
            <p role="alert" className="p-2 text-tv-small">
              {results.error}
            </p>
          ) : results.isPending && !results.data ? (
            <p role="status" className="p-2 text-tv-small">
              <T>Searching files…</T>
            </p>
          ) : (
            <>
              {results.data?.entries.length ? (
                <ul className="grid gap-1">
                  {results.data.entries.map((entry) => (
                    <li key={entry.path} className="min-w-0">
                      <TvWorkbenchFileRow
                        path={entry.path}
                        label={entry.path}
                        active={active}
                        onOpen={() => onOpen(entry.path, "code")}
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={`p-2 text-tv-small ${TV_MUTED}`}>
                  <T>No matching files.</T>
                </p>
              )}
              {results.data?.truncated ? (
                <p className={`p-2 text-tv-small ${TV_MUTED}`}>
                  <T>More results are available. Refine your search.</T>
                </p>
              ) : null}
            </>
          )
        ) : (
          <TvWorkbenchTree
            treeKey={treeKey}
            active={active}
            onOpen={(path) => onOpen(path, "code")}
          />
        )}
      </div>
    </aside>
  );
}

function TvWorkbenchTree({
  treeKey,
  active,
  onOpen,
}: {
  treeKey: string;
  active: string | null;
  onOpen: (path: string) => void;
}) {
  const gt = useGT();
  const [state, setState] = useAtom(tvWorkbenchTreeState(treeKey));
  const { root, rows, more } = useAtomValue(treePage(treeKey));

  function toggle(path: string, index: number) {
    const expanded = new Set(state.expanded);
    if (expanded.delete(path)) setState({ ...state, expanded });
    else {
      expanded.add(path);
      setState({
        expanded,
        offset: index === ENTRY_PAGE_SIZE - 1 ? state.offset + index : state.offset,
      });
    }
  }

  return (
    <>
      {!root.data || root.cause || root.data.entries.length === 0 || root.data.truncated ? (
        <TvDirectoryStatus listing={root} />
      ) : null}
      <TvWorkbenchEntryPager
        previous={
          state.offset > 0
            ? () => setState({ ...state, offset: Math.max(0, state.offset - ENTRY_PAGE_SIZE) })
            : null
        }
        next={more ? () => setState({ ...state, offset: state.offset + ENTRY_PAGE_SIZE }) : null}
      >
        {rows.map(({ entry, depth, children }, index) => (
          <li
            key={entry.path}
            className="min-w-0"
            style={{ paddingInlineStart: Math.min(depth, 12) * 10 }}
          >
            {entry.kind === "directory" ? (
              <>
                <TvButton
                  compact
                  className="w-full justify-start"
                  title={entry.path}
                  aria-expanded={children !== null}
                  aria-busy={children?.pending && !children.data}
                  onClick={() => toggle(entry.path, index)}
                >
                  <ChevronRightIcon
                    className={cn("size-3 shrink-0", children && "rotate-90")}
                    aria-hidden="true"
                  />
                  <FolderIcon className="size-4 shrink-0 text-(--silk-violet)" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-start">
                    {tvFileName(entry.path)}
                  </span>
                  {children?.pending && !children.data ? (
                    <span role="status" className={TV_MUTED} aria-label={gt("Loading…")}>
                      <LoaderCircleIcon className="size-3" aria-hidden="true" />
                    </span>
                  ) : null}
                </TvButton>
                {children && !children.pending ? <TvDirectoryStatus listing={children} /> : null}
              </>
            ) : (
              <TvWorkbenchFileRow
                path={entry.path}
                label={tvFileName(entry.path)}
                active={active}
                onOpen={() => onOpen(entry.path)}
              />
            )}
          </li>
        ))}
      </TvWorkbenchEntryPager>
    </>
  );
}

function TvDirectoryStatus({ listing }: { listing: ReturnType<typeof listingState> }) {
  const m = useMessages();
  if (listing.cause)
    return (
      <p role="alert" className="p-2 text-tv-small">
        {formatEnvironmentQueryError(listing.cause, m)}
      </p>
    );
  if (listing.pending && !listing.data)
    return (
      <p role="status" className="p-2 text-tv-small">
        <T>Loading files…</T>
      </p>
    );
  if (listing.data?.truncated)
    return (
      <p className={`p-2 text-tv-small ${TV_MUTED}`}>
        <T>This folder has more entries. Search to find a file.</T>
      </p>
    );
  if (listing.data?.entries.length === 0)
    return (
      <p className={`p-2 text-tv-small ${TV_MUTED}`}>
        <T>No files in this folder.</T>
      </p>
    );
  return null;
}

function TvWorkbenchEntryPager({
  children,
  previous,
  next,
}: {
  children: ReactNode;
  previous: (() => void) | null;
  next: (() => void) | null;
}) {
  const gt = useGT();
  const pageStart = useRef<HTMLDivElement>(null);
  function turnPage(turn: () => void) {
    turn();
    pageStart.current?.focus({ preventScroll: true });
    pageStart.current?.scrollIntoView({ block: "start" });
  }
  return (
    <div ref={pageStart} tabIndex={-1} className="grid gap-1">
      {previous ? (
        <TvButton compact onClick={() => turnPage(previous)}>
          {gt("Show previous {count} entries", { count: ENTRY_PAGE_SIZE })}
        </TvButton>
      ) : null}
      <ul className="grid gap-1">{children}</ul>
      {next ? (
        <TvButton compact onClick={() => turnPage(next)}>
          {gt("Show {count} more entries", { count: ENTRY_PAGE_SIZE })}
        </TvButton>
      ) : null}
    </div>
  );
}

export function TvWorkbenchChangeList({
  changes,
  active,
  changeByPath,
  onOpen,
}: {
  changes: TvWorkingTreeFiles;
  active: string | null;
  changeByPath?: ReadonlyMap<string, ReviewDiffFileStat>;
  onOpen: (path: string) => void;
}) {
  const [page, setPage] = useState(0);
  const start =
    Math.min(page, Math.max(0, Math.ceil(changes.length / ENTRY_PAGE_SIZE) - 1)) * ENTRY_PAGE_SIZE;
  return (
    <TvWorkbenchEntryPager
      previous={start > 0 ? () => setPage(start / ENTRY_PAGE_SIZE - 1) : null}
      next={
        start + ENTRY_PAGE_SIZE < changes.length ? () => setPage(start / ENTRY_PAGE_SIZE + 1) : null
      }
    >
      {changes.slice(start, start + ENTRY_PAGE_SIZE).map((entry) => (
        <li key={entry.path} className="min-w-0">
          <TvWorkbenchFileRow
            path={entry.path}
            label={entry.path}
            active={active}
            change={changeByPath?.get(entry.path)}
            counts={entry}
            onOpen={() => onOpen(entry.path)}
          />
        </li>
      ))}
    </TvWorkbenchEntryPager>
  );
}

function TvWorkbenchFileRow({
  path,
  label,
  active,
  change,
  counts,
  onOpen,
}: {
  path: string;
  label: string;
  active: string | null;
  change?: ReviewDiffFileStat | undefined;
  counts?: TvWorkingTreeFiles[number];
  onOpen: () => void;
}) {
  const kind = change?.changeType;
  const badge =
    kind === "new"
      ? "A"
      : kind === "deleted"
        ? "D"
        : kind?.startsWith("rename")
          ? "R"
          : kind === "change"
            ? "M"
            : null;
  return (
    <TvButton
      compact
      aria-pressed={active === path}
      title={path}
      className="w-full justify-start text-start"
      onClick={onOpen}
    >
      <FileCodeIcon className="size-4 shrink-0 text-(--silk-violet)" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {badge ? <span className="shrink-0 font-mono text-(--silk-violet)">{badge}</span> : null}
      {counts ? (
        <span className="shrink-0 font-mono text-xs tabular-nums">
          <span className="text-diff-addition">+{counts.insertions}</span>{" "}
          <span className="text-diff-deletion">−{counts.deletions}</span>
        </span>
      ) : null}
    </TvButton>
  );
}
