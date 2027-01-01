import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export interface UnsentLineComment<Anchor> {
  readonly anchor: Anchor;
  readonly text: string;
}

/** The comment being written in one file or diff view. Nothing re-renders when it changes. */
export interface UnsentLineCommentSlot<Anchor> {
  readonly read: () => UnsentLineComment<Anchor> | undefined;
  readonly save: (comment: UnsentLineComment<Anchor>) => void;
  /** Moves the comment if it still has this text. Another view may have saved a different one. */
  readonly move: (comment: UnsentLineComment<Anchor>) => void;
  /** Drops the comment if it still has this text. */
  readonly forget: (text: string) => void;
  readonly discard: () => void;
}

// Abandoned comments must not pile up for as long as the app runs.
const MAX_UNSENT_COMMENTS = 50;

const clearEnvironmentOf = new Set<(environmentId: EnvironmentId) => void>();

/** Comments kept for the session, because a view unmounts when another one is shown. */
export function createUnsentLineComments<Anchor>() {
  const comments = new Map<
    string,
    UnsentLineComment<Anchor> & { readonly environmentId: EnvironmentId | undefined }
  >();
  clearEnvironmentOf.add((environmentId) => {
    for (const [key, comment] of comments) {
      if (comment.environmentId === environmentId) comments.delete(key);
    }
  });
  return {
    slot: (
      environmentId: EnvironmentId | undefined,
      viewKey: string,
    ): UnsentLineCommentSlot<Anchor> => {
      const key = JSON.stringify([environmentId, viewKey]);
      const read = () => comments.get(key);
      const discard = () => void comments.delete(key);
      return {
        read,
        discard,
        save: ({ anchor, text }) => {
          // Added again at the end, so the first one is always the one left alone longest.
          comments.delete(key);
          if (!text) return;
          comments.set(key, { anchor, text, environmentId });
          const [oldest] = comments.keys();
          if (comments.size > MAX_UNSENT_COMMENTS && oldest !== undefined) comments.delete(oldest);
        },
        move: ({ anchor, text }) => {
          if (read()?.text === text) comments.set(key, { anchor, text, environmentId });
        },
        forget: (text) => {
          if (read()?.text === text) discard();
        },
      };
    },
  };
}

/** For an environment the user removed. A disconnected one keeps its comments. */
export function clearUnsentLineCommentsEnvironment(environmentId: EnvironmentId) {
  for (const clear of clearEnvironmentOf) clear(environmentId);
}
