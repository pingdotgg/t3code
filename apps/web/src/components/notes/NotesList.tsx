import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentIssueEntry } from "@t3tools/client-runtime/issue-list";
import { issueEntryKey } from "@t3tools/client-runtime/state/issues";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  threadIssueKeyOf,
  type EnvironmentId,
  type IssueListInput,
  type IssueState,
  type ThreadIssueKey,
} from "@t3tools/contracts";
import { groupBy } from "effect/Array";
import { Atom } from "effect/reactivity";
import {
  CircleCheckIcon,
  CircleDotIcon,
  CircleIcon,
  ImageIcon,
  MessageSquareIcon,
} from "lucide-react";
import { msg, useGT } from "gt-react";
import { memo, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";

import { encodeNoteDragPayload } from "~/components/chat/composerMentionDrag";
import { issueListTargets } from "~/components/issue/issuesSearch.logic";
import { issueStatePresentation } from "~/components/issue/issuePresentation";
import {
  NOTES_TRACKER,
  NOTE_TITLE_MAX,
  noteListInput,
  runNoteSave,
  type NoteSaveAttempt,
} from "~/components/issue/noteCapture.logic";
import {
  EMPTY_NOTE_SELECTION,
  NOTE_ACTION_DEADLINE_MS,
  isNoteSelected,
  noteChipRefFromEntry,
  selectedNotes,
  settleWithin,
  startThreadWithNotes,
  toggleNoteSelection,
  type NoteSelection,
} from "~/components/issue/noteSelection.logic";
import { NoteTitleText, useNoteTitleText } from "~/components/issue/NoteTitleText";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { PullRequestSearchInput } from "~/components/pullRequest/PullRequestListFilters";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { CollapsibleSectionHeader } from "~/components/ui/collapsible-section-header";
import { Input } from "~/components/ui/input";
import { toastManager } from "~/components/ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "~/components/ui/tooltip";
import { addComposerDraftNoteContexts } from "~/composerDraftStore";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useLiveRefresh } from "~/hooks/useLiveRefresh";
import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { resolveThreadActionProjectRef } from "~/lib/chatThreadActions";
import { NOTE_DRAG_MIME, noteContextId, type NoteChipRef } from "~/lib/noteContext";
import { cn } from "~/lib/utils";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";
import { useQuietThreadShells } from "~/state/entities";
import { useEnvironments, useIssuesSupported } from "~/state/environments";
import { issueEnvironment, refreshIssueLists, useIssueList } from "~/state/issues";
import { useDebouncedValue } from "~/state/queries";
import { useAtomCommand } from "~/state/use-atom-command";

import { groupNotesByDay, type NoteDay, type NoteRepositoryGroup } from "./noteGrouping.logic";
import {
  buildAddToTodayCommand,
  buildNoteStateCommand,
  NOTE_DONE_STATE,
  NOTE_OPEN_STATE,
  type NoteListActionState,
} from "./noteListActions.logic";
import { NotesBulkBar } from "./NotesBulkBar";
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
const NO_NOTES: ReadonlyArray<EnvironmentIssueEntry> = [];
const MARKED_DONE = msg(
  "{count, plural, one {Marked {count} note done} other {Marked {count} notes done}}",
);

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

function noteRowKey(note: EnvironmentIssueEntry) {
  return `${note.environmentId}\u0000${issueEntryKey(note)}`;
}

