import * as Atom from "effect/reactivity/Atom";

export interface RetainedCommitDraft {
  readonly refName: string | null;
  readonly excluded: ReadonlySet<string>;
  readonly commitMessage: string;
  readonly createdBranch: string | null | undefined;
}

export const retainedCommitDraftAtom = Atom.make<ReadonlyMap<string, RetainedCommitDraft>>(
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
