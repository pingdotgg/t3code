const NEW_TASK_DRAFT_PREFIX = "new-task:";

export function newTaskDraftKey(draftId: string): string {
  return `${NEW_TASK_DRAFT_PREFIX}${draftId}`;
}

export function isNewTaskDraftKey(draftKey: string): boolean {
  return draftKey.startsWith(NEW_TASK_DRAFT_PREFIX);
}

/** Thread lists show a new-task draft once it has a project and something to send. */
export function isListedNewTaskDraft<
  TDraft extends {
    readonly project?: unknown;
    readonly text: string;
    readonly attachments: ReadonlyArray<unknown>;
  },
>(
  draftKey: string,
  draft: TDraft,
): draft is TDraft & { readonly project: NonNullable<TDraft["project"]> } {
  return (
    isNewTaskDraftKey(draftKey) &&
    draft.project !== undefined &&
    (draft.text.trim().length > 0 || draft.attachments.length > 0)
  );
}

export function restoredNewTaskDraftKey(messageId: string): string {
  return newTaskDraftKey(`restored-${messageId}`);
}

export function parseLegacyNewTaskDraftKey(
  draftKey: string,
): { readonly environmentId: string; readonly projectId: string } | null {
  if (!isNewTaskDraftKey(draftKey)) {
    return null;
  }
  const scope = draftKey.slice(NEW_TASK_DRAFT_PREFIX.length);
  const separator = scope.lastIndexOf(":");
  if (separator <= 0 || separator === scope.length - 1) {
    return null;
  }
  return { environmentId: scope.slice(0, separator), projectId: scope.slice(separator + 1) };
}
