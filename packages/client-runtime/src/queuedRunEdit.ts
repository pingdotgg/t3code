import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
/**
 * One watcher per edit handles "run left the queue" exactly once, wherever the user is in the app.
 * The store also owns the edit's save, which outlives the view that started it, and the server-side
 * hold that keeps the queue from sending the message mid-edit.
 */
import type { RunId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

export interface QueuedRunStatus {
  readonly id: RunId;
  readonly status: string;
  readonly editHoldId?: string | undefined;
}

/** The thread's runs, or null while they are unknown (detail not loaded yet). */
export type QueuedRunsAtom = Atom.Atom<ReadonlyArray<QueuedRunStatus> | null>;

interface ShellThreadPresence {
  readonly id: string;
  readonly deletedAt: unknown;
}

/**
 * The edited thread's runs. A deleted thread (shell `deletedAt` or detail status
 * `deleted`) reads as no runs, so its edit ends. Absence from the shell is not
 * deletion: archived threads are dropped there but keep an editable queue, so
 * everything else reads the detail's runs, unknown until it loads.
 */
export function makeQueuedRunsAtom(input: {
  readonly threadId: string;
  readonly snapshot: Atom.Atom<{ readonly threads: ReadonlyArray<ShellThreadPresence> } | null>;
  readonly detailStatus: Atom.Atom<string>;
  readonly runs: Atom.Atom<ReadonlyArray<QueuedRunStatus> | null>;
}): QueuedRunsAtom {
  return Atom.make((get) => {
    const shellThread = get(input.snapshot)?.threads.find(
      (candidate) => candidate.id === input.threadId,
    );
    if (shellThread !== undefined && shellThread.deletedAt !== null) return [];
    if (get(input.detailStatus) === "deleted") return [];
    return get(input.runs);
  });
}

function runLeftQueue(runs: ReadonlyArray<QueuedRunStatus> | null, runId: RunId): boolean {
  if (runs === null) return false;
  return !runs.some((run) => run.id === runId && run.status === "queued");
}

/**
 * What happens to an open edit when its run leaves the queue: an unchanged
 * edit just closes; a changed one moves into the thread's own draft when that
 * draft is empty or the edit is text that can follow it, and is dropped
 * otherwise so it never overwrites the user's other work.
 */
export function resolveQueuedEditExit(input: {
  readonly editChanged: boolean;
  readonly fitsThreadDraft: boolean;
}): "kept" | "discarded" | "clean" {
  if (!input.editChanged) return "clean";
  return input.fitsThreadDraft ? "kept" : "discarded";
}

/**
 * Why a queued message can't be opened in the composer now, or null when it
 * can. An open question takes the composer over for its answer, so an edit
 * begun then would happen out of sight and could be sent before it is seen.
 */
export function queuedRunEditBlockedReason(
  input: {
    readonly openQuestionCount: number;
  },
  resolve: M = mSource,
): string | null {
  return input.openQuestionCount > 0
    ? resolve(msg("Answer the question to edit queued messages"))
    : null;
}

/**
 * What an edit added after a message whose original text was already sent, so the composer does not
 * offer that text again. Null when it must stay whole: a fragment of a rewrite, or words put before
 * or inside the message, make no sense alone, and an addition can lean on a chip in the original.
 */
export function queuedEditAddition(originalText: string, editedText: string): string | null {
  const original = originalText.trim();
  const edited = editedText.trim();
  if (original.length === 0 || !edited.startsWith(original)) return null;
  if (edited === original) return "";
  if (collectComposerContextReferences(original).length > 0) return null;
  return /^[,.;:!?]*\s+(\S[^]*)$/u.exec(edited.slice(original.length))?.[1] ?? null;
}

/** The records a save sends, where an annotation no longer names a screenshot the edit removed. */
export function withoutRemovedScreenshots(
  records: ReadonlyArray<ComposerContextRecord>,
): ReadonlyArray<ComposerContextRecord> {
  const contextIds = new Set(records.map((record) => record.contextId));
  return records.map((record) => {
    if (
      record.kind !== "preview-annotation" ||
      !("screenshotContextId" in record) ||
      record.screenshotContextId === undefined ||
      contextIds.has(record.screenshotContextId)
    ) {
      return record;
    }
    const { screenshotContextId: _removed, ...annotation } = record;
    return annotation;
  });
}

/** True once the agent is free and only the open edit keeps its message from being sent. */
export function queuedRunEditHoldsIdleAgent(
  workflow: {
    readonly activeRun: unknown;
    readonly queuedRuns: ReadonlyArray<{
      readonly run: QueuedRunStatus & { readonly queueHeld?: boolean | undefined };
    }>;
  } | null,
  editingRunId: RunId | null,
): boolean {
  if (workflow === null || editingRunId === null || workflow.activeRun !== null) return false;
  const next = workflow.queuedRuns.find(({ run }) => run.queueHeld !== true)?.run;
  return next?.id === editingRunId && next.editHoldId !== undefined;
}

/** Asks the server to hold the edited message, or to let the hold named `holdId` go. */
export type SetQueuedRunEditHold = (holdId: string, held: boolean) => void;

interface HoldState {
  readonly id: string;
  requested: boolean;
  /** The hold last seen on the run, so losing it (a dropped connection) is noticed. */
  seen: string | undefined;
}

interface ExitWatch<E> {
  readonly runs: QueuedRunsAtom;
  readonly runId: RunId;
  readonly setHold: SetQueuedRunEditHold;
  readonly hold: HoldState;
  readonly onRunLeftQueue: (threadKey: string, edit: E, originalSent: boolean) => void;
  cancel: (() => void) | null;
}

/**
 * Settles a save from `startSave`. False, changing nothing, when the edit was
 * ended or begun again meanwhile. Success ends the edit; failure resumes its
 * exit watch and returns whether the edit survived it.
 */
export type FinishQueuedRunEditSave = (succeeded: boolean) => boolean;

export function makeQueuedRunEditStore<E extends { readonly runId: RunId }>(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly label: string;
  readonly createHoldId: () => string;
}) {
  const { registry } = options;
  const atom = Atom.make<Readonly<Record<string, E>>>({}).pipe(
    Atom.keepAlive,
    Atom.withLabel(options.label),
  );
  const savingAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(
    Atom.keepAlive,
    Atom.withLabel(`${options.label}-saving`),
  );
  // Each begin creates a new watch, so the watch is the edit's identity.
  const watches = new Map<string, ExitWatch<E>>();

  const isSaving = (threadKey: string) => threadKey in registry.get(savingAtom);

  const setSaving = (threadKey: string, saving: boolean) => {
    const current = registry.get(savingAtom);
    if (threadKey in current === saving) return;
    const next = { ...current };
    if (saving) next[threadKey] = true;
    else delete next[threadKey];
    registry.set(savingAtom, next);
  };

  const get = (threadKey: string | null): E | null =>
    threadKey === null ? null : (registry.get(atom)[threadKey] ?? null);

  const write = (threadKey: string, edit: E | null) => {
    const current = registry.get(atom);
    if (edit === null) {
      if (!(threadKey in current)) return;
      const next = { ...current };
      delete next[threadKey];
      registry.set(atom, next);
      return;
    }
    registry.set(atom, { ...current, [threadKey]: edit });
  };

  const unsubscribe = (watch: ExitWatch<E>) => {
    watch.cancel?.();
    watch.cancel = null;
  };

  // Asks once, then again only when a hold it saw is gone, so a server without holds or one that
  // refused is not asked on every update.
  const keepHold = (runs: ReadonlyArray<QueuedRunStatus> | null, watch: ExitWatch<E>) => {
    const run = runs?.find((candidate) => candidate.id === watch.runId);
    if (run === undefined) return;
    const { hold } = watch;
    const wants = run.editHoldId === undefined && (!hold.requested || hold.seen !== undefined);
    hold.seen = run.editHoldId;
    if (!wants) return;
    hold.requested = true;
    watch.setHold(hold.id, true);
  };

  const releaseHold = (watch: ExitWatch<E>) => {
    if (watch.hold.requested) watch.setHold(watch.hold.id, false);
  };

  const subscribe = (threadKey: string, watch: ExitWatch<E>) => {
    const check = (runs: ReadonlyArray<QueuedRunStatus> | null) => {
      if (watches.get(threadKey) !== watch || watch.cancel === null) return;
      if (!runLeftQueue(runs, watch.runId)) {
        keepHold(runs, watch);
        return;
      }
      unsubscribe(watch);
      watches.delete(threadKey);
      const edit = get(threadKey);
      if (edit === null || edit.runId !== watch.runId) return;
      write(threadKey, null);
      const left = runs?.find((run) => run.id === watch.runId);
      watch.onRunLeftQueue(threadKey, edit, left !== undefined && left.status !== "cancelled");
    };
    watch.cancel = registry.subscribe(watch.runs, check);
    check(registry.get(watch.runs));
  };

  const stopWatch = (threadKey: string) => {
    const watch = watches.get(threadKey);
    if (watch === undefined) return;
    unsubscribe(watch);
    watches.delete(threadKey);
  };

  return {
    atom,
    /** Thread keys whose edit has a save in flight. */
    savingAtom,
    get,
    /**
     * Starts an edit in place of any open one and holds its message in the queue. False, changing
     * nothing, while a save is in flight. If the run leaves the queue anyway, now or later, the
     * edit is removed and `onRunLeftQueue` receives it.
     */
    begin(
      threadKey: string,
      edit: E,
      watch: {
        readonly runs: QueuedRunsAtom;
        readonly setHold: SetQueuedRunEditHold;
        /** `originalSent` is false when the run was removed, or steered into another run. */
        readonly onRunLeftQueue: (threadKey: string, edit: E, originalSent: boolean) => void;
      },
    ): boolean {
      if (isSaving(threadKey)) return false;
      const previous = watches.get(threadKey);
      const reopened = previous?.runId === edit.runId;
      stopWatch(threadKey);
      write(threadKey, edit);
      const next: ExitWatch<E> = {
        ...watch,
        runId: edit.runId,
        hold: reopened
          ? previous.hold
          : { id: options.createHoldId(), requested: false, seen: undefined },
        cancel: null,
      };
      watches.set(threadKey, next);
      subscribe(threadKey, next);
      // After the new hold: releasing first could let the queue start the message just opened.
      if (previous !== undefined && !reopened) releaseHold(previous);
      return true;
    },
    update(threadKey: string, f: (edit: E) => E) {
      const edit = get(threadKey);
      if (edit !== null) write(threadKey, f(edit));
    },
    /** Ends the open edit, or returns false without changing state while a save is in flight. */
    end(threadKey: string): boolean {
      if (isSaving(threadKey)) return false;
      const watch = watches.get(threadKey);
      stopWatch(threadKey);
      write(threadKey, null);
      if (watch !== undefined) releaseHold(watch);
      return true;
    },
    /**
     * Claims the open edit for a save, or returns null when there is no edit
     * or a save is in flight. The exit watch pauses so the save's result decides
     * the edit's fate. The claim outlives the edit: the server orders saves by
     * arrival, so an overlapping older save could overwrite a newer one.
     */
    startSave(threadKey: string): FinishQueuedRunEditSave | null {
      const watch = watches.get(threadKey);
      if (watch === undefined || isSaving(threadKey)) return null;
      setSaving(threadKey, true);
      unsubscribe(watch);
      let settled = false;
      return (succeeded) => {
        if (settled) return false;
        settled = true;
        setSaving(threadKey, false);
        if (watches.get(threadKey) !== watch) return false;
        if (succeeded) {
          // The server released the hold with the save.
          stopWatch(threadKey);
          write(threadKey, null);
          return true;
        }
        subscribe(threadKey, watch);
        return watches.get(threadKey) === watch;
      };
    },
  };
}
