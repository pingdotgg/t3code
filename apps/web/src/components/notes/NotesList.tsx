import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  threadIssueKeyOf,
  type EnvironmentId,
  type IssueListInput,
  type IssueState,
  type ThreadIssueKey,
} from "@t3tools/contracts";
import {
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  ImageIcon,
  MessageSquareIcon,
} from "lucide-react";
import { useGT } from "gt-react";
import { memo } from "react";

import { encodeNoteDragPayload } from "~/components/chat/composerMentionDrag";
import { issueListTargets } from "~/components/issue/issuesSearch.logic";
import { issueStatePresentation } from "~/components/issue/issuePresentation";
import { NOTES_TRACKER } from "~/components/issue/noteCapture.logic";
import { noteChipRefFromEntry } from "~/components/issue/noteSelection.logic";
import { PullRequestSearchInput } from "~/components/pullRequest/PullRequestListFilters";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { NOTE_DRAG_MIME } from "~/lib/noteContext";
import { cn } from "~/lib/utils";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";
import { useQuietThreadShells } from "~/state/entities";
import { useEnvironments, useIssuesSupported } from "~/state/environments";
import { useIssueList } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";

import { groupNotesByDay, type NoteDay } from "./noteGrouping.logic";
import {
  NotesEmptyState,
  NotesErrorState,
  NotesListSkeleton,
  NotesNoMatchState,
  NotesStaleNotice,
  NotesUnavailableState,
} from "./NotesListStates";
import { isSelectedNote, type NotesSearch } from "./notesSearch.logic";

/** Paging is out of scope: each environment lists its newest notes up to this many. */
const NOTES_LIST_LIMIT = 200;

export function useNotesListing(q: string | undefined) {
  const { environments } = useEnvironments();
  const issuesSupported = useIssuesSupported();
  const capable = environments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.issues === true,
  );
  const debounced = useDebouncedValue(q ?? "", 300);
  // Clearing the search shows the whole list at once instead of after the debounce.
  const query = q ? debounced : "";
  const input: IssueListInput = {
    state: "all",
    host: NOTES_TRACKER,
    sort: "created",
    limit: NOTES_LIST_LIMIT,
    ...(query ? { query } : {}),
  };
  const targets = issuesSupported
    ? issueListTargets(
        capable.map((environment) => environment.environmentId),
        [],
        undefined,
        input,
      )
    : [];
  const list = useIssueList(targets);
  useLiveRefresh(
    () => {
      if (!list.isPending) list.reload();
    },
    { key: JSON.stringify(targets) },
  );
  const rows: ReadonlyArray<EnvironmentIssueEntry> = list.answers.flatMap(
    ([environmentId, answer]) =>
      answer.entries
        .filter((entry) => entry.tracker === NOTES_TRACKER)
        .map((entry) => ({ ...entry, environmentId })),
  );
  const folderErrors = list.answers.flatMap(([environmentId, answer]) =>
    answer.errors.map((error) => ({ ...error, environmentId })),
  );
  return {
    available: targets.length > 0,
    rows,
    folderErrors,
    answered: list.answers.length > 0,
    error: list.error,
    isPending: list.isPending,
    query,
    firstEnvironmentId: capable[0]?.environmentId ?? null,
    // `retry` only rereads listings that failed; a folder the server could not read still answered.
    retry: () => (list.error === null ? list.refresh() : list.retry()),
  };
}

export type NotesListing = ReturnType<typeof useNotesListing>;

function linkKey(environmentId: EnvironmentId, key: ThreadIssueKey) {
  return `${environmentId}\u0000${threadIssueKeyOf(key)}`;
}

// Per note, the most recently updated thread linked to it that is not archived or deleted.
function linkedThreadTitles(shells: ReadonlyArray<EnvironmentThreadShell>) {
  const latest = new Map<string, { readonly title: string; readonly updatedAt: number }>();
  for (const shell of shells) {
    if (shell.archivedAt !== null || shell.deletedAt !== null) continue;
    const updatedAt = Date.parse(shell.updatedAt);
    for (const link of shell.issues ?? []) {
      if (link.tracker !== NOTES_TRACKER) continue;
      const key = linkKey(shell.environmentId, link);
      const current = latest.get(key);
      if (current === undefined || updatedAt > current.updatedAt) {
        latest.set(key, { title: shell.title, updatedAt });
      }
    }
  }
  return latest;
}

