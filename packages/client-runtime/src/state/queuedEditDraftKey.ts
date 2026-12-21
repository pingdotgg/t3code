/** The mobile clients edit a queued message in a draft of its own, so the thread's draft survives. */
export const QUEUED_EDIT_DRAFT_MARKER = "~queued-edit~";

export function queuedEditDraftKey(threadKey: string, runId: string): string {
  return `${threadKey}${QUEUED_EDIT_DRAFT_MARKER}${runId}`;
}

/** The draft keys a thread owns: its own, its queued edits', and any under `ownedPrefixes`. */
export function threadOwnedDraftKeys(
  keys: Iterable<string>,
  threadKey: string,
  ownedPrefixes: ReadonlyArray<string> = [],
): string[] {
  const prefixes = [queuedEditDraftKey(threadKey, ""), ...ownedPrefixes];
  return [...keys].filter(
    (key) => key === threadKey || prefixes.some((prefix) => key.startsWith(prefix)),
  );
}
