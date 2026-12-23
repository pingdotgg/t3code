let renderedCopy: { readonly text: string; readonly unstyled: () => string } | null = null;
const watched = new WeakSet<EventTarget>();

// Matches ProseMirror's default clipboard parser, which a custom handlePaste bypasses. A leading
// BOM is not content, and kept it would stop a first-line fence from opening a code block.
export function normalizePastedText(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

/** For clipboard writes that fire no copy event; a watched window hears the others. */
export function forgetRenderedCopy(): void {
  renderedCopy = null;
}

/**
 * A plain-text paste carries only `text/plain`, which for a rendered selection is its Markdown
 * source, so the paste cannot tell that source from text the user wrote. The copy is trusted only
 * while the clipboard is known to hold it: another copy, or focus leaving the window for a tab or
 * app that may copy, forgets it. `unstyled` runs only if a Paste as Text asks for it.
 */
export function rememberRenderedCopy(
  text: string,
  unstyled: () => string,
  view: EventTarget,
): void {
  // A paste reads the clipboard normalized, so a file with CRLF line ends must match that.
  renderedCopy = { text: normalizePastedText(text), unstyled };
  if (watched.has(view)) return;
  watched.add(view);
  // Capture runs before the handler that remembers, so only a later copy forgets.
  view.addEventListener("copy", forgetRenderedCopy, true);
  view.addEventListener("cut", forgetRenderedCopy, true);
  view.addEventListener("blur", forgetRenderedCopy);
}

/** Paste as Text: the last rendered copy without its text styling, any other text as it is. */
export function pasteAsTextOf(text: string): string {
  return text === renderedCopy?.text ? renderedCopy.unstyled() : text;
}
