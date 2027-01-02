export interface UnsentLineCommentStore<Draft> {
  readonly get: (scope: string) => Draft | undefined;
  readonly set: (scope: string, draft: Draft) => void;
  readonly delete: (scope: string) => void;
}

/**
 * Holds line comments that were typed and not sent, one per scope, so the view that shows them
 * can close without losing the text. Only the most recently written scopes are kept, so comments
 * that are never finished cannot pile up for as long as the app runs.
 */
export function createUnsentLineCommentStore<Draft>(limit = 50): UnsentLineCommentStore<Draft> {
  const drafts = new Map<string, Draft>();
  return {
    get: (scope) => drafts.get(scope),
    set: (scope, draft) => {
      drafts.delete(scope);
      drafts.set(scope, draft);
      if (drafts.size <= limit) return;
      for (const oldest of drafts.keys()) {
        drafts.delete(oldest);
        break;
      }
    },
    delete: (scope) => {
      drafts.delete(scope);
    },
  };
}