function useDayLabel(now: Date) {
  const gt = useGT();
  return (day: NoteDay) => {
    if (day.kind === "today") return gt("Today", { $context: "day header in the notes list" });
    if (day.kind === "yesterday") {
      return gt("Yesterday", { $context: "day header in the notes list" });
    }
    const sameYear = day.date.slice(0, 4) === String(now.getFullYear());
    // The host's regional locale, as `timestampFormat.ts` uses for every other date.
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
      ...(sameYear ? {} : { year: "numeric" }),
      timeZone: "UTC",
    }).format(new Date(`${day.date}T00:00:00Z`));
  };
}

const GitHubMark = getSourceControlPresentationForKind("github").Icon;

function NoteStateGlyph({ state }: { readonly state: IssueState }) {
  const inProgress = state.category === "open" && state.name !== "Open";
  const Icon =
    state.category === "closed" ? CircleCheckIcon : inProgress ? CircleDotIcon : CircleIcon;
  return (
    <Icon
      role="img"
      aria-label={state.name}
      className={cn(
        "mt-0.5 size-4 shrink-0",
        inProgress || state.category === "closed"
          ? issueStatePresentation(state).toneClassName
          : "text-muted-foreground",
      )}
    />
  );
}

const NotesListRow = memo(function NotesListRow({
  note,
  selected,
  threadTitle,
  onSelect,
}: {
  readonly note: EnvironmentIssueEntry;
  readonly selected: boolean;
  readonly threadTitle: string | undefined;
  readonly onSelect: (note: EnvironmentIssueEntry) => void;
}) {
  const gt = useGT();
  const chip = noteChipRefFromEntry(note);
  const images = note.attachmentCount ?? 0;
  return (
    <button
      type="button"
      aria-current={selected ? "true" : undefined}
      draggable={chip !== null}
      onDragStart={(event) => {
        if (chip === null) return;
        event.dataTransfer.effectAllowed = "copy";
        event.dataTransfer.setData(NOTE_DRAG_MIME, encodeNoteDragPayload(chip));
      }}
      onClick={() => onSelect(note)}
      className={cn(
        "flex w-full min-w-0 items-start gap-2.5 rounded-md px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-accent/60",
      )}
    >
      <NoteStateGlyph state={note.state} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm">{note.title}</span>
        {images > 0 || threadTitle !== undefined ? (
          <span
            data-slot="note-row-meta"
            className="flex min-w-0 items-center gap-3 text-xs text-muted-foreground"
          >
            {images > 0 ? (
              <span className="inline-flex shrink-0 items-center gap-1">
                <ImageIcon aria-hidden className="size-3" />
                {gt("{count, plural, one {{count} image} other {{count} images}}", {
                  count: images,
                })}
              </span>
            ) : null}
            {threadTitle !== undefined ? (
              <span className="inline-flex min-w-0 items-center gap-1">
                <MessageSquareIcon aria-hidden className="size-3 shrink-0" />
                <span className="truncate">{gt("In thread: {title}", { title: threadTitle })}</span>
              </span>
            ) : null}
          </span>
        ) : null}
      </span>
    </button>
  );
});

