import { NOTE_ACTION_DEADLINE_MS, settleWithin } from "~/components/issue/noteSelection.logic";

const NOTE_AUTOSAVE_DELAY_MS = 800;

export interface NoteFields {
  readonly title: string;
  readonly body: string;
  readonly repository: string | null;
  readonly labels: ReadonlyArray<string>;
}

export interface NotePatch {
  readonly title?: string;
  readonly body?: string;
  readonly repository?: string | null;
  readonly labels?: ReadonlyArray<string>;
}

function normalizedRepository(repository: string | null): string | null {
  const trimmed = repository?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed;
}

function sameLabels(left: ReadonlyArray<string>, right: ReadonlyArray<string>) {
  return left.length === right.length && left.every((label, index) => label === right[index]);
}

/** The fields of `draft` that differ from `saved`; a blank title is never among them. */
export function notePatch(saved: NoteFields, draft: NoteFields): NotePatch | null {
  const title = draft.title.trim();
  const repository = normalizedRepository(draft.repository);
  const patch: { -readonly [K in keyof NotePatch]: NotePatch[K] } = {};
  if (title.length > 0 && title !== saved.title) patch.title = title;
  if (draft.body !== saved.body) patch.body = draft.body;
  if (repository !== saved.repository) patch.repository = repository;
  if (!sameLabels(draft.labels, saved.labels)) patch.labels = draft.labels;
  return Object.keys(patch).length === 0 ? null : patch;
}

export type NoteAutosaveStatus = "saved" | "saving" | "failed";

export interface NoteAutosaveSnapshot {
  readonly draft: NoteFields;
  readonly status: NoteAutosaveStatus;
  readonly titleInvalid: boolean;
}

export interface NoteAutosave {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => NoteAutosaveSnapshot;
  /** Title and body wait for a pause in typing; `immediate` sends at once. */
  readonly edit: (fields: Partial<NoteFields>, options?: { readonly immediate?: boolean }) => void;
  /** Sends whatever is waiting now: a blur, a retry, or leaving the note. */
  readonly flush: () => void;
  /** Takes a newer read of the note, but only while nothing is unsaved. */
  readonly adopt: (server: NoteFields) => void;
}

/**
 * One save in flight at a time; edits made while it runs are sent after it. `save` rejects on a
 * refusal, and one that outlives the deadline is aborted and reported as failed.
 */
export function createNoteAutosave(options: {
  readonly initial: NoteFields;
  readonly save: (patch: NotePatch, signal: AbortSignal) => Promise<void>;
  readonly delayMs?: number;
  readonly deadlineMs?: number;
}): NoteAutosave {
  const delayMs = options.delayMs ?? NOTE_AUTOSAVE_DELAY_MS;
  const deadlineMs = options.deadlineMs ?? NOTE_ACTION_DEADLINE_MS;
  let saved: NoteFields = {
    ...options.initial,
    repository: normalizedRepository(options.initial.repository),
  };
  let draft: NoteFields = options.initial;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let queued = false;
  let failed = false;
  const listeners = new Set<() => void>();

  const computeSnapshot = (): NoteAutosaveSnapshot => ({
    draft,
    status: inFlight || timer !== null ? "saving" : failed ? "failed" : "saved",
    titleInvalid: draft.title.trim().length === 0,
  });
  let snapshot = computeSnapshot();
  const emit = () => {
    snapshot = computeSnapshot();
    for (const listener of listeners) listener();
  };

  const run = async () => {
    const patch = notePatch(saved, draft);
    if (patch === null) {
      failed = false;
      emit();
      return;
    }
    inFlight = true;
    failed = false;
    emit();
    const controller = new AbortController();
    const settled = await settleWithin(() => options.save(patch, controller.signal), deadlineMs);
    if (settled.status === "timed-out") controller.abort();
    inFlight = false;
    if (settled.status === "ok") saved = { ...saved, ...patch };
    else failed = true;
    if (queued) {
      queued = false;
      void run();
      return;
    }
    emit();
  };

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (inFlight) {
      queued = true;
      emit();
      return;
    }
    void run();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    edit: (fields, editOptions) => {
      draft = { ...draft, ...fields };
      if (editOptions?.immediate) {
        flush();
        return;
      }
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
      emit();
    },
    flush,
    adopt: (server) => {
      const next = { ...server, repository: normalizedRepository(server.repository) };
      if (inFlight || timer !== null || failed || notePatch(saved, draft) !== null) return;
      if (notePatch(saved, next) === null) return;
      saved = next;
      draft = next;
      emit();
    },
  };
}
