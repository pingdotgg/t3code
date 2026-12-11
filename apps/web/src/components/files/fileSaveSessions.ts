import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthFilesystemWriteScope, type EnvironmentId } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { useEffect } from "react";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";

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
  /** `expectedContents` is what the file must still hold, or undefined to write unconditionally. */
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
    expectedContents: string | null | undefined,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  /** The saved contents the editor shows, which a new draft replaces. */
  readonly readBase: (target: FileSaveTarget) => string | null | undefined;
  readonly confirm: (target: FileSaveTarget, contents: string) => boolean;
  /**
   * Shows a failed write until the user or a timeout dismisses it, then calls `onDismissed`.
   * Returns a function that dismisses it early.
   */
  readonly reportFailure: (
    target: FileSaveTarget,
    result: AtomCommandResult<unknown, unknown>,
    onDismissed: () => void,
  ) => () => void;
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
  // What each draft replaces, pinned at its first edit: the file query refetches after
  // workspace mutations, so by save time it can already hold another writer's contents.
  const bases = new Map<string, string | null | undefined>();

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
        const result = await deps.persist(target, contents, base);
        if (result._tag === "Success" && base !== undefined && bases.has(key)) {
          bases.set(key, contents);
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
        // The draft was discarded while this write was in flight.
        if (coordinator.unconfirmedContents === null) return;
        if (visibleFailures.has(key)) return;
        const dismiss = deps.reportFailure(target, result, () => {
          if (visibleFailures.get(key) === dismiss) visibleFailures.delete(key);
        });
        visibleFailures.set(key, dismiss);
      },
      onSettled: () => {
        // A draft kept while the file was unwritable still saves against its base later.
        if (coordinator.unconfirmedContents === null && deps.readUnsaved(target) === null) {
          bases.delete(key);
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
      const dismissFailure = visibleFailures.get(key);
      visibleFailures.delete(key);
      dismissFailure?.();
      sessions.get(key)?.coordinator.discard();
    },
  };
}

function fileSaveKey({ environmentId, cwd, relativePath }: FileSaveTarget): string {
  return `${environmentId}\u0000${cwd}\u0000${relativePath}`;
}

/** A save refused because the file changed on disk since the draft started. */
class FileChangedOnDiskError extends Schema.TaggedError<FileChangedOnDiskError>()(
  "FileChangedOnDiskError",
  { relativePath: Schema.String },
) {}
const isFileChangedOnDisk = Schema.is(FileChangedOnDiskError);

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  subscribeWritable: ({ environmentId }, onWritable) => {
    let writable = readEnvironmentScope(environmentId, AuthFilesystemWriteScope);
    return appAtomRegistry.subscribe(
      environmentSession.sessionStateAtom(environmentId),
      (state) => {
        const next = sessionHasScope(state, AuthFilesystemWriteScope);
        if (next && !writable) onWritable();
        writable = next;
      },
    );
  },
  persist: async ({ environmentId, cwd, relativePath }, contents, expectedContents) => {
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: {
        cwd,
        relativePath,
        contents,
        ...(expectedContents === undefined ? {} : { expectedContents }),
      },
    });
    if (result._tag !== "Success" || result.value.conflict !== true) return result;
    return AsyncResult.failure(Cause.fail(new FileChangedOnDiskError({ relativePath })));
  },
  readBase: ({ environmentId, cwd, relativePath }) =>
    getSavedProjectFileContents(environmentId, cwd, relativePath),
  confirm: ({ environmentId, cwd, relativePath }, contents) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents),
  reportFailure: (target, result, onDismissed) => {
    const failure =
      result._tag === "Failure" && !isAtomCommandInterrupted(result)
        ? squashAtomCommandFailure(result)
        : null;
    if (isFileChangedOnDisk(failure)) {
      const toastId = toastManager.add({
        type: "error",
        title: m(msg("Could not save file")),
        description: m(
          msg("The file changed on disk. Reload to see it and discard your unsaved edits."),
        ),
        actionProps: {
          children: m(msg("Reload")),
          onClick: () => discardFileDraft(target),
        },
        onRemove: onDismissed,
      });
      return () => toastManager.close(toastId);
    }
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
    return () => toastManager.close(toastId);
  },
  readUnsaved: ({ environmentId, cwd, relativePath }) =>
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? null,
});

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

/** Records an unsaved draft; the session reads the contents it replaces before they are overwritten. */
export function changeFileSaveSession(target: FileSaveTarget, contents: string): void {
  fileSaveSessions.change(target, contents);
  setProjectFileQueryData(target.environmentId, target.cwd, target.relativePath, contents);
}

function discardFileDraft(target: FileSaveTarget): void {
  const { environmentId, cwd, relativePath } = target;
  fileSaveSessions.discard(target);
  clearProjectFileQueryData(environmentId, cwd, relativePath);
  appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, relativePath));
}
