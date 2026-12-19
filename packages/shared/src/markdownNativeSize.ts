/**
 * Native markdown views lay out the whole document on the UI thread. A runaway line or URL makes
 * that pass exceed Android's input-dispatch deadline and trip an ANR, so documents above these
 * limits are drawn as a bounded plain-text snippet instead.
 */
export const NATIVE_MARKDOWN_TOTAL_LIMIT = 128 * 1024;
export const NATIVE_MARKDOWN_LINE_LIMIT = 12 * 1024;
export const NATIVE_MARKDOWN_URL_LIMIT = 4 * 1024;
export const NATIVE_MARKDOWN_SNIPPET_LIMIT = 8 * 1024;

/** Whether `markdown` should use the plain-text fallback instead of the native markdown renderer. */
export function isNativeMarkdownTooLarge(markdown: string): boolean {
  if (markdown.length > NATIVE_MARKDOWN_TOTAL_LIMIT) return true;
  let lineLength = 0;
  for (let index = 0; index < markdown.length; index += 1) {
    const code = markdown.charCodeAt(index);
    if (code === 0x0a || code === 0x0d) {
      lineLength = 0;
      continue;
    }
    lineLength += 1;
    if (lineLength > NATIVE_MARKDOWN_LINE_LIMIT) return true;
  }
  return false;
}

/** `markdown` clipped to the snippet limit without splitting a surrogate pair. */
export function nativeMarkdownSnippet(markdown: string): string {
  if (markdown.length <= NATIVE_MARKDOWN_SNIPPET_LIMIT) return markdown;
  let end = NATIVE_MARKDOWN_SNIPPET_LIMIT;
  const last = markdown.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${markdown.slice(0, end)}…`;
}

const MARKDOWN_PUNCTUATION = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g;

/** `markdown` clipped to the snippet limit and escaped so a Markdown parser draws it literally. */
export function nativeMarkdownSnippetAsMarkdown(markdown: string): string {
  return nativeMarkdownSnippet(markdown).replace(MARKDOWN_PUNCTUATION, "\\$&");
}
