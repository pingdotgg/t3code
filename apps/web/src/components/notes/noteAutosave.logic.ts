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

type NoteAutosaveStatus = "saved" | "saving" | "failed";

interface NoteAutosaveSnapshot {
  readonly draft: NoteFields;
  readonly status: NoteAutosaveStatus;
  /** Why the last save failed; its `error` is undefined when it outlived the deadline. */
  readonly failure: { readonly error: unknown } | null;
  readonly titleInvalid: boolean;
}

interface NoteAutosave {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => NoteAutosaveSnapshot;
  /** Title and body wait for a pause in typing; `immediate` sends at once. */
  readonly edit: (fields: Partial<NoteFields>, options?: { readonly immediate?: boolean }) => void;
  /** Sends whatever is waiting now: a blur or a retry. */
  readonly flush: () => void;
  /** Like `flush` for a pane going away: a failure from here on is reported, since nothing else shows it. */
  readonly leave: () => void;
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
  /** `error` is undefined when the save outlived the deadline. */
  readonly onLeaveFailure?: (patch: NotePatch, error: unknown) => void;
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
  let failedWith: unknown;
  let leaving = false;
  const listeners = new Set<() => void>();

  const computeSnapshot = (): NoteAutosaveSnapshot => ({
    draft,
    status: inFlight || timer !== null ? "saving" : failed ? "failed" : "saved",
    failure: failed ? { error: failedWith } : null,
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
    else {
      failed = true;
      failedWith = settled.status === "failed" ? settled.error : undefined;
    }
    if (queued) {
      queued = false;
      void run();
      return;
    }
    if (settled.status !== "ok" && leaving) {
      options.onLeaveFailure?.(patch, failedWith);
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
      leaving = false;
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
    leave: () => {
      leaving = true;
      flush();
    },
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
