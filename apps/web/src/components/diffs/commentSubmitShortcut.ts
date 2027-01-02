interface CommentShortcutEvent {
  readonly key: string;
  readonly repeat: boolean;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}

/** Also true while the keys are held: callers consume the repeats and submit on the first press. */
export function isCommentSubmitShortcut(event: CommentShortcutEvent): boolean {
  return (
    event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey
  );
}

/** A held or modified Escape stays in the editor without cancelling it. */
export function isCommentCancelShortcut(event: CommentShortcutEvent): boolean {
  return (
    event.key === "Escape" &&
    !event.repeat &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}
