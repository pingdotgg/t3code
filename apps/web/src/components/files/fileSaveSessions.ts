import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthFilesystemWriteScope, type EnvironmentId } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { fileBasename } from "@t3tools/shared/path";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { toastManager } from "~/components/ui/toast";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "~/state/session";

import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getProjectFileQueryAtom,
  getSavedProjectFileContents,
  getUnsavedProjectFileQueryData,
  setProjectFileQueryData,
} from "./projectFilesQueryState";

export interface FileSaveTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

export type FilePendingListener = (relativePath: string, pending: boolean) => void;

export interface FileSaveSessionDeps {
  readonly debounceMs: number;
  readonly canPersist: (target: FileSaveTarget) => boolean;
  /** Calls `onWritable` each time the target environment regains write access. */
  readonly subscribeWritable: (target: FileSaveTarget, onWritable: () => void) => () => void;
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
    expectedContents: string | null | undefined,
    /** False once a discard retired the draft this write saves. */
    isCurrent: () => boolean,
    /** Contents of an earlier write whose reply was lost; tried as the base if `expectedContents` conflicts. */
    unconfirmedBase: string | undefined,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  /** The contents a save must replace, or undefined when saves to this file are unconditional. */
  readonly readBase: (target: FileSaveTarget) => string | null | undefined;
  readonly confirm: (target: FileSaveTarget, contents: string) => boolean;
  /**
   * Shows a failed write until the user or a timeout dismisses it, then calls `onDismissed`.
   * Returns a function that dismisses it early, or undefined when it shows nothing.
   */
  readonly reportFailure: (
    target: FileSaveTarget,
    result: AtomCommandResult<unknown, unknown>,
    onDismissed: () => void,
  ) => (() => void) | undefined;
  readonly readUnsaved: (target: FileSaveTarget) => string | null;
}

interface FileSaveSession {
  readonly coordinator: FileSaveCoordinator;
  /** Lease count per listener; surfaces may share one listener. */
  readonly listeners: Map<FilePendingListener, number>;
  readonly unsubscribeWritable: () => void;
  leases: number;
  /** The last release flushed, and the session stays open until that settles. */
  flushingOnRelease: boolean;
}

/**
 * One save session, so one ordered write queue, per file. A released session
 * stays open until its flush settles, so a surface rejoining meanwhile reuses
 * it instead of racing the flush. A session that cannot write closes at once,
 * and the next one, or regained write access, resumes the unsaved draft.
 */
