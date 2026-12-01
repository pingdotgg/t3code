import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  IssueListState,
  IssueState,
  ProjectId,
  ScopedProjectRef,
} from "@t3tools/contracts";

import type { DraftId } from "~/composerDraftStore";
import { type NoteChipRef, noteChecklistDraft, noteContextId } from "~/lib/noteContext";

import { NOTES_TRACKER } from "./noteCapture.logic";

/** How long a state change or a thread start may go unanswered before it is reported as failed. */
export const NOTE_ACTION_DEADLINE_MS = 30_000;

export function noteChipRefFromEntry(entry: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly tracker: string;
  readonly host: string;
  readonly scope: string;
  readonly key: string;
  readonly title: string;
}): NoteChipRef | null {
  if (entry.tracker !== NOTES_TRACKER) return null;
  return {
    environmentId: entry.environmentId,
    projectId: entry.projectId,
    tracker: NOTES_TRACKER,
    host: entry.host,
    scope: entry.scope,
    key: entry.key,
    title: entry.title,
  };
}

/**
 * Ticked notes, kept with the list they were ticked in: a list under other filters is another
 * list, so its first tick starts over and a read of the old one finds nothing. That drops the
 * selection without an effect to clear it.
 */
export interface NoteSelection {
  readonly listKey: string;
  readonly ids: ReadonlySet<string>;
}

export const EMPTY_NOTE_SELECTION: NoteSelection = { listKey: "", ids: new Set() };

export function toggleNoteSelection(
  selection: NoteSelection,
  listKey: string,
  note: NoteChipRef,
): NoteSelection {
  const ids = new Set(selection.listKey === listKey ? selection.ids : []);
  const id = noteContextId(note);
  if (!ids.delete(id)) ids.add(id);
  return { listKey, ids };
}

export function isNoteSelected(
  selection: NoteSelection,
  listKey: string,
  note: NoteChipRef,
): boolean {
  return selection.listKey === listKey && selection.ids.has(noteContextId(note));
}

/** In the order of `rows`, however the ticks were made; a ticked note no longer listed is left out. */
export function selectedNotes(
  selection: NoteSelection,
  listKey: string,
  rows: ReadonlyArray<NoteChipRef>,
): ReadonlyArray<NoteChipRef> {
  if (selection.listKey !== listKey) return [];
  return rows.filter((note) => selection.ids.has(noteContextId(note)));
}

export function canStartNoteThread(selected: ReadonlyArray<NoteChipRef>): boolean {
  return selected.length > 0;
}

export type Settled<A> =
  | { readonly status: "ok"; readonly value: A }
  | { readonly status: "failed"; readonly error: unknown }
  | { readonly status: "timed-out" };

/** A host that never answers must not leave the page waiting on it. */
export async function settleWithin<A>(
  run: () => Promise<A>,
  deadlineMs: number,
): Promise<Settled<A>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Settled<A>>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timed-out" }), deadlineMs);
  });
  try {
    return await Promise.race([
      (async (): Promise<Settled<A>> => ({ status: "ok", value: await run() }))(),
      deadline,
    ]);
  } catch (error) {
    return { status: "failed", error };
  } finally {
    clearTimeout(timer);
  }
}

export type StartNoteThreadOutcome =
  | { readonly status: "started" }
  | { readonly status: "no-notes" }
  | { readonly status: "mixed-environments" }
  | { readonly status: "no-project" }
  | { readonly status: "failed"; readonly error: unknown }
  | { readonly status: "timed-out" };

/**
 * Opens a new-thread draft whose text is one checklist line per note, in the order given, then
 * attaches each note's chip to it. The chips are what the send reads and links. The send refuses
 * a note from another environment, so the draft opens on the notes' environment (in `projectRef`
 * when it is there, else in the first note's project) and notes from several open nothing.
 */
export async function startThreadWithNotes(input: {
  readonly notes: ReadonlyArray<NoteChipRef>;
  readonly projectRef: ScopedProjectRef | null;
  readonly newThread: (
    projectRef: ScopedProjectRef,
    options: { readonly prompt: string },
  ) => Promise<{ readonly draftId: DraftId } | null>;
  readonly addNotes: (draftId: DraftId, notes: ReadonlyArray<NoteChipRef>) => void;
  readonly deadlineMs?: number;
}): Promise<StartNoteThreadOutcome> {
  const [first] = input.notes;
  if (first === undefined) return { status: "no-notes" };
  if (input.notes.some((note) => note.environmentId !== first.environmentId)) {
    return { status: "mixed-environments" };
  }
  if (input.projectRef === null) return { status: "no-project" };
  const projectRef =
    input.projectRef.environmentId === first.environmentId
      ? input.projectRef
      : scopeProjectRef(first.environmentId, first.projectId);
  const draft = noteChecklistDraft(input.notes);
  const settled = await settleWithin(async () => {
    const started = await input.newThread(projectRef, { prompt: draft.text });
    if (started === null) throw new Error("The new thread could not be opened.");
    input.addNotes(started.draftId, draft.notes);
  }, input.deadlineMs ?? NOTE_ACTION_DEADLINE_MS);
  return settled.status === "ok" ? { status: "started" } : settled;
}

export interface NoteStateChoice {
  readonly state: IssueState;
  /** A closed note's way back to Open, which reads as "Reopen" rather than the state's name. */
  readonly reopen: boolean;
}

/** `others` are the states the note can move to, its own excluded. */
export function noteStateChoices(
  others: ReadonlyArray<IssueState>,
  current: IssueState,
): ReadonlyArray<NoteStateChoice> {
  const reopenTarget =
    current.category === "closed"
      ? (others.find((state) => state.name === "Open") ??
        others.find((state) => state.category === "open"))
      : undefined;
  return others.map((state) => ({ state, reopen: state === reopenTarget }));
}

export interface RepositoryGroup<Row> {
  /** Null for the notes that name no repository. */
  readonly repository: string | null;
  readonly rows: ReadonlyArray<Row>;
}

/** Repositories by name, then the notes with none; rows keep the order they came in. */
export function groupNotesByRepository<Row extends { readonly repository?: string | undefined }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<RepositoryGroup<Row>> {
  const named = new Map<string, Row[]>();
  const unnamed: Row[] = [];
  for (const row of rows) {
    if (row.repository === undefined) unnamed.push(row);
    else named.set(row.repository, [...(named.get(row.repository) ?? []), row]);
  }
  return [
    ...[...named]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([repository, group]): RepositoryGroup<Row> => ({ repository, rows: group })),
    ...(unnamed.length > 0 ? [{ repository: null, rows: unnamed }] : []),
  ];
}

export type NoteEmptyReason = "search" | "filtered" | "empty";

/** Why a notes list shows no rows, so an empty folder is not reported as a filter's doing. */
export function noteEmptyReason(input: {
  readonly query: string;
  readonly status: IssueListState;
  readonly involvement: string;
  readonly labels: ReadonlyArray<string>;
  readonly assignee: string | undefined;
}): NoteEmptyReason {
  if (input.query.length > 0) return "search";
  return input.status !== "all" ||
    input.involvement !== "all" ||
    input.labels.length > 0 ||
    input.assignee !== undefined
    ? "filtered"
    : "empty";
}
