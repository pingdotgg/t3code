import { useEffect, useState } from "react";

import { isEditableFocused } from "~/lib/editableFocus";

// Switching threads or panel tabs unmounts a diff, so the comment being typed on it is saved here.
const savedComments = new Map<string, { comment: unknown; text: string }>();

function saveLineComment(scope: string, comment: unknown, text: string) {
  if (comment === null || text.trim() === "") savedComments.delete(scope);
  else savedComments.set(scope, { comment, text });
}

/** One view's box for a comment: its text, and what decides whether it takes the keyboard. */
const newBox = (text = "", isSaved = false) => ({ text, isSaved, hadFocus: false });

function readLineComment<Comment>(scope: string) {
  const saved = savedComments.get(scope);
  return {
    scope,
    comment: (saved?.comment ?? null) as Comment | null,
    box: newBox(saved?.text, saved !== undefined),
  };
}

export type UnsentLineComment = ReturnType<typeof readLineComment>;
type Box = UnsentLineComment["box"];

export function typeLineComment({ scope, comment, box }: UnsentLineComment, text: string) {
  box.text = text;
  saveLineComment(scope, comment, text);
}

export function markBoxFocused(box: Box) {
  box.hadFocus = true;
}

/** Opening a comment takes the keyboard. Returning to one does not. */
export function takesKeyboard(box: Box, focused: Element | null) {
  if (!box.hadFocus) return !box.isSaved;
  // A refresh can remove the box and bring it back while the user types in it, or elsewhere.
  return !isEditableFocused(focused) || focused?.closest("[data-diff-comment-annotation]") != null;
}

/** `scope` names one diff or file, starting with its environment, then its thread if it has one. */
export function useUnsentLineComment<Comment>(scope: string) {
  const [state, setState] = useState(() => readLineComment<Comment>(scope));
  const unsent = state.scope === scope ? state : readLineComment<Comment>(scope);
  if (unsent !== state) setState(unsent);
  const { comment, box } = unsent;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a refresh moves or drops the comment during render, which must not write to the map
  useEffect(() => {
    const saved = savedComments.get(scope);
    // A different text is newer, from another view of the same diff.
    if (!saved || saved.text === box.text) saveLineComment(scope, comment, box.text);
  }, [scope, comment, box]);
  return {
    unsent,
    draft: comment,
    /** Opens a comment, or closes the open one. */
    setDraft: (next: Comment | null) => {
      saveLineComment(scope, null, "");
      setState({ scope, comment: next, box: newBox() });
    },
    /** Moves the open comment, keeping its text. Null drops it. */
    moveDraft: (next: Comment | null) => setState((latest) => ({ ...latest, comment: next })),
  };
}

export function clearSavedLineComments(scopePrefix: string) {
  for (const scope of savedComments.keys()) {
    if (scope.startsWith(scopePrefix)) savedComments.delete(scope);
  }
}