async function runListAction<A, E>(
  run: (signal: AbortSignal) => Promise<AtomCommandResult<A, E>>,
): Promise<string | null> {
  const controller = new AbortController();
  const result = await settleWithin(() => run(controller.signal), NOTE_ACTION_DEADLINE_MS);
  if (result.status === "timed-out") {
    controller.abort();
    return m(msg("The server did not answer."));
  }
  const hint = m(msg("The tracker refused it."));
  if (result.status === "failed") return readableFailure(result.error, hint);
  return result.value._tag === "Success"
    ? null
    : readableFailure(squashAtomCommandFailure(result.value), hint);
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

function NoteStateGlyph({
  state,
  className,
}: {
  readonly state: IssueState;
  readonly className?: string | undefined;
}) {
  const inProgress = state.category === "open" && state.name !== "Open";
  const Icon =
    state.category === "closed" ? CircleCheckIcon : inProgress ? CircleDotIcon : CircleIcon;
  return (
    <Icon
      role="img"
      aria-label={state.name}
      className={cn(
        "size-4 shrink-0",
        inProgress || state.category === "closed"
          ? issueStatePresentation(state).toneClassName
          : "text-muted-foreground",
        className,
      )}
    />
  );
}

function notePrimaryControl(row: Element | undefined) {
  return row?.querySelector<HTMLElement>("[data-note-primary]") ?? null;
}

// Rows of one list (open rows, or the Done list) are siblings across a day's repository groups.
function focusAfterRowMoves(row: HTMLElement | null, key: string) {
  const section = row?.closest("section");
  if (!row || !section) return null;
  const list = row.closest("[data-done-list]");
  const rows = [...section.querySelectorAll<HTMLElement>("[data-note-row]")].filter(
    (candidate) => candidate.closest("[data-done-list]") === list,
  );
  const at = rows.indexOf(row);
  const neighbour = notePrimaryControl(rows[at + 1] ?? rows[at - 1]);
  return () => {
    const moved = [...section.querySelectorAll<HTMLElement>("[data-note-row]")].find(
      (candidate) => candidate.dataset.noteRow === key,
    );
    (neighbour?.isConnected
      ? neighbour
      : (section.querySelector<HTMLElement>("[data-done-toggle]") ?? notePrimaryControl(moved))
    )?.focus();
  };
}

function focusFirstNote(root: HTMLElement | null) {
  if (!root) return;
  const active = root.ownerDocument.activeElement;
  if (active && active !== root.ownerDocument.body) return;
  const first = [...root.querySelectorAll("[data-note-row]")].find(
    (row) => !row.closest("[data-done-list]"),
  );
  (notePrimaryControl(first) ?? root.querySelector<HTMLElement>("[data-done-toggle]"))?.focus();
}

const NotesListRow = memo(function NotesListRow({
  note,
  selected,
  checked,
  selecting,
  selectionBusy,
  threadTitle,
  changing,
  onSelect,
  onToggle,
  onStateChange,
}: {
  readonly note: EnvironmentIssueEntry;
  readonly selected: boolean;
  readonly checked: boolean;
  readonly selecting: boolean;
  readonly selectionBusy: boolean;
  readonly threadTitle: string | undefined;
  readonly changing: boolean;
  readonly onSelect: (note: EnvironmentIssueEntry) => void;
  readonly onToggle: (note: NoteChipRef) => void;
  readonly onStateChange: (
    note: EnvironmentIssueEntry,
    state: NoteListActionState,
    row: HTMLElement | null,
  ) => void;
}) {
  const gt = useGT();
  const noteTitleText = useNoteTitleText();
  const canWrite = useAtomValue(issueEnvironment.setState.permissionAtom(note.environmentId));
  const chip = noteChipRefFromEntry(note);
  const images = note.attachmentCount ?? 0;
  const done = note.state.category === "closed";
  const markable = !changing && canWrite;
  const rowRef = useRef<HTMLLIElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the row the address bar names into view
  useEffect(() => {
    const row = rowRef.current;
    if (!selected || !row) return;
    const rowRect = row.getBoundingClientRect();
    const listRect = row.closest("[data-note-list]")?.getBoundingClientRect();
    const top = Math.max(listRect?.top ?? 0, 0);
    const bottom = Math.min(listRect?.bottom ?? window.innerHeight, window.innerHeight);
    if (rowRect.top < top || rowRect.bottom > bottom) row.scrollIntoView({ block: "center" });
  }, [selected]);
  return (
    <li
      ref={rowRef}
      data-note-row={noteRowKey(note)}
      className={cn(
        "group/note flex min-w-0 items-start rounded-md",
        selected ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-accent/60",
      )}
    >
      <div className="group/mark ms-1 flex size-7 shrink-0 items-center justify-center self-start sm:mt-1 sm:size-6">
        {done ? (
          <NoteStateGlyph state={note.state} />
        ) : (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt("Mark done: {title}", {
                    title: noteTitleText(note.title, note.key),
                  })}
                  disabled={!markable}
                  onClick={(event) =>
                    onStateChange(note, NOTE_DONE_STATE, event.currentTarget.closest("li"))
                  }
                />
              }
            >
              <NoteStateGlyph
                state={note.state}
                className={
                  markable ? "group-hover/mark:hidden group-focus-within/mark:hidden" : undefined
                }
              />
              {markable ? (
                <CircleCheckIcon
                  aria-hidden
                  className="hidden size-4 shrink-0 group-hover/mark:block group-focus-within/mark:block"
                />
              ) : null}
            </TooltipTrigger>
            <TooltipPopup>{gt("Mark done")}</TooltipPopup>
          </Tooltip>
        )}
      </div>
      <button
        type="button"
        data-note-primary=""
        aria-current={selected ? "true" : undefined}
        draggable={chip !== null}
        onDragStart={(event) => {
          if (chip === null) return;
          event.dataTransfer.effectAllowed = "copy";
          event.dataTransfer.setData(NOTE_DRAG_MIME, encodeNoteDragPayload(chip));
        }}
        onClick={() => onSelect(note)}
        className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md px-1.5 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <span
          className={cn(
            "max-w-full truncate text-sm",
            done && "text-muted-foreground line-through",
          )}
        >
          <NoteTitleText title={note.title} noteKey={note.key} />
        </span>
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
      </button>
      {done ? (
        <div className="me-1 shrink-0 self-center pointer-fine:opacity-0 group-hover/note:opacity-100 group-focus-within/note:opacity-100">
          <Button
            size="compact"
            variant="ghost-muted"
            disabled={changing || !canWrite}
            onClick={(event) =>
              onStateChange(note, NOTE_OPEN_STATE, event.currentTarget.closest("li"))
            }
          >
            {gt("Reopen")}
          </Button>
        </div>
      ) : chip === null ? null : (
        <div
          className={cn(
            "me-1 flex size-7 shrink-0 items-center justify-center self-start sm:mt-1 sm:size-6",
            !selecting &&
              "pointer-fine:opacity-0 group-hover/note:opacity-100 group-focus-within/note:opacity-100",
          )}
        >
          <Checkbox
            variant="contrast"
            aria-label={gt("Select {title}", { title: noteTitleText(note.title, note.key) })}
            checked={checked}
            disabled={changing || selectionBusy}
            onCheckedChange={() => onToggle(chip)}
          />
        </div>
      )}
    </li>
  );
});

