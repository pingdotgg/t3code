import * as Atom from "effect/reactivity/Atom";

export interface RetainedCommitDraft {
  readonly refName: string | null;
  readonly commitMessage: string;
  readonly excluded: ReadonlySet<string>;
  readonly createdBranch: string | null | undefined;
}

export const retainedDraftsAtom = Atom.make<ReadonlyMap<string, RetainedCommitDraft>>(
  new Map(),
).pipe(Atom.keepAlive);

export function retainedCommitDraftKey(environmentId: string, cwd: string): string {
  return `${environmentId}\u0000${cwd}`;
}

export function clearRetainedCommitDraft(
  entries: ReadonlyMap<string, RetainedCommitDraft>,
  key: string,
  expected?: RetainedCommitDraft,
): ReadonlyMap<string, RetainedCommitDraft> {
  if (expected === undefined || entries.get(key) !== expected) return entries;
  const next = new Map(entries);
  next.delete(key);
  return next;
}

export function shouldClearRetainedCommitDraft(input: {
  readonly action: string;
  readonly phase: string | null;
  readonly commitCreated: boolean;
}): boolean {
  return (
    input.commitCreated ||
    ((input.action === "commit_push" || input.action === "commit_push_pr") &&
      (input.phase === "push" || input.phase === "pr"))
  );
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
