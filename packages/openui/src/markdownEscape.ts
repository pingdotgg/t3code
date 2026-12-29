const ZERO_WIDTH_SPACE = "\u200b";

// Model text must never become a link, image, HTML or structure: `[`, backticks and emphasis are
// escaped, `<` swapped for a lookalike, bare URLs and emails broken. `]` stays plain, since `\[`
// with `\]` is a display formula to native renderers with math.
const SPECIAL = /[\\`*_[~]/g;
const SCHEME = /([A-Za-z][A-Za-z0-9+.-]*):\/\//g;
const WWW = /(^|[^\w])(www)\./gi;
const EMAIL_AT = /([\w.+-])@/g;
const ENTITY = /&(?=#?[A-Za-z0-9]+;)/g;
const LINE_START = /^(?=[#>+\-=:|]|\d+[.)])/;
const ORDERED_MARKER = /^(\d+)([.)])/;

/** One line of text with no markup in it: the model's words as plain, escaped markdown. */
export function plainLine(text: string, atBlockStart = false): string {
  const line = text.replace(/\s+/g, " ").trim();
  const escaped = line
    .replace(SPECIAL, "\\$&")
    .replace(/</g, "\u2039")
    .replace(ENTITY, "\\&")
    .replace(SCHEME, `$1${ZERO_WIDTH_SPACE}://`)
    .replace(WWW, `$1$2${ZERO_WIDTH_SPACE}.`)
    .replace(EMAIL_AT, `$1@${ZERO_WIDTH_SPACE}`);
  if (!atBlockStart) return escaped;
  const ordered = ORDERED_MARKER.exec(escaped);
  if (ordered) return `${ordered[1]}\\${escaped.slice(ordered[1]!.length)}`;
  return escaped.replace(LINE_START, "\\");
}

export const tableCell = (text: string): string => plainLine(text).replace(/\|/g, "\\|");

/** Paragraphs of text, each a single escaped line. */
export function plainParagraphs(text: string): string[] {
  return text
    .split(/\n[ \t\r]*\n/)
    .map((paragraph) => plainLine(paragraph, true))
    .filter((paragraph) => paragraph !== "");
}

const LANGUAGE = /^[A-Za-z0-9_+#.-]{1,24}$/;

/** A fenced block whose fence is longer than any backtick run inside it, so it cannot be closed early. */
export function codeFence(code: string, language: string | undefined): string {
  const body = code.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  const info = language !== undefined && LANGUAGE.test(language.trim()) ? language.trim() : "";
  return `${fence}${info}\n${body}\n${fence}`;
}
