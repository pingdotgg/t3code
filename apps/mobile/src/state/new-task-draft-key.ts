const NEW_TASK_DRAFT_PREFIX = "new-task:";
const MAX_REMOVED_DRAFT_ENVIRONMENTS = 128;

type ComposerDraftEnvironmentReader = (draftKey: string) => string | undefined;

let readComposerDraftEnvironment: ComposerDraftEnvironmentReader | null = null;
const removedComposerDraftEnvironments = new Map<string, string>();

export function registerComposerDraftEnvironmentReader(
  reader: ComposerDraftEnvironmentReader | null,
): void {
  readComposerDraftEnvironment = reader;
}

export function recordRemovedComposerDraftEnvironment(
  draftKey: string,
  environmentId: string,
): void {
  if (removedComposerDraftEnvironments.has(draftKey)) {
    removedComposerDraftEnvironments.delete(draftKey);
  }
  removedComposerDraftEnvironments.set(draftKey, environmentId);
  if (removedComposerDraftEnvironments.size > MAX_REMOVED_DRAFT_ENVIRONMENTS) {
    const oldest = removedComposerDraftEnvironments.keys().next().value;
    if (oldest !== undefined) removedComposerDraftEnvironments.delete(oldest);
  }
}

export function clearRemovedComposerDraftEnvironment(draftKey: string): void {
  removedComposerDraftEnvironments.delete(draftKey);
}

export function resetRemovedComposerDraftEnvironmentsForTests(): void {
  removedComposerDraftEnvironments.clear();
}

export function resolveComposerDraftEnvironment(draftKey: string): string | undefined {
  return (
    readComposerDraftEnvironment?.(draftKey) ??
    removedComposerDraftEnvironments.get(draftKey) ??
    parseLegacyNewTaskDraftKey(draftKey)?.environmentId
  );
}

export function newTaskDraftKey(draftId: string): string {
  return `${NEW_TASK_DRAFT_PREFIX}${draftId}`;
}

export function isNewTaskDraftKey(draftKey: string): boolean {
  return draftKey.startsWith(NEW_TASK_DRAFT_PREFIX);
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
