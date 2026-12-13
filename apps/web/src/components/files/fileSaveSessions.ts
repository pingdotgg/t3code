import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  AuthFilesystemWriteScope,
  type EnvironmentId,
  ProjectWriteFileError,
  type ProjectWriteFileResult,
} from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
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
  getUnsavedProjectFileQueryData,
  markProjectFileConflict,
  optimisticFileAtom,
} from "./projectFilesQueryState";

export interface FileSaveTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

// The owning thread or even its worktree may be gone. Keep the last closed
// draft reachable without needing to reopen the original path.
export const closedFileDraftsAtom = Atom.make<readonly FileSaveTarget[]>([]).pipe(Atom.keepAlive);
export const reviewedFileDraftAtom = Atom.make<FileSaveTarget | null>(null).pipe(Atom.keepAlive);

export function reviewFileDraft(target: FileSaveTarget | null) {
  appAtomRegistry.set(reviewedFileDraftAtom, target);
}

function forgetClosedDraft(key: string) {
  const closed = appAtomRegistry.get(closedFileDraftsAtom);
  const target = closed.find((item) => fileSaveKey(item) === key);
  if (!target) return;
  toastManager.close(key);
  if (appAtomRegistry.get(reviewedFileDraftAtom) === target) reviewFileDraft(null);
  appAtomRegistry.set(
    closedFileDraftsAtom,
    closed.filter((item) => item !== target),
  );
}

export function discardClosedDraft(target: FileSaveTarget) {
  if (!appAtomRegistry.get(closedFileDraftsAtom).includes(target)) return;
  forgetClosedDraft(fileSaveKey(target));
  clearProjectFileQueryData(target.environmentId, target.cwd, target.relativePath);
}

