const COLLAPSED_COMPOSER_LINE_LIMIT = 3;

/** A closed composer still shows the start of a multi-line draft, never taller than when open. */
export function resolveComposerEditorLineLimit(isFocused: boolean, focusedLineLimit: number) {
  return isFocused ? focusedLineLimit : Math.min(COLLAPSED_COMPOSER_LINE_LIMIT, focusedLineLimit);
}