type AddToTodayCommand = NonNullable<ReturnType<typeof buildAddToTodayCommand>>;

function commandValue<A, E>(result: AtomCommandResult<A, E>): A {
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

function AddToToday({
  group,
  environmentId,
}: {
  readonly group: NoteRepositoryGroup<EnvironmentIssueEntry>;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const label = gt("Add to today…");
  const canWrite = useAtomValue(issueEnvironment.create.permissionAtom(environmentId));
  const create = useAtomCommand(issueEnvironment.create, { reportFailure: false });
  const list = useAtomCommand(issueEnvironment.listPage, { reportFailure: false });
  const update = useAtomCommand(issueEnvironment.update, { reportFailure: false });
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const lastAttempt = useRef<{ command: AddToTodayCommand; attempt: NoteSaveAttempt } | null>(null);
  const draftVersion = useRef(0);

  const submit = async (command: AddToTodayCommand, submittedTitle: string) => {
    if (submitting.current || !canWrite || input.current?.value !== submittedTitle) return;
    submitting.current = true;
    const submittedVersion = ++draftVersion.current;
    setSaving(true);
    const { environmentId, input: createInput } = command;
    const { projectId, tracker, host, scope } = createInput;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const deadline = setTimeout(() => controller.abort(), NOTE_ACTION_DEADLINE_MS);
    const prior = lastAttempt.current;
    const outcome = await runNoteSave({
      create: createInput,
      attempt:
        prior?.command.environmentId === environmentId &&
        prior.command.input.projectId === projectId
          ? prior.attempt
          : null,
      signal: options.signal,
      listNotes: async () => {
        const listing = commandValue(
          await list({ environmentId, input: noteListInput(projectId) }, options),
        );
        const error = listing.errors[0];
        if (error !== undefined) throw new Error(error.message);
        return listing.entries.filter((note) => note.tracker === NOTES_TRACKER);
      },
      createNote: async (input) => commandValue(await create({ environmentId, input }, options)),
      updateNote: async (key, patch) =>
        commandValue(
          await update(
            { environmentId, input: { projectId, tracker, host, scope, key, ...patch } },
            options,
          ),
        ),
    });
    clearTimeout(deadline);
    lastAttempt.current =
      outcome.kind === "failed" && outcome.attempt !== null
        ? { command, attempt: outcome.attempt }
        : null;
    submitting.current = false;
    const field = input.current;
    const active = field?.ownerDocument.activeElement;
    const restoreFocus = active === field || active === field?.ownerDocument.body;
    // A disabled input must be enabled in the DOM before it can take focus again.
    flushSync(() => {
      setSaving(false);
      if (outcome.kind === "created") setTitle("");
    });
    if (restoreFocus) field?.focus();
    if (outcome.kind === "created") {
      refreshIssueLists(environmentId);
      return;
    }
    toastManager.add({
      type: "error",
      title: m(msg("The note could not be saved.")),
      description: options.signal.aborted
        ? m(msg("The server did not answer."))
        : readableFailure(outcome.error, m(msg("The tracker refused it."))),
      actionProps: {
        children: m(msg("Retry")),
        onClick: () => {
          if (draftVersion.current !== submittedVersion) return;
          input.current?.focus();
          void submit(command, submittedTitle);
        },
      },
    });
  };

  return (
    <div className="ms-7 mb-1 rounded-md text-foreground focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring has-disabled:opacity-64">
      <Input
        ref={input}
        unstyled
        nativeInput
        size="compact"
        aria-label={label}
        placeholder={label}
        maxLength={NOTE_TITLE_MAX}
        disabled={saving || !canWrite}
        value={title}
        onChange={(event) => {
          draftVersion.current += 1;
          lastAttempt.current = null;
          setTitle(event.currentTarget.value);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || submitting.current || !canWrite) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            draftVersion.current += 1;
            lastAttempt.current = null;
            setTitle("");
          } else if (event.key === "Enter") {
            event.preventDefault();
            const command = buildAddToTodayCommand(group, title);
            if (command !== null) void submit(command, title);
          }
        }}
      />
    </div>
  );
}

