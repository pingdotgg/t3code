import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useComposerDraftStore } from "../composerDraftStore";
import {
  useQuietThreadShell,
  useQuietThreadShellSelector,
  useThreadIssueLinks,
  useThreadStructureValue,
} from "../state/entities";

const selectCheckoutAndLinks = (structure: ThreadStructure | null) => {
  if (structure === null) return null;
  const { thread } = structure;
  return {
    id: thread.id,
    projectId: thread.projectId,
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    pullRequests: thread.pullRequests ?? [],
    linkedPullRequest: thread.linkedPullRequest ?? null,
    branchPullRequest: thread.branchPullRequest ?? null,
    issues: thread.issues ?? [],
  };
};

const selectIssues = (structure: ThreadStructure | null) => structure?.thread.issues;
const isUnlisted = (shell: object | null) => shell === null;

/**
 * The ref whose loaded detail stands in for a missing shell row. Loading a draft's reserved thread
 * would mark it deleted, so a draft has none. The drafts are searched here, not in the selector,
 * which runs on every composer edit.
 */
function useUnlistedThreadRef(ref: ScopedThreadRef, unlisted: boolean): ScopedThreadRef | null {
  const drafts = useComposerDraftStore((store) =>
    unlisted ? store.draftThreadsByThreadKey : null,
  );
  if (drafts === null) return null;
  const isDraft = Object.values(drafts).some(
    (draft) => draft.environmentId === ref.environmentId && draft.threadId === ref.threadId,
  );
  return isDraft ? null : ref;
}

/**
 * The thread's shell row, and `thread`: that row, or the checkout and links from the loaded detail
 * when the lists leave the thread out, as they do an archived one.
 */
export function useThreadShellOrDetail(ref: ScopedThreadRef) {
  const shell = useQuietThreadShell(ref);
  const unlistedRef = useUnlistedThreadRef(ref, shell === null);
  const detail = useThreadStructureValue(unlistedRef, selectCheckoutAndLinks);
  return { shell, thread: shell ?? detail };
}

/** The thread's linked issues, read as `useThreadShellOrDetail` reads its pull requests. */
export function useThreadIssueLinksOrDetail(ref: ScopedThreadRef) {
  const listed = useThreadIssueLinks(ref);
  const unlistedRef = useUnlistedThreadRef(ref, useQuietThreadShellSelector(ref, isUnlisted));
  const detail = useThreadStructureValue(unlistedRef, selectIssues);
  return detail ?? listed;
}
