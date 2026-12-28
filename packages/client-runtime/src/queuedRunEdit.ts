import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
/**
 * One watcher per edit handles "run left the queue" exactly once, wherever the user is in the app.
 * The store also owns the edit's save, which outlives the view that started it, and the server-side
 * hold that keeps the queue from sending the message mid-edit.
 */
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComposerContextRecord } from "@t3tools/contracts/composerContext";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { HoldQueuedRunForEditInput } from "./operations/commands.ts";
import { EnvironmentRpcUnavailableError, isLostTransportCause } from "./rpc/client.ts";
import { type AtomCommand, runAtomCommand } from "./state/runtime.ts";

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

/** `unsupported` is a server without holds, where an edit opens as it always did. */
export type QueuedRunEditHoldAnswer = "accepted" | "refused" | "unreachable" | "unsupported";

/** Holds or releases one queued message, and tells when the environment has a new connection. */
export interface QueuedRunEditHolder {
  readonly set: (holdId: string, held: boolean) => Promise<QueuedRunEditHoldAnswer>;
  readonly sessionGeneration: Atom.Atom<number>;
}

/** The server's agreement to keep a message queued, without which its edit does not open. */
export interface QueuedRunEditHold extends QueuedRunEditHolder {
  readonly id: string;
}

const HOLD_RETRY_MS = 2_000;
const HOLD_RELEASE_ATTEMPTS = 5;
const isUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** Holds or releases one queued message through the client's own command. */
export function makeQueuedRunEditHolder<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly command: AtomCommand<
    {
      readonly environmentId: EnvironmentId;
      readonly input: Omit<HoldQueuedRunForEditInput, "commandId">;
    },
    boolean,
    E
  >;
  readonly sessionGenerationAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
}): QueuedRunEditHolder {
  const { registry, command, environmentId, threadId, runId } = input;
  return {
    sessionGeneration: input.sessionGenerationAtom(environmentId),
    set: async (holdId, held) => {
      const result = await runAtomCommand(
        registry,
        command,
        { environmentId, input: { threadId, runId, holdId, held } },
        { reportFailure: false },
      );
      if (result._tag === "Success") return result.value ? "accepted" : "refused";
      return isLostTransportCause(result.cause) ||
        result.cause.reasons.some((reason) => reason._tag === "Fail" && isUnavailable(reason.error))
        ? "unreachable"
        : "unsupported";
    },
  };
}

interface ExitWatch<E> {
  readonly runs: QueuedRunsAtom;
  readonly runId: RunId;
  /** Null for an edit of a message that already left the queue, which only settles. */
  readonly hold: QueuedRunEditHold | null;
  /** The hold last seen on the run, so losing it (a dropped connection) is noticed. */
  seen: string | undefined;
  /** The last claim made after opening, while the server has not answered it. */
  claiming: Promise<unknown> | null;
  readonly onRunLeftQueue: (threadKey: string, edit: E, originalSent: boolean) => void;
  cancel: (() => void) | null;
  stopSession: (() => void) | null;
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
  /** Unique to this window or app; it starts every hold id made here. */
  readonly createClientId: () => string;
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
  // A hold outlives its edit until the server answers, so an ended edit's id must stay ours.
  let clientId: string | undefined;
  let holdCount = 0;
  const ownPrefix = () => `${(clientId ??= options.createClientId())}:`;
  const acquiring = new Set<string>();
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

  /** Another window or device is editing this queued message. */
  const isHeldElsewhere = (run: { readonly editHoldId?: string | undefined }) =>
    run.editHoldId !== undefined && !run.editHoldId.startsWith(ownPrefix());

  // Asks again for a hold the server may drop: it lasts only as long as the connection it came over.
  const claim = (watch: ExitWatch<E>) => {
    if (watch.hold === null) return;
    const claiming = watch.hold.set(watch.hold.id, true).then(() => {
      if (watch.claiming === claiming) watch.claiming = null;
    });
    watch.claiming = claiming;
  };

  const keepHold = (runs: ReadonlyArray<QueuedRunStatus> | null, watch: ExitWatch<E>) => {
    const run = runs?.find((candidate) => candidate.id === watch.runId);
    if (run === undefined) return;
    const lost = run.editHoldId === undefined && watch.seen !== undefined;
    watch.seen = run.editHoldId;
    if (lost) claim(watch);
  };

  // The server also releases it after the connection closes, so this only outlasts a passing error.
  const releaseHold = (
    { hold, runs, runId }: Pick<ExitWatch<E>, "hold" | "runs" | "runId">,
    attemptsLeft = HOLD_RELEASE_ATTEMPTS,
  ) => {
    if (hold === null) return;
    void hold.set(hold.id, false).then((answer) => {
      if (answer === "accepted" || answer === "unsupported" || attemptsLeft <= 1) return;
      // oxlint-disable-next-line effecttsgo/global-timers -- the store is a plain registry object that runs outside an Effect fiber
      setTimeout(() => {
        const current = registry.get(runs);
        const run = current?.find((candidate) => candidate.id === runId);
        if (current === null || (run?.status === "queued" && run.editHoldId === hold.id))
          releaseHold({ hold, runs, runId }, attemptsLeft - 1);
      }, HOLD_RETRY_MS);
    });
  };