function reportStateFailure(description: string, retry: () => void) {
  toastManager.add({
    type: "error",
    title: m(msg("The state could not be changed")),
    description,
    actionProps: { children: m(msg("Retry")), onClick: retry },
  });
}

interface NoteStateChange {
  readonly state: IssueState;
  readonly pending: boolean;
  readonly previous?: IssueState | undefined;
}

function NotesGroupedList({
  rows,
  search,
  now,
  notice,
  onSelect,
}: {
  readonly rows: ReadonlyArray<EnvironmentIssueEntry>;
  readonly search: NotesSearch;
  readonly now: Date;
  readonly notice: ReactNode;
  readonly onSelect: (note: EnvironmentIssueEntry) => void;
}) {
  const gt = useGT();
  const dayLabel = useDayLabel(now);
  const threads = linkedThreadTitles(useQuietThreadShells());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const doneId = useId();
  const [writes, setWrites] = useState(() => ({
    rows,
    changes: new Map<string, NoteStateChange>(),
  }));
  const listRef = useRef<HTMLDivElement>(null);
  const [focus, setFocus] = useState<{ readonly apply: () => void } | null>(null);
  const inFlight = useRef(new Set<string>());
  const bulkInFlight = useRef<ReadonlySet<string> | null>(null);
  const [bulkTargets, setBulkTargets] = useState<ReadonlySet<string> | null>(null);
  const listKey = search.q ?? "";
  const [selection, setSelection] = useState<NoteSelection>(() => ({
    ...EMPTY_NOTE_SELECTION,
    listKey,
  }));
  const setState = useAtomCommand(issueEnvironment.setState, { reportFailure: false });
  const threadContext = useHandleNewThread();
  if (selection.listKey !== listKey) setSelection({ ...EMPTY_NOTE_SELECTION, listKey });
  if (writes.changes.size > 0 && writes.rows !== rows) {
    const serverStates = new Map(rows.map((note) => [noteRowKey(note), note.state.name]));
    const changes = new Map(
      [...writes.changes].filter(([key, change]) => {
        const seen = serverStates.get(key);
        return change.pending || (seen !== undefined && seen !== change.state.name);
      }),
    );
    setWrites({ rows, changes });
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- moves DOM focus once the rows it points at have committed
  useEffect(() => focus?.apply(), [focus]);
  const restoreFocus = (apply: (() => void) | null) => {
    if (apply !== null) setFocus({ apply });
  };

  const writeState = async (
    note: EnvironmentIssueEntry,
    name: string,
    { optimistic }: { readonly optimistic: boolean },
  ) => {
    const key = noteRowKey(note);
    inFlight.current.add(key);
    const state: IssueState = { name, category: name === NOTE_DONE_STATE ? "closed" : "open" };
    setWrites(({ changes }) => ({
      rows,
      changes: new Map(changes).set(key, {
        state: optimistic ? state : note.state,
        pending: true,
        previous: changes.get(key)?.state,
      }),
    }));
    const command = buildNoteStateCommand(note, name);
    const description = await runListAction((signal) => setState(command, { signal }));
    inFlight.current.delete(key);
    setWrites(({ rows: lastRows, changes }) => {
      const next = new Map(changes);
      const shown = description === null ? state : changes.get(key)?.previous;
      if (
        shown === undefined ||
        lastRows.find((row) => noteRowKey(row) === key)?.state.name === shown.name
      )
        next.delete(key);
      else next.set(key, { state: shown, pending: false });
      return { rows: lastRows, changes: next };
    });
    return description;
  };
  const undoMarkedDone = async (
    notes: ReadonlyArray<EnvironmentIssueEntry>,
    retry: (notes: ReadonlyArray<EnvironmentIssueEntry>) => Promise<void>,
  ) => {
    const results = await Promise.all(
      notes.map(async (note) => ({
        note,
        description: await writeState(note, note.state.name, { optimistic: true }),
      })),
    );
    const restored = new Set<EnvironmentId>();
    const failed: Array<EnvironmentIssueEntry> = [];
    let failure: string | null = null;
    for (const { note, description } of results) {
      if (description === null) restored.add(note.environmentId);
      else {
        failed.push(note);
        if (failure === null) failure = description;
      }
    }
    for (const environmentId of restored) refreshIssueLists(environmentId);
    if (failure !== null) reportStateFailure(failure, () => void retry(failed));
  };
  const runStableUndo = useStableCallback(undoMarkedDone);
  const runUndo = (notes: ReadonlyArray<EnvironmentIssueEntry>) => runStableUndo(notes, runUndo);
  const showMarkedDone = (notes: ReadonlyArray<EnvironmentIssueEntry>) => {
    let undone = false;
    const toastId = toastManager.add({
      type: "success",
      title: m(MARKED_DONE, { count: notes.length }),
      data: { actionVariant: "outline" },
      actionProps: {
        children: m(msg("Undo")),
        onClick: () => {
          if (undone) return;
          undone = true;
          toastManager.close(toastId);
          void runUndo(notes);
        },
      },
    });
  };
  const changeState = async (
    note: EnvironmentIssueEntry,
    name: NoteListActionState,
    row: HTMLElement | null = null,
  ) => {
    const chip = noteChipRefFromEntry(note);
    const key = noteRowKey(note);
    if (inFlight.current.has(key) || bulkInFlight.current?.has(key)) return;
    const writing = writeState(note, name, { optimistic: true });
    restoreFocus(focusAfterRowMoves(row, key));
    const description = await writing;
    if (description === null) {
      if (name === NOTE_DONE_STATE && chip !== null) {
        setSelection((current) =>
          isNoteSelected(current, current.listKey, chip)
            ? toggleNoteSelection(current, current.listKey, chip)
            : current,
        );
      }
      refreshIssueLists(note.environmentId);
      if (name === NOTE_DONE_STATE) showMarkedDone([note]);
      return;
    }
    reportStateFailure(description, () => void changeState(note, name));
  };
  const onStateChange = useStableCallback(changeState);

  const displayed =
    writes.changes.size === 0
      ? rows
      : rows.map((note) => {
          const change = writes.changes.get(noteRowKey(note));
          return change ? { ...note, state: change.state } : note;
        });
  const groups = groupNotesByDay(displayed, { now });
  const openNotes = new Map<
    string,
    { readonly chip: NoteChipRef; readonly note: EnvironmentIssueEntry }
  >();
  if (selection.ids.size > 0) {
    for (const group of groups) {
      for (const { rows: repositoryRows } of group.open) {
        for (const note of repositoryRows) {
          const chip = noteChipRefFromEntry(note);
          if (chip === null) continue;
          const id = noteContextId(chip);
          if (selection.ids.has(id) && !openNotes.has(id)) openNotes.set(id, { chip, note });
        }
      }
    }
  }
  const picked = selectedNotes(
    selection,
    listKey,
    [...openNotes.values()].map(({ chip }) => chip),
  );
  const pickedRows = picked.flatMap((chip) => openNotes.get(noteContextId(chip))?.note ?? []);
  const canWritePicked = useAtomValue(
    Atom.make((get) =>
      pickedRows.every((note) => get(issueEnvironment.setState.permissionAtom(note.environmentId))),
    ),
  );
  const canMarkDone =
    canWritePicked && pickedRows.every((note) => !writes.changes.get(noteRowKey(note))?.pending);

  const onToggle = useStableCallback((note: NoteChipRef) => {
    if (bulkInFlight.current) return;
    setSelection((current) => toggleNoteSelection(current, listKey, note));
  });
  const startBulkAction = async (
    action: "thread" | "done",
    expectedSelection: NoteSelection,
    retry: (action: "thread" | "done", expectedSelection: NoteSelection) => Promise<void>,
  ): Promise<void> => {
    if (selection !== expectedSelection || picked.length === 0 || bulkInFlight.current) return;
    if (
      action === "done" &&
      (!canMarkDone || pickedRows.some((note) => inFlight.current.has(noteRowKey(note))))
    )
      return;
    const targets = new Set(pickedRows.map(noteRowKey));
    bulkInFlight.current = targets;
    setBulkTargets(targets);
    if (action === "thread") {
      const outcome = await startThreadWithNotes({
        notes: picked,
        projectRef: resolveThreadActionProjectRef({
          ...threadContext,
          activeThread: threadContext.activeThread ?? undefined,
        }),
        newThread: (projectRef, options) => threadContext.handleNewThread(projectRef, options),
        addNotes: (draftId, notes) => addComposerDraftNoteContexts(draftId, notes),
      });
      bulkInFlight.current = null;
      setBulkTargets(null);
      if (outcome.status === "started") {
        setSelection((current) =>
          current === selection ? { ...EMPTY_NOTE_SELECTION, listKey } : current,
        );
        restoreFocus(() => focusFirstNote(listRef.current));
      } else if (outcome.status !== "no-notes") {
        toastManager.add({
          type: "error",
          title: m(msg("Could not start a thread")),
          description:
            outcome.status === "failed"
              ? readableFailure(outcome.error, m(msg("The request failed.")))
              : outcome.status === "timed-out"
                ? m(msg("The server did not answer."))
                : outcome.status === "mixed-environments"
                  ? m(msg("These notes are on different machines. Select notes from one machine."))
                  : m(msg("Pick a project first.")),
          ...(outcome.status === "mixed-environments"
            ? {}
            : {
                actionProps: {
                  children: m(msg("Retry")),
                  onClick: () => void retry("thread", selection),
                },
              }),
        });
      }
      return;
    }
    const environmentResults = await Promise.all(
      Object.values(groupBy(pickedRows, (note) => note.environmentId)).map(async (notes) => {
        const results: Array<{ note: EnvironmentIssueEntry; description: string | null }> = [];
        // The command queues writes per environment, so each deadline starts at its own turn.
        for (const note of notes) {
          const description = await writeState(note, NOTE_DONE_STATE, { optimistic: false });
          results.push({ note, description });
        }
        return results;
      }),
    );
    const environments = new Set<EnvironmentId>();
    const marked: Array<EnvironmentIssueEntry> = [];
    const failedIds = new Set<string>();
    let failure: string | null = null;
    for (const { note, description } of environmentResults.flat()) {
      if (description === null) {
        environments.add(note.environmentId);
        marked.push(note);
      } else {
        const chip = noteChipRefFromEntry(note);
        if (chip !== null) failedIds.add(noteContextId(chip));
        if (failure === null) failure = description;
      }
    }
    const remaining = { listKey, ids: failedIds };
    setSelection((current) => (current === selection ? remaining : current));
    bulkInFlight.current = null;
    setBulkTargets(null);
    for (const environmentId of environments) refreshIssueLists(environmentId);
    if (failure !== null) reportStateFailure(failure, () => void retry("done", remaining));
    if (marked.length > 0) showMarkedDone(marked);
    if (failedIds.size === 0) restoreFocus(() => focusFirstNote(listRef.current));
  };
  const runStableBulkAction = useStableCallback(startBulkAction);
  const runBulkAction = (action: "thread" | "done", expectedSelection: NoteSelection) =>
    runStableBulkAction(action, expectedSelection, runBulkAction);

  const renderRow = (note: EnvironmentIssueEntry) => {
    const key = noteRowKey(note);
    const chip = noteChipRefFromEntry(note);
    return (
      <NotesListRow
        key={key}
        note={note}
        selected={isSelectedNote(search, note)}
        checked={chip !== null && isNoteSelected(selection, listKey, chip)}
        selecting={picked.length > 0}
        selectionBusy={bulkTargets !== null}
        threadTitle={threads.get(linkKey(note.environmentId, note))?.title}
        changing={bulkTargets?.has(key) === true || writes.changes.get(key)?.pending === true}
        onSelect={onSelect}
        onToggle={onToggle}
        onStateChange={onStateChange}
      />
    );
  };

  const content = (
    <div className="flex flex-col gap-2 pb-4">
      {groups.map((group) => {
        const label = dayLabel(group.day);
        const dayExpanded = expanded.has(group.day.date);
        const doneListId = `${doneId}-${group.day.date}`;
        return (
          <section key={group.day.date} aria-label={label} className="flex flex-col">
            <h2 className="sticky top-0 z-10 bg-background px-4 pt-3 pb-1 text-xs font-medium text-muted-foreground">
              {label}
            </h2>
            {group.open.map((repositoryGroup) => {
              const { repository, rows: repositoryRows } = repositoryGroup;
              const first = repositoryRows[0];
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
                  <ul className="flex flex-col gap-0.5">{repositoryRows.map(renderRow)}</ul>
                  {group.day.kind === "today" && first !== undefined ? (
                    <AddToToday group={repositoryGroup} environmentId={first.environmentId} />
                  ) : null}
                </div>
              );
            })}
            {group.done.length > 0 ? (
              <div className="flex flex-col gap-0.5 px-2 pt-1">
                <CollapsibleSectionHeader
                  expanded={dayExpanded}
                  aria-controls={doneListId}
                  aria-label={gt("Done · {count}", { count: group.done.length })}
                  data-done-toggle=""
                  accessory={<span className="font-normal tabular-nums">{group.done.length}</span>}
                  onClick={() =>
                    setExpanded((current) => {
                      const next = new Set(current);
                      if (!next.delete(group.day.date)) next.add(group.day.date);
                      return next;
                    })
                  }
                >
                  {gt("Done")}
                </CollapsibleSectionHeader>
                <ul id={doneListId} data-done-list="" hidden={!dayExpanded}>
                  {dayExpanded ? group.done.map(renderRow) : null}
                </ul>
              </div>
            ) : null}
          </section>
        );
      })}
    </div>
  );
  return (
    <>
      <div ref={listRef} data-note-list className="min-h-0 flex-1 overflow-y-auto">
        {notice}
        {groups.length > 0 ? content : null}
      </div>
      {picked.length > 0 ? (
        <NotesBulkBar
          count={picked.length}
          busy={bulkTargets !== null}
          canMarkDone={canMarkDone}
          onStartThread={() => void runBulkAction("thread", selection)}
          onMarkDone={() => void runBulkAction("done", selection)}
          onClear={() => {
            if (!bulkInFlight.current) setSelection({ ...EMPTY_NOTE_SELECTION, listKey });
          }}
        />
      ) : null}
    </>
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
  const showGroups =
    listing.available &&
    listing.rows.length > 0 &&
    (listing.answered || (!listing.isPending && listing.error === null));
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
  ) : staleMessage === null ? null : (
    <NotesStaleNotice
      message={staleMessage}
      refreshing={listing.isPending}
      onRetry={listing.retry}
    />
  );
  return (
    <div className="flex min-h-0 flex-1 flex-col">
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
      <NotesGroupedList
        rows={showGroups ? listing.rows : NO_NOTES}
        search={search}
        now={now}
        notice={body}
        onSelect={onSelect}
      />
    </div>
  );
}
