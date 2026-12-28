import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useRightPanelStore } from "~/rightPanelStore";
import { studioTabSharedWith } from "~/rightPanelStudioSharing.logic";
import { readThreadShell, readVisibleThreadShells } from "~/state/entities";

import { studioTabOwnerKey, studioTabSurfaceId } from "./studioStore";

/** A Studio tab's owner and surface id, from its scope; null for a Studio window's scope. */
export function studioTabOfScope(
  scope: string,
): { readonly owner: ScopedThreadRef; readonly surfaceId: `studio:${string}` } | null {
  const ownerKey = studioTabOwnerKey(scope);
  const owner = ownerKey === null ? null : parseScopedThreadKey(ownerKey);
  const surfaceId = studioTabSurfaceId(scope);
  return owner && surfaceId ? { owner, surfaceId } : null;
}

/** Threads `scope`'s tab is shared with, as thread refs. */
export function studioScopeSharedWith(
  byThreadKey: ReturnType<typeof useRightPanelStore.getState>["byThreadKey"],
  scope: string,
): ScopedThreadRef[] {
  const ownerKey = studioTabOwnerKey(scope);
  const surfaceId = studioTabSurfaceId(scope);
  if (ownerKey === null || surfaceId === null) return [];
  return studioTabSharedWith(byThreadKey, ownerKey, surfaceId).flatMap((key) => {
    const ref = parseScopedThreadKey(key);
    return ref ? [ref] : [];
  });
}

const SHARE_CANDIDATE_LIMIT = 30;

/**
 * Live threads of `environmentId` that are not in `exclude`, most recently updated first: the
 * choices for sharing a Studio tab or window, or for using a window with a thread.
 */
export function studioThreadCandidates(
  environmentId: string,
  exclude: ReadonlyArray<string>,
  shells: ReadonlyArray<EnvironmentThreadShell> = readVisibleThreadShells(),
): EnvironmentThreadShell[] {
  return shells
    .filter(
      (shell) =>
        shell.environmentId === environmentId &&
        shell.archivedAt === null &&
        shell.deletedAt == null &&
        !exclude.includes(shell.id),
    )
    .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, SHARE_CANDIDATE_LIMIT);
}

/** Threads the owner's tab can be shared with: those of its environment that don't show it. */
export function studioShareCandidates(
  owner: ScopedThreadRef,
  sharedWith: ReadonlyArray<ScopedThreadRef>,
  shells: ReadonlyArray<EnvironmentThreadShell> = readVisibleThreadShells(),
): EnvironmentThreadShell[] {
  return studioThreadCandidates(
    owner.environmentId,
    [owner.threadId, ...sharedWith.map((ref) => ref.threadId)],
    shells,
  );
}

export function shareStudioTab(scope: string, target: ScopedThreadRef): void {
  const tab = studioTabOfScope(scope);
  if (tab) useRightPanelStore.getState().shareStudio(tab.owner, tab.surfaceId, target);
}

export function stopSharingStudioTab(scope: string, target: ScopedThreadRef): void {
  const tab = studioTabOfScope(scope);
  if (tab) useRightPanelStore.getState().unshareStudio(tab.owner, tab.surfaceId, target);
}

/** The title of the thread that owns a shared tab, by its thread key; null while unknown. */
export function studioTabOwnerTitle(ownerKey: string): string | null {
  const owner = parseScopedThreadKey(ownerKey);
  return owner ? (readThreadShell(owner)?.title ?? null) : null;
}
