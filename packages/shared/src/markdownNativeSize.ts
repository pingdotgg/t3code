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

const MARKDOWN_PUNCTUATION_CHAR = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;
const WORD_JOINER = "\u2060";

/**
 * `markdown` escaped so a Markdown parser draws it literally, budgeted after escaping and
 * indentation neutralization so the resulting native input stays within `NATIVE_MARKDOWN_SNIPPET_LIMIT`.
 */
export function nativeMarkdownSnippetAsMarkdown(markdown: string): string {
  const maxBody = NATIVE_MARKDOWN_SNIPPET_LIMIT - 1;
  let out = "";
  let atLineStart = true;

  for (let index = 0; index < markdown.length;) {
    const code = markdown.charCodeAt(index);
    const isSurrogatePair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < markdown.length &&
      markdown.charCodeAt(index + 1) >= 0xdc00 &&
      markdown.charCodeAt(index + 1) <= 0xdfff;
    const step = isSurrogatePair ? 2 : 1;
    const ch = markdown.slice(index, index + step);

    let piece: string;
    if (code === 0x0a || code === 0x0d) {
      piece = ch;
      atLineStart = true;
    } else if (atLineStart && (code === 0x20 || code === 0x09)) {
      // U+2060 is non-whitespace in JVM/CommonMark so indented lines avoid code blocks and survive Kotlin trim().
      piece = `${WORD_JOINER}${ch}`;
      atLineStart = false;
    } else {
      piece = MARKDOWN_PUNCTUATION_CHAR.test(ch) ? `\\${ch}` : ch;
      atLineStart = false;
    }

    if (out.length + piece.length > maxBody) {
      if (
        index + step >= markdown.length &&
        out.length + piece.length <= NATIVE_MARKDOWN_SNIPPET_LIMIT
      ) {
        return out + piece;
      }
      return `${out}…`;
    }

    out += piece;
    index += step;
  }

  return out;
}
