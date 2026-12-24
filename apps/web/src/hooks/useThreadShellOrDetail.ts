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
 * The thread's shell row, or its checkout and links from the loaded detail when the lists leave it
 * out, as they do an archived thread. Loading a draft's reserved thread would mark it deleted, so a
 * draft reads as null.
 */
export function useThreadShellOrDetail(ref: ScopedThreadRef) {
  const shell = useQuietThreadShell(ref);
  const isDraft = useComposerDraftStore((store) => store.getDraftThreadByRef(ref) !== null);
  const detail = useThreadStructureValue(
    shell === null && !isDraft ? ref : null,
    selectCheckoutAndLinks,
  );
  return shell ?? detail;
}

/** The thread's linked issues, read as `useThreadShellOrDetail` reads its pull requests. */
export function useThreadIssueLinksOrDetail(ref: ScopedThreadRef) {
  const listed = useThreadIssueLinks(ref);
  const unlisted = useQuietThreadShellSelector(ref, isUnlisted);
  const isDraft = useComposerDraftStore((store) => store.getDraftThreadByRef(ref) !== null);
  const detail = useThreadStructureValue(unlisted && !isDraft ? ref : null, selectIssues);
  return detail ?? listed;
}
