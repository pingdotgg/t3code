export interface UnsentLineCommentStore<Draft> {
  readonly get: (environmentId: string, scope: string) => Draft | undefined;
  readonly set: (environmentId: string, scope: string, draft: Draft) => void;
  readonly delete: (environmentId: string, scope: string) => void;
}

const environmentClears: Array<(environmentId: string) => void> = [];

function environmentPrefix(environmentId: string) {
  return `${JSON.stringify(environmentId)}:`;
}

/**
 * Holds line comments that were typed and not sent, one per scope, so the view that shows them
 * can close without losing the text. Only the most recently written scopes are kept, so comments
 * that are never finished cannot pile up for as long as the app runs.
 */
export function createUnsentLineCommentStore<Draft>(limit = 50): UnsentLineCommentStore<Draft> {
  const drafts = new Map<string, Draft>();
  environmentClears.push((environmentId) => {
    const prefix = environmentPrefix(environmentId);
    for (const key of drafts.keys()) {
      if (key.startsWith(prefix)) drafts.delete(key);
    }
  });
  return {
    get: (environmentId, scope) => drafts.get(environmentPrefix(environmentId) + scope),
    set: (environmentId, scope, draft) => {
      const key = environmentPrefix(environmentId) + scope;
      drafts.delete(key);
      drafts.set(key, draft);
      if (drafts.size <= limit) return;
      for (const oldest of drafts.keys()) {
        drafts.delete(oldest);
        break;
      }
    },
    delete: (environmentId, scope) => {
      drafts.delete(environmentPrefix(environmentId) + scope);
    },
  };
}

/** Removing an environment drops the comments typed on it, in every store. */
export function clearUnsentLineCommentsEnvironment(environmentId: string) {
  for (const clear of environmentClears) clear(environmentId);
}