  const stopWatch = (threadKey: string) => {
    const watch = watches.get(threadKey);
    if (watch === undefined) return;
    unsubscribe(watch);
    watch.stopSession?.();
    watches.delete(threadKey);
  };

  const subscribe = (threadKey: string, watch: ExitWatch<E>) => {
    const check = (runs: ReadonlyArray<QueuedRunStatus> | null) => {
      if (watches.get(threadKey) !== watch || watch.cancel === null) return;
      if (!runLeftQueue(runs, watch.runId)) {
        keepHold(runs, watch);
        return;
      }
      stopWatch(threadKey);
      const edit = get(threadKey);
      if (edit === null || edit.runId !== watch.runId) return;
      write(threadKey, null);
      const left = runs?.find((run) => run.id === watch.runId);
      // A failed run may have ended before the agent read it, so it does not count as sent.
      const originalSent =
        left !== undefined && left.status !== "cancelled" && left.status !== "failed";
      watch.onRunLeftQueue(threadKey, edit, originalSent);
    };
    watch.cancel = registry.subscribe(watch.runs, check);
    check(registry.get(watch.runs));
  };

  return {
    atom,
    /** Thread keys whose edit has a save in flight. */
    savingAtom,
    get,
    /** Names the open edit's hold, which a save must own when the message is held. */
    holdId: (threadKey: string) => watches.get(threadKey)?.hold?.id,
    isHeldElsewhere,
    /** True once the agent is free and only the edit open here keeps its message from being sent. */
    holdsIdleAgent(
      workflow: {
        readonly activeRun: unknown;
        readonly usageLimited: boolean;
        readonly queuedRuns: ReadonlyArray<{
          readonly run: QueuedRunStatus & { readonly queueHeld?: boolean | undefined };
        }>;
      } | null,
      runId: RunId | null,
    ): boolean {
      if (workflow === null || runId === null) return false;
      if (workflow.activeRun !== null || workflow.usageLimited) return false;
      const next = workflow.queuedRuns.find(({ run }) => run.queueHeld !== true)?.run;
      return next?.id === runId && next.editHoldId !== undefined && !isHeldElsewhere(next);
    },
    /**
     * Asks the server to keep a message queued before its edit opens: until then the original could
     * be sent under the user's hands. `busy` when the thread is already opening or saving an edit.
     */
    async acquireHold(
      threadKey: string,
      runId: RunId,
      holder: QueuedRunEditHolder,
    ): Promise<QueuedRunEditHold | "refused" | "unreachable" | "busy"> {
      if (isSaving(threadKey) || acquiring.has(threadKey)) return "busy";
      const open = watches.get(threadKey);
      if (open?.runId === runId && open.hold !== null) return open.hold;
      acquiring.add(threadKey);
      const hold = { ...holder, id: `${ownPrefix()}${++holdCount}` };
      let answer: QueuedRunEditHoldAnswer;
      let reconnected: boolean;
      const stop = registry.subscribe(holder.sessionGeneration, () => {
        reconnected = true;
      });
      do {
        reconnected = false;
        answer = await holder.set(hold.id, true);
      } while (reconnected && (answer === "accepted" || answer === "unreachable"));
      stop();
      acquiring.delete(threadKey);
      return answer === "refused" || answer === "unreachable" ? answer : hold;
    },
    /**
     * Starts an edit in place of any open one. False, changing nothing, while a save is in flight.
     * If the run leaves the queue anyway, now or later, the edit is removed and `onRunLeftQueue`
     * receives it.
     */
    begin(
      threadKey: string,
      edit: E,
      watch: {
        readonly runs: QueuedRunsAtom;
        readonly hold: QueuedRunEditHold | null;
        /** `originalSent` is false when the run was removed, failed, or steered into another run. */
        readonly onRunLeftQueue: (threadKey: string, edit: E, originalSent: boolean) => void;
      },
    ): boolean {
      if (isSaving(threadKey)) {
        releaseHold({ ...watch, runId: edit.runId });
        return false;
      }
      const previous = watches.get(threadKey);
      stopWatch(threadKey);
      write(threadKey, edit);
      const next: ExitWatch<E> = {
        ...watch,
        runId: edit.runId,
        seen: undefined,
        claiming: null,
        cancel: null,
        stopSession: null,
      };
      watches.set(threadKey, next);
      if (watch.hold !== null) {
        // A better route or a reconnect brings a new connection, and the hold must move to it. During
        // a save it would outlive the edit; a save that fails claims it again.
        next.stopSession = registry.subscribe(watch.hold.sessionGeneration, () => {
          if (!isSaving(threadKey)) claim(next);
        });
      }
      subscribe(threadKey, next);
      if (previous !== undefined && previous.hold?.id !== watch.hold?.id) releaseHold(previous);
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
          // The server released the hold with the save, unless a claim made before it lands later.
          void watch.claiming?.then(() => releaseHold(watch));
          stopWatch(threadKey);
          write(threadKey, null);
          return true;
        }
        claim(watch);
        subscribe(threadKey, watch);
        return watches.get(threadKey) === watch;
      };
    },
  };
}