function NotesGroupedList({
  rows,
  search,
  now,
  onSelect,
}: {
  readonly rows: ReadonlyArray<EnvironmentIssueEntry>;
  readonly search: NotesSearch;
  readonly now: Date;
  readonly onSelect: (note: EnvironmentIssueEntry) => void;
}) {
  const gt = useGT();
  const dayLabel = useDayLabel(now);
  const threads = linkedThreadTitles(useQuietThreadShells());
  return (
    <div className="flex flex-col gap-2 pb-4">
      {groupNotesByDay(rows, { now }).map((group) => {
        const label = dayLabel(group.day);
        return (
          <section key={group.day.date} aria-label={label} className="flex flex-col">
            <h2 className="sticky top-0 z-10 bg-background px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">
              {label}
            </h2>
            {group.open.map(({ repository, rows: repositoryRows }) => {
              const name = repository ?? gt("No repository");
              return (
                <div
                  key={repository ?? ""}
                  role="group"
                  aria-label={name}
                  className="flex flex-col gap-0.5 px-2"
                >
                  <h3 className="flex min-w-0 items-center gap-1.5 px-2 pt-2 pb-1 text-xs text-muted-foreground">
                    {repository === null ? null : (
                      <span aria-hidden className="inline-flex shrink-0">
                        <GitHubMark className="size-3.5" />
                      </span>
                    )}
                    <span className="min-w-0 truncate">{name}</span>
                    <span className="shrink-0 tabular-nums text-muted-foreground/70">
                      {repositoryRows.length}
                    </span>
                  </h3>
                  {repositoryRows.map((note) => (
                    <NotesListRow
                      key={`${note.environmentId}:${note.key}`}
                      note={note}
                      selected={isSelectedNote(search, note)}
                      threadTitle={threads.get(linkKey(note.environmentId, note))?.title}
                      onSelect={onSelect}
                    />
                  ))}
                </div>
              );
            })}
            {group.done.length > 0 ? (
              <p className="px-4 pt-2 text-xs text-muted-foreground">
                {gt("Done · {count}", { count: group.done.length })}
              </p>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

export function NotesList({
  listing,
  search,
  now,
  onQueryChange,
  onSelect,
  onOpenSetting,
}: {
  readonly listing: NotesListing;
  readonly search: NotesSearch;
  readonly now: Date;
  readonly onQueryChange: (q: string | undefined) => void;
  readonly onSelect: (note: EnvironmentIssueEntry) => void;
  readonly onOpenSetting: () => void;
}) {
  const gt = useGT();
  const firstFolderError = listing.folderErrors[0];
  const staleMessage = listing.error ?? firstFolderError?.message ?? null;
  const body = !listing.available ? (
    <NotesUnavailableState />
  ) : !listing.answered && listing.isPending ? (
    <NotesListSkeleton />
  ) : !listing.answered && listing.error !== null ? (
    <NotesErrorState
      message={listing.error}
      environmentId={listing.firstEnvironmentId}
      refreshing={listing.isPending}
      onRetry={listing.retry}
      onOpenSetting={onOpenSetting}
    />
  ) : listing.rows.length === 0 && firstFolderError !== undefined ? (
    <NotesErrorState
      message={firstFolderError.message}
      environmentId={firstFolderError.environmentId}
      refreshing={listing.isPending}
      onRetry={listing.retry}
      onOpenSetting={onOpenSetting}
    />
  ) : listing.rows.length === 0 && listing.query ? (
    <NotesNoMatchState query={listing.query} onClear={() => onQueryChange(undefined)} />
  ) : listing.rows.length === 0 ? (
    <NotesEmptyState environmentId={listing.firstEnvironmentId} onOpenSetting={onOpenSetting} />
  ) : (
    <>
      {staleMessage === null ? null : (
        <NotesStaleNotice
          message={staleMessage}
          refreshing={listing.isPending}
          onRetry={listing.retry}
        />
      )}
      <NotesGroupedList rows={listing.rows} search={search} now={now} onSelect={onSelect} />
    </>
  );
  return (
    <div className="flex min-h-0 flex-col">
      {listing.available ? (
        <div className="shrink-0 px-2 pb-2">
          <PullRequestSearchInput
            value={search.q ?? ""}
            label={gt("Search notes")}
            placeholder={gt("Search notes")}
            busy={
              (search.q ?? "") !== listing.query || (listing.query.length > 0 && listing.isPending)
            }
            onChange={(q) => onQueryChange(q || undefined)}
            onSubmit={(q) => onQueryChange(q || undefined)}
          />
        </div>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
    </div>
  );
}