export function createFileSaveSessions(deps: FileSaveSessionDeps) {
  const sessions = new Map<string, FileSaveSession>();
  /** Dismisses each file's visible failure; it outlives the session that reported it. */
  const visibleFailures = new Map<string, () => void>();
  // The contents a draft was started from, pinned at its first edit: the file
  // query refetches after every workspace mutation, so it can already hold
  // someone else's newer contents by the time the draft saves.
  const bases = new Map<string, string | null | undefined>();
  // Bumped by each discard, so a write that started earlier leaves the next draft alone.
  const generations = new Map<string, number>();
  // A failed write may still have landed (its reply can be lost after the server wrote it), so
  // the file may now hold its contents instead of the pinned base.
  const unconfirmedBases = new Map<string, string>();

  const pinBase = (key: string, target: FileSaveTarget) => {
    if (!bases.has(key)) bases.set(key, deps.readBase(target));
  };

  const recover = (target: FileSaveTarget, coordinator: FileSaveCoordinator) => {
    if (!deps.canPersist(target)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved === null) return;
    pinBase(fileSaveKey(target), target);
    coordinator.change(unsaved);
  };

  const create = (key: string, target: FileSaveTarget): FileSaveSession => {
    const listeners = new Map<FilePendingListener, number>();
    const coordinator: FileSaveCoordinator = new FileSaveCoordinator({
      debounceMs: deps.debounceMs,
      canPersist: () => deps.canPersist(target),
      // The last surface's listeners outlive it: a flush that settles after
      // the session is released still has to clear the pending marker.
      onPendingChange: (pending) => {
        for (const listener of listeners.keys()) listener(target.relativePath, pending);
      },
      persist: async (contents) => {
        const base = bases.get(key);
        const generation = generations.get(key) ?? 0;
        const isCurrent = () => (generations.get(key) ?? 0) === generation;
        const result = await deps.persist(
          target,
          contents,
          base,
          isCurrent,
          unconfirmedBases.get(key),
        );
        if (base === undefined || !isCurrent() || !bases.has(key)) return result;
        if (result._tag === "Success") {
          bases.set(key, contents);
          unconfirmedBases.delete(key);
        } else {
          unconfirmedBases.set(key, contents);
        }
        return result;
      },
      // A successful write means the file saves again, so an earlier failure is outdated.
      onConfirmed: (contents) => {
        const dismissFailure = visibleFailures.get(key);
        visibleFailures.delete(key);
        dismissFailure?.();
        return deps.confirm(target, contents);
      },
      // One visible error per file: a draft that keeps failing while the user types does not stack errors.
      onFailed: (result) => {
        if (visibleFailures.has(key)) return;
        const dismiss = deps.reportFailure(target, result, () => {
          if (visibleFailures.get(key) === dismiss) visibleFailures.delete(key);
        });
        if (dismiss) visibleFailures.set(key, dismiss);
      },
      onSettled: () => {
        // A draft cached while unwritable still needs its base when write access returns.
        if (coordinator.unconfirmedContents === null && deps.readUnsaved(target) === null) {
          bases.delete(key);
          unconfirmedBases.delete(key);
        }
        if (!session.flushingOnRelease) return;
        session.flushingOnRelease = false;
        if (session.leases === 0) {
          if (sessions.get(key) === session) sessions.delete(key);
          session.unsubscribeWritable();
        } else if (coordinator.unconfirmedContents !== null) {
          // A surface rejoined while the release flush failed; retry it once.
          recover(target, coordinator);
        }
      },
    });
    const unsubscribeWritable = deps.subscribeWritable(target, () => recover(target, coordinator));
    const session: FileSaveSession = {
      coordinator,
      listeners,
      unsubscribeWritable,
      leases: 0,
      flushingOnRelease: false,
    };
    return session;
  };

  const acquire = (target: FileSaveTarget, onPendingChange: FilePendingListener): (() => void) => {
    const key = fileSaveKey(target);
    const existing = sessions.get(key);
    const session = existing ?? create(key, target);
    sessions.set(key, session);
    session.leases += 1;
    session.listeners.set(onPendingChange, (session.listeners.get(onPendingChange) ?? 0) + 1);
    if (!existing) recover(target, session.coordinator);
    else if (session.coordinator.unconfirmedContents !== null) {
      onPendingChange(target.relativePath, true);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      session.leases -= 1;
      if (session.leases > 0) {
        const count = (session.listeners.get(onPendingChange) ?? 1) - 1;
        if (count > 0) session.listeners.set(onPendingChange, count);
        else session.listeners.delete(onPendingChange);
        return;
      }
      session.flushingOnRelease = true;
      session.coordinator.flush();
    };
  };

  return {
    /** Holds the file's session open until the returned release runs. */
    acquire,
    /** Edits for a file nobody holds open are dropped, so retired editors stay inert. */
    change(target: FileSaveTarget, contents: string): void {
      const key = fileSaveKey(target);
      const session = sessions.get(key);
      if (!session || session.leases === 0) return;
      pinBase(key, target);
      session.coordinator.change(contents);
    },
    /** Drops the unsaved draft; the next edit starts from the file as read then. */
    discard(target: FileSaveTarget): void {
      const key = fileSaveKey(target);
      bases.delete(key);
      unconfirmedBases.delete(key);
      generations.set(key, (generations.get(key) ?? 0) + 1);
      sessions.get(key)?.coordinator.discard();
    },
  };
}

function fileSaveKey({ environmentId, cwd, relativePath }: FileSaveTarget): string {
  return `${environmentId}\u0000${cwd}\u0000${relativePath}`;
}

