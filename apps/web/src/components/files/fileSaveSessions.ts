import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthFilesystemWriteScope,
  type EnvironmentId,
  ProjectWriteFileError,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  isAtomCommandOutcomeUnknown,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";
import { useEffect } from "react";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { isMacPlatform } from "~/lib/utils";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "~/state/session";

import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getProjectFileQueryAtom,
  getUnsavedProjectFile,
  hasUnsavedProjectFile,
  updateUnsavedProjectFile,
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
  ) => Promise<AtomCommandResult<unknown, unknown>>;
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

  const recover = (target: FileSaveTarget, coordinator: FileSaveCoordinator) => {
    if (!deps.canPersist(target)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved !== null) coordinator.change(unsaved);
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
      persist: (contents) => deps.persist(target, contents),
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
        // An open panel asks which text to keep. A closed one cannot, so that failure shows here.
        if (session.leases > 0 && isChangedOnDisk(result)) return;
        const dismiss = deps.reportFailure(target, result, () => {
          if (visibleFailures.get(key) === dismiss) visibleFailures.delete(key);
        });
        visibleFailures.set(key, dismiss);
      },
      onSettled: () => {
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
      const session = sessions.get(fileSaveKey(target));
      if (session && session.leases > 0) session.coordinator.change(contents);
    },
    /** Saves the file's unsaved draft at once, also when no surface holds the file open. */
    save(target: FileSaveTarget, onPendingChange: FilePendingListener): void {
      const release = acquire(target, onPendingChange);
      const session = sessions.get(fileSaveKey(target));
      if (session) {
        recover(target, session.coordinator);
        session.coordinator.flush();
      }
      release();
    },
    /** Saves one open file's draft immediately instead of waiting for the debounce. */
    flush(target: FileSaveTarget): void {
      sessions.get(fileSaveKey(target))?.coordinator.flush();
    },
    /** Saves every open file's draft now instead of after the debounce. */
    flushAll(): void {
      for (const session of sessions.values()) session.coordinator.flush();
    },
    /** Whether a running save sends text that the person has changed since. */
    isWritingOlderDraft(): boolean {
      return [...sessions.values()].some((session) => session.coordinator.isWritingOlderDraft);
    },
    /** Forgets the file's unsaved draft and its visible failure. */
    discard(target: FileSaveTarget): void {
      const key = fileSaveKey(target);
      sessions.get(key)?.coordinator.discard();
      visibleFailures.get(key)?.();
      visibleFailures.delete(key);
    },
  };
}

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

function isChangedOnDisk(result: AtomCommandResult<unknown, unknown>): boolean {
  if (result._tag === "Success") return false;
  const error = squashAtomCommandFailure(result);
  return isProjectWriteFileError(error) && error.failure === "changed_on_disk";
}

function fileSaveKey({ environmentId, cwd, relativePath }: FileSaveTarget): string {
  return `${environmentId}\u0000${cwd}\u0000${relativePath}`;
}

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId, cwd, relativePath }) => {
    if (!readEnvironmentScope(environmentId, AuthFilesystemWriteScope)) return false;
    const unsaved = getUnsavedProjectFile(environmentId, cwd, relativePath);
    return !unsaved?.changedOnDisk || unsaved.replaces === null;
  },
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
  persist: async ({ environmentId, cwd, relativePath }, contents) => {
    const unsaved = getUnsavedProjectFile(environmentId, cwd, relativePath);
    // Without a draft there is nothing to save, and nothing that says what a save may replace.
    if (unsaved === null) return AsyncResult.success(undefined);
    const { replaces } = unsaved;
    const result = await runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: {
        cwd,
        relativePath,
        contents,
        ...(replaces === null ? {} : { ifRevisions: replaces }),
      },
    });
    if (result._tag === "Success") return result;
    if (replaces === null) {
      // The person's decision covers one save, so the question is open again.
      updateUnsavedProjectFile(environmentId, cwd, relativePath, { replaces: [] });
    } else if (isChangedOnDisk(result)) {
      updateUnsavedProjectFile(environmentId, cwd, relativePath, { changedOnDisk: true });
      appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, relativePath));
    } else if (isAtomCommandInterrupted(result) || isAtomCommandOutcomeUnknown(result)) {
      // The save may have arrived without an answer, and must not look like somebody else's change.
      updateUnsavedProjectFile(environmentId, cwd, relativePath, {
        replaces: [...replaces, fileContentRevision(contents)],
      });
    }
    return result;
  },
  confirm: ({ environmentId, cwd, relativePath }, contents) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents),
  reportFailure: ({ relativePath }, result, onDismissed) => {
    const reason = isChangedOnDisk(result)
      ? m(
          msg(
            "{path} changed on disk while you were editing. Open it again to choose which version to keep.",
            { path: relativePath },
          ),
        )
      : result._tag === "Failure" && !isAtomCommandInterrupted(result)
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
    getUnsavedProjectFile(environmentId, cwd, relativePath)?.data.contents ?? null,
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

export function changeFileSaveSession(target: FileSaveTarget, contents: string): void {
  fileSaveSessions.change(target, contents);
}

function flushFileSaveSession(target: FileSaveTarget): void {
  fileSaveSessions.flush(target);
}

export function flushAllFileSaveSessions(): void {
  fileSaveSessions.flushAll();
}

export function flushOnFileSaveShortcut(
  event: {
    readonly key: string;
    readonly metaKey: boolean;
    readonly ctrlKey: boolean;
    readonly altKey: boolean;
    readonly shiftKey: boolean;
    readonly nativeEvent?: { readonly isComposing?: boolean };
    preventDefault(): void;
    stopPropagation(): void;
  },
  target: FileSaveTarget,
): void {
  if (event.nativeEvent?.isComposing || event.altKey || event.shiftKey) return;
  const mac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
  if (
    event.key.toLowerCase() !== "s" ||
    !(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)
  ) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  flushFileSaveSession(target);
}

/** The person decided that their text wins, whatever the file holds by now. The question stays until the answer. */
export function saveOverChangedFile(
  target: FileSaveTarget,
  onPendingChange: FilePendingListener,
): void {
  updateUnsavedProjectFile(target.environmentId, target.cwd, target.relativePath, {
    replaces: null,
  });
  fileSaveSessions.save(target, onPendingChange);
}

/** The person takes the text on disk, and their own is dropped. */
export function dropFileDraft(target: FileSaveTarget): void {
  fileSaveSessions.discard(target);
  clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
}

// A reload drops every draft, so save now and ask while one is not saved. No question on desktop,
// where a prevented unload keeps the window open without a word.
if (typeof window !== "undefined") {
  window.addEventListener?.("beforeunload", (event) => {
    fileSaveSessions.flushAll();
    if (window.desktopBridge !== undefined) return;
    // An edit taken back counts as saved, but not while its own save can still reach the file.
    if (hasUnsavedProjectFile() || fileSaveSessions.isWritingOlderDraft()) event.preventDefault();
  });
}
