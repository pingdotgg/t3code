export interface RetainedCommitDraft {
  readonly refName: string | null;
  readonly commitMessage: string;
  readonly excluded: ReadonlySet<string>;
  readonly createdBranch: string | null | undefined;
}

/** Leaves out every listed file, and keeps out a file excluded before that left the list since. */
export function excludeListedFiles(
  excluded: ReadonlySet<string>,
  files: ReadonlyArray<{ readonly path: string }>,
): ReadonlySet<string> {
  return new Set([...excluded, ...files.map((file) => file.path)]);
}

export function pendingCreatedBranchForDraft(input: {
  readonly retained: RetainedCommitDraft | undefined;
  readonly consumedTransfer: RetainedCommitDraft | undefined;
  readonly selectionBranch: string | null;
}): string | null | undefined {
  return input.retained !== input.consumedTransfer &&
    input.retained?.refName === input.selectionBranch
    ? input.retained.createdBranch
    : undefined;
}

export function reconcileCommitSelectionBranch(input: {
  readonly selectionBranch: string | null;
  readonly statusRefName: string | null;
  readonly isAwaitingBranchFiles: boolean;
  readonly pendingCreatedBranch: string | null | undefined;
}): { readonly nextBranch: string | null; readonly clearExcluded: boolean } | null {
  if (
    input.isAwaitingBranchFiles ||
    input.selectionBranch === input.statusRefName ||
    input.pendingCreatedBranch === null
  ) {
    return null;
  }
  return {
    nextBranch: input.statusRefName,
    clearExcluded: input.pendingCreatedBranch !== input.statusRefName,
  };
}

export function settleRetainedCommitDraft(
  entries: ReadonlyMap<string, RetainedCommitDraft>,
  key: string,
  submitted: RetainedCommitDraft,
  outcome: {
    readonly commitCreated: boolean;
    readonly checkedOutBranch: string | undefined;
    readonly priorCreatedBranch: string | null | undefined;
  },
): ReadonlyMap<string, RetainedCommitDraft> {
  if (entries.get(key) !== submitted) return entries;
  const next = new Map(entries);
  if (outcome.commitCreated) {
    next.delete(key);
  } else {
    next.set(key, {
      ...submitted,
      createdBranch: outcome.checkedOutBranch ?? outcome.priorCreatedBranch,
    });
  }
  return next;
}