/** A save refused because the file changed on disk; its own notice offers Reload. */
class FileChangedOnDiskError extends Schema.TaggedError<FileChangedOnDiskError>()(
  "FileChangedOnDiskError",
  { relativePath: Schema.String },
) {}
const isFileChangedOnDisk = Schema.is(FileChangedOnDiskError);

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  subscribeWritable: ({ environmentId }, onWritable) => {
    const sessionStateAtom = environmentSession.sessionStateAtom(environmentId);
    // A dropped connection keeps the stale grant while waiting, and reconnecting
    // resolves the same grant, so only a settled grant counts as regained access.
    const settledWritable = (state: Parameters<typeof sessionHasScope>[0]) =>
      !state.waiting && sessionHasScope(state, AuthFilesystemWriteScope);
    let writable = settledWritable(appAtomRegistry.get(sessionStateAtom));
    return appAtomRegistry.subscribe(sessionStateAtom, (state) => {
      const next = settledWritable(state);
      if (next && !writable) onWritable();
      writable = next;
    });
  },
  persist: async (target, contents, expectedContents, isCurrent, unconfirmedBase) => {
    const { environmentId, cwd, relativePath } = target;
    const write = (expected: string | null | undefined) =>
      runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
        environmentId,
        input: {
          cwd,
          relativePath,
          contents,
          ...(expected === undefined ? {} : { expectedContents: expected }),
        },
      });
    let result = await write(expectedContents);
    if (
      unconfirmedBase !== undefined &&
      result._tag === "Success" &&
      result.value.conflict === true
    ) {
      result = await write(unconfirmedBase);
    }
    if (result._tag !== "Success" || result.value.conflict !== true) return result;
    // A write that Reload already discarded must not offer a Reload that drops a newer draft,
    // even one retyped to the same text.
    if (
      isCurrent() &&
      getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents === contents
    ) {
      showSaveConflict(target);
    }
    return AsyncResult.failure(Cause.fail(new FileChangedOnDiskError({ relativePath })));
  },
  readBase: ({ environmentId, cwd, relativePath }) =>
    getSavedProjectFileContents(environmentId, cwd, relativePath),
  confirm: ({ environmentId, cwd, relativePath }, contents) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents),
  reportFailure: (_target, result, onDismissed) => {
    if (
      result._tag === "Failure" &&
      !isAtomCommandInterrupted(result) &&
      isFileChangedOnDisk(squashAtomCommandFailure(result))
    ) {
      return undefined;
    }
    let closed = false;
    let dismiss: (() => void) | undefined;
    void getMessages().then((m) => {
      if (closed) return;
      const reason =
        result._tag === "Failure" && !isAtomCommandInterrupted(result)
          ? thrownErrorMessage(squashAtomCommandFailure(result), m)
          : null;
      const toastId = toastManager.add({
        type: "error",
        title: m(msg("Could not save file")),
        description: reason ?? m(msg("Please try again.")),
        onRemove: onDismissed,
      });
      dismiss = () => toastManager.close(toastId);
    });
    return () => {
      closed = true;
      dismiss?.();
    };
  },
  readUnsaved: ({ environmentId, cwd, relativePath }) =>
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? null,
});

const conflictToasts = new Map<string, ReturnType<typeof toastManager.add>>();

function showSaveConflict(target: FileSaveTarget): void {
  const key = fileSaveKey(target);
  void getMessages().then((m) => {
    const previous = conflictToasts.get(key);
    if (previous !== undefined) toastManager.close(previous);
    const id = toastManager.add({
      type: "error",
      title: m(msg`${{ name: fileBasename(target.relativePath) }} changed on disk`),
      description: m(
        msg("Your edits were not saved. Reload to see the current file and discard them."),
      ),
      actionProps: {
        children: m(msg({ context: "verb, reloads a file" })`Reload`),
        onClick: () => {
          toastManager.close(id);
          conflictToasts.delete(key);
          fileSaveSessions.discard(target);
          clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
          appAtomRegistry.refresh(
            getProjectFileQueryAtom(target.environmentId, target.cwd, target.relativePath),
          );
        },
      },
    });
    conflictToasts.set(key, id);
  });
}

/** Holds the file's save session while the surface is mounted; the last surface to leave flushes. */
export function useFileSaveSession(
  { environmentId, cwd, relativePath }: FileSaveTarget,
  onPendingChange: FilePendingListener,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lease is a mount-scoped external resource; React runs every unmount cleanup before mount setups, so a surface switch flushes before the next surface recovers.
  useEffect(
    () => fileSaveSessions.acquire({ environmentId, cwd, relativePath }, onPendingChange),
    [environmentId, cwd, relativePath, onPendingChange],
  );
}

/** Records an unsaved draft; the session pins the saved contents it replaces before they are overwritten. */
export function changeFileSaveSession(target: FileSaveTarget, contents: string): void {
  fileSaveSessions.change(target, contents);
  setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, contents);
}