export function downloadFileDraft(relativePath: string, contents: string) {
  const url = URL.createObjectURL(new Blob([contents], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.download = (relativePath.split(/[\\/]/).at(-1) || "file") + ".draft.txt";
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export type FilePendingListener = (relativePath: string, pending: boolean) => void;

const isProjectWriteFileError = Schema.is(ProjectWriteFileError);

export interface FileSaveSessionDeps {
  readonly debounceMs: number;
  readonly canPersist: (target: FileSaveTarget) => boolean;
  /** Calls `onWritable` each time the target environment regains write access. */
  readonly subscribeWritable: (target: FileSaveTarget, onWritable: () => void) => () => void;
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
  ) => Promise<AtomCommandResult<ProjectWriteFileResult, unknown>> | null;
  readonly confirm: (
    target: FileSaveTarget,
    contents: string,
    revision: string | undefined,
  ) => boolean;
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
  readonly coordinator: FileSaveCoordinator<ProjectWriteFileResult>;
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

  const recover = (
    target: FileSaveTarget,
    coordinator: FileSaveCoordinator<ProjectWriteFileResult>,
  ) => {
    if (!deps.canPersist(target)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved !== null) coordinator.change(unsaved);
  };

  const create = (key: string, target: FileSaveTarget): FileSaveSession => {
    const listeners = new Map<FilePendingListener, number>();
    const coordinator: FileSaveCoordinator<ProjectWriteFileResult> = new FileSaveCoordinator({
      debounceMs: deps.debounceMs,
      // The last surface's listeners outlive it: a flush that settles after
      // the session is released still has to clear the pending marker.
      onPendingChange: (pending) => {
        for (const listener of listeners.keys()) listener(target.relativePath, pending);
      },
      persist: (contents) => (deps.canPersist(target) ? deps.persist(target, contents) : null),
      // A successful write means the file saves again, so an earlier failure is outdated.
      onConfirmed: (contents, result) => {
        const dismissFailure = visibleFailures.get(key);
        visibleFailures.delete(key);
        dismissFailure?.();
        return deps.confirm(target, contents, result.revision);
      },
      // One visible error per file: a draft that keeps failing while the user types does not stack errors.
      onFailed: (result) => {
        const error = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
        if (isProjectWriteFileError(error)) {
          visibleFailures.get(key)?.();
          visibleFailures.delete(key);
          markProjectFileConflict(target.environmentId, target.cwd, target.relativePath, {
            backupPath: error.backupPath,
            failure:
              error.failure === "file_changed" || error.failure === "unsafe_replacement"
                ? error.failure
                : "write_failed",
          });
          return;
        }
        markProjectFileConflict(target.environmentId, target.cwd, target.relativePath, {
          backupPath: undefined,
          failure: "write_failed",
        });
        if (visibleFailures.has(key)) return;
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
          const { environmentId, cwd, relativePath } = target;
          const draft = getUnsavedProjectFileQueryData(environmentId, cwd, relativePath);
          if (draft) {
            visibleFailures.get(key)?.();
            visibleFailures.delete(key);
            appAtomRegistry.update(closedFileDraftsAtom, (closed) => [...closed, target]);
            toastManager.add({
              id: key,
              type: "warning",
              timeout: 0,
              title:
                draft.conflict?.failure !== "file_changed"
                  ? m(msg("Could not save file"))
                  : m(msg`${{ path: relativePath }} changed on disk`),
              description: m(msg("Reopen the file to review your unsaved draft.")),
              actionProps: {
                children: m(msg("Review unsaved draft")),
                onClick: () => reviewFileDraft(target),
              },
            });
          }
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
    forgetClosedDraft(key);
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
    discard(target: FileSaveTarget) {
      const key = fileSaveKey(target);
      visibleFailures.get(key)?.();
      visibleFailures.delete(key);
      sessions.get(key)?.coordinator.discard();
    },
    /** Edits for a file nobody holds open are dropped, so retired editors stay inert. */
    change(target: FileSaveTarget, contents: string): void {
      const session = sessions.get(fileSaveKey(target));
      if (session && session.leases > 0) session.coordinator.change(contents);
    },
  };
}

function fileSaveKey({ environmentId, cwd, relativePath }: FileSaveTarget): string {
  return JSON.stringify([environmentId, cwd, relativePath]);
}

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
  persist: ({ environmentId, cwd, relativePath }, contents) => {
    const draft = getUnsavedProjectFileQueryData(environmentId, cwd, relativePath);
    if (!draft?.data.revision || draft.conflict) return null;
    return runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: { cwd, relativePath, contents, expectedRevision: draft.data.revision },
    });
  },
  confirm: ({ environmentId, cwd, relativePath }, contents, revision) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents, revision),
  reportFailure: (_target, result, onDismissed) => {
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
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.data.contents ?? null,
});

/** Holds the file's save session while the surface is mounted; the last surface to leave flushes. */
export function useFileSaveSession(
  {
    environmentId,
    cwd,
    relativePath,
  }: Omit<FileSaveTarget, "relativePath"> & {
    readonly relativePath: string | null;
  },
  onPendingChange: FilePendingListener,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lease is a mount-scoped external resource; React runs every unmount cleanup before mount setups, so a surface switch flushes before the next surface recovers.
  useEffect(() => {
    if (relativePath === null) return;
    const target = { environmentId, cwd, relativePath };
    return fileSaveSessions.acquire(target, onPendingChange);
  }, [environmentId, cwd, relativePath, onPendingChange]);
}

export function changeFileSaveSession(target: FileSaveTarget, contents: string): void {
  fileSaveSessions.change(target, contents);
}

export function resolveFileSaveConflict(
  target: FileSaveTarget,
  choice: "discard" | "retry" | { overwriteRevision: string },
) {
  const { environmentId, cwd, relativePath } = target;
  const draft = getUnsavedProjectFileQueryData(environmentId, cwd, relativePath);
  if (!draft?.conflict) return;
  if (choice === "discard") {
    fileSaveSessions.discard(target);
    clearProjectFileQueryData(environmentId, cwd, relativePath);
    appAtomRegistry.refresh(getProjectFileQueryAtom(environmentId, cwd, relativePath));
  } else {
    appAtomRegistry.set(optimisticFileAtom(environmentId, cwd, relativePath), {
      saved: false,
      data: choice === "retry" ? draft.data : { ...draft.data, revision: choice.overwriteRevision },
    });
    fileSaveSessions.change(target, draft.data.contents);
  }
}
