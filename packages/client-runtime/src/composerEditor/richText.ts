export type RichTextMark = "bold" | "italic" | "strike" | "code";

interface RichTextSpan {
  text: string;
  marks: RichTextMark[];
}

export const RICH_TEXT_DELIMITERS: Record<RichTextMark, string> = {
  bold: "**",
  italic: "*",
  strike: "~~",
  code: "`",
};

/** A run of `text` from `start` to `end` that parses with `marks`. */
interface SourcePiece {
  start: number;
  end: number;
  marks: RichTextMark[];
}

function sameMarks(left: readonly RichTextMark[], right: readonly RichTextMark[]): boolean {
  return left.length === right.length && left.every((mark, index) => mark === right[index]);
}

// Brackets, quotes, commas, and Markdown delimiters end a URL or path token; a lone `~` does not.
const PATH_TOKEN = /(?:[\p{L}\p{N}_/.:@%+=&?#-]|(?<!~)~(?!~))+/gu;
const FILE_EXTENSION = /^\.[a-z][a-z0-9]*(?::\d+){0,2}$/i;
// `_yes_/_no_`: each side of a slash is its own emphasis span, so the word is not a path.
const EMPHASIS_ALTERNATIVES = /^_[^/]+_(?:\/_[^/]+_)+$/;
// Word characters in any script; callers pass two code units so a letter outside the BMP matches whole.
const WORD_CHARACTER_BEFORE = /[\p{L}\p{M}\p{N}_]$/u;
const WORD_CHARACTER_AFTER = /^[\p{L}\p{M}\p{N}_]/u;
// CommonMark punctuation; U+FFFC stands in for a chip, which reads as a word.
const PUNCTUATION = /^(?!\uFFFC)[\p{P}\p{S}]/u;
// The renderer's `remark-cjk-friendly` treats CJK punctuation as a letter and lets a CJK neighbour
// stand in for space, so `**重要。**请` stays bold.
const CJK =
  /^[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}\p{sc=Bopomofo}\u3000-\u303F\uFF00-\uFFEF]/u;

/** Whether a delimiter run with `c` on one side may still open or close before punctuation on the other. */
export const flanksPunctuation = (c: string) =>
  c === "" || /\s/.test(c) || PUNCTUATION.test(c) || CJK.test(c);

/**
 * Starts of underscore runs that belong to a URL, path, or filename, not to emphasis.
 * A run ending the token stays a delimiter so emphasis wrapped around the token still closes.
 */
function literalUnderscoreRuns(text: string): Set<number> {
  const literal = new Set<number>();
  if (!text.includes("_")) return literal;
  for (const match of text.matchAll(PATH_TOKEN)) {
    const token = match[0];
    let bodyEnd = token.length;
    while (bodyEnd > 0 && ".:?".includes(token[bodyEnd - 1]!)) bodyEnd -= 1;
    if (EMPHASIS_ALTERNATIVES.test(token.slice(0, bodyEnd))) continue;
    while (bodyEnd > 0 && token[bodyEnd - 1] === "_") bodyEnd -= 1;
    const body = token.slice(0, bodyEnd);
    // A slash alone is prose (`and/_or_`); a path also has a dot, a scheme or port, or a root.
    const isPath = body.includes("/")
      ? /^~?\/|[.:]/.test(body)
      : FILE_EXTENSION.test(body.slice(body.lastIndexOf(".")));
    if (!isPath) continue;
    let closesInside = false;
    let start = body.indexOf("_");
    while (start !== -1) {
      let end = start;
      while (body[end] === "_") end += 1;
      if (start > 0) {
        literal.add(match.index + start);
        closesInside ||= !WORD_CHARACTER_AFTER.test(body.slice(end, end + 2));
      }
      start = body.indexOf("_", end);
    }
    // A leading run could only pair with a run inside the name, as in `__init__.py`.
    if (closesInside && body[0] === "_") literal.add(match.index);
  }
  return literal;
}

// A backtick in an HTML tag's quoted attribute is text, as in CommonMark, and opens no code span.
const HTML_OPEN_TAG =
  /<[A-Za-z][A-Za-z0-9-]*(?:\s+[A-Za-z_:][\w.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/y;

// Pieces keep source offsets, so callers can map parsed text back onto the
// characters it came from; parsing only drops delimiters.
function parseInlineMarkdownPieces(text: string, underscores = true): SourcePiece[] {
  const literalRuns = underscores ? literalUnderscoreRuns(text) : new Set<number>();
  const root: SourcePiece[] = [];
  const stack: { delimiter: string; mark: RichTextMark; start: number; pieces: SourcePiece[] }[] =
    [];
  const push = (start: number, end: number, marks: RichTextMark[] = []) => {
    if (end <= start) return;
    const pieces = stack.at(-1)?.pieces ?? root;
    const last = pieces.at(-1);
    if (last?.end === start && sameMarks(last.marks, marks)) last.end = end;
    else pieces.push({ start, end, marks });
  };
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === "\\") {
      push(index, Math.min(index + 2, text.length));
      index += 2;
      continue;
    }
    if (char === "<") {
      HTML_OPEN_TAG.lastIndex = index;
      const tag = HTML_OPEN_TAG.exec(text)?.[0];
      if (tag?.includes("`")) {
        push(index, index + tag.length);
        index += tag.length;
        continue;
      }
    }
    if (char === "`") {
      let open = index;
      while (text[open] === "`") open += 1;
      const length = open - index;
      // A code span closes at the next run of exactly as many backticks on the line.
      let close = -1;
      for (let at = open; at < text.length && text[at] !== "\n";) {
        let end = at;
        while (text[end] === "`") end += 1;
        if (end - at === length) {
          close = at;
          break;
        }
        at = Math.max(end, at + 1);
      }
      if (close === -1) {
        push(index, open);
        index = open;
      } else if (length === 1) {
        push(open, close, ["code"]);
        index = close + 1;
      } else {
        // The composer only styles single-backtick code; longer spans stay literal source.
        push(index, close + length);
        index = close + length;
      }
      continue;
    }
    if (char !== "*" && (char !== "_" || !underscores) && char !== "~") {
      push(index, index + 1);
      index += 1;
      continue;
    }
    let end = index;
    while (text[end] === char) end += 1;
    if (literalRuns.has(index) || (char === "~" && end - index !== 2)) {
      push(index, end);
      index = end;
      continue;
    }
    const beforeUnits = text.slice(Math.max(0, index - 2), index);
    const afterUnits = text.slice(end, end + 2);
    const before = Array.from(beforeUnits).at(-1) ?? "";
    const after = Array.from(afterUnits)[0] ?? "";
    const wordAfter = WORD_CHARACTER_AFTER.test(afterUnits);
    const wordBefore = WORD_CHARACTER_BEFORE.test(beforeUnits);
    // A run between a word and punctuation only closes after it or opens before it, as in `2*(a+b)*c`.
    const punctuation = (c: string) => PUNCTUATION.test(c) && !CJK.test(c);
    const canClose =
      before !== "" &&
      !/\s/.test(before) &&
      (!punctuation(before) || flanksPunctuation(after)) &&
      (char !== "_" || !wordAfter);
    const canOpen =
      after !== "" &&
      !/\s/.test(after) &&
      (!punctuation(after) || flanksPunctuation(before)) &&
      (char !== "_" || !wordBefore);
    const runStart = index;
    while (index < end) {
      const top = stack.at(-1);
      const below = stack.at(-2);
      if (
        canClose &&
        end - index === 2 &&
        top?.mark === "italic" &&
        top.delimiter === char &&
        below?.mark === "bold" &&
        text.startsWith(below.delimiter, index) &&
        below.start + 2 === top.start
      ) {
        stack.length -= 2;
        stack.push({ delimiter: char, mark: "italic", start: below.start, pieces: [] });
        for (const piece of top.pieces) push(piece.start, piece.end, ["bold", ...piece.marks]);
        index += 2;
        continue;
      }
      const opensNestedBold =
        top?.mark === "italic" &&
        end - index === 2 &&
        canOpen &&
        (char === "*" || char === "_") &&
        !stack.some((frame) => frame.mark === "bold");
      if (
        !opensNestedBold &&
        canClose &&
        top &&
        top.start < runStart &&
        text.startsWith(top.delimiter, index) &&
        index + top.delimiter.length <= end
      ) {
        stack.pop();
        for (const piece of top.pieces) push(piece.start, piece.end, [top.mark, ...piece.marks]);
        index += top.delimiter.length;
      } else if (canOpen) {
        const length = end - index >= 2 ? 2 : 1;
        const mark = char === "~" ? "strike" : length === 2 ? "bold" : "italic";
        // Prevent self-nesting, including alternate delimiters, to bound the stack by supported styles.
        // A closer pairs with the nearest opener, so a repeat opener from a later run replaces it.
        if (top && top.mark === mark && top.delimiter[0] === char && top.start < runStart) {
          stack.pop();
          push(top.start, top.start + top.delimiter.length);
          for (const piece of top.pieces) push(piece.start, piece.end, piece.marks);
        } else if (stack.some((frame) => frame.mark === mark)) {
          push(index, end);
          index = end;
          continue;
        }
        stack.push({ delimiter: char.repeat(length), mark, start: index, pieces: [] });
        index += length;
      } else {
        push(index, end);
        index = end;
      }
    }
  }
  while (stack.length > 0) {
    const frame = stack.pop()!;
    push(frame.start, frame.start + frame.delimiter.length);
    for (const piece of frame.pieces) push(piece.start, piece.end, piece.marks);
  }
  return root;
}

/** With `underscores` off, `_` stays text, as in drafts the composer wrote with `*` emphasis. */
export function parseInlineMarkdown(text: string, underscores = true): RichTextSpan[] {
  const spans: RichTextSpan[] = [];
  for (const { start, end, marks } of parseInlineMarkdownPieces(text, underscores)) {
    const last = spans.at(-1);
    if (last && sameMarks(last.marks, marks)) {
      last.text += text.slice(start, end);
    } else {
      spans.push({ text: text.slice(start, end), marks });
    }
  }
  return spans;
}

/** Marks text the composer shows as editable Markdown source while the caret is in it. */
export const MARKDOWN_SOURCE_MARK = "markdownSource";

/**
 * Marks for each UTF-16 unit of composer `text`, or null for a delimiter that parsing drops.
 * The composer writes emphasis with `*`, so `_` stays text.
 */
export function inlineMarkdownUnitMarks(text: string): Array<RichTextMark[] | null> {
  const result: Array<RichTextMark[] | null> = Array.from({ length: text.length }, () => null);
  for (const { start, end, marks } of parseInlineMarkdownPieces(text, false)) {
    result.fill(marks, start, end);
  }
  return result;
}

/** Marks for the line of `text` holding `at`, from `start`. Parse once to ask about several runs. */
export function inlineMarkdownLineMarks(text: string, at: number) {
  const start = text.lastIndexOf("\n", at - 1) + 1;
  const end = text.indexOf("\n", at);
  return { start, marks: inlineMarkdownUnitMarks(text.slice(start, end === -1 ? undefined : end)) };
}

/**
 * The part of the `*` or `~` run at `at` that closes styling covering `openAt`, or null. Styling
 * that opened after `openAt` closes first, so its delimiters lead the run and are left out.
 * Reads `text`'s line only, so a caller that cares about code blocks checks them itself.
 */
export function closingDelimiterRun(
  text: string,
  at: number,
  line = inlineMarkdownLineMarks(text, at),
  openAt = at - 1,
): { start: number; end: number } | null {
  const next = text[at];
  if (at === 0 || (next !== "*" && next !== "~")) return null;
  const { start, marks } = line;
  const from = at - start;
  const inner = marks[from - 1];
  const open = marks[openAt - start];
  if (marks[from] !== null || !inner?.length || !open?.length) return null;
  let after = from;
  while (after < marks.length && marks[after] === null && "*~".includes(text[start + after]!))
    after += 1;
  const closed = inner.filter((mark) => !(marks[after] ?? []).includes(mark));
  if (!closed.some((mark) => open.includes(mark))) return null;
  const nested = closed.filter((mark) => !open.includes(mark));
  const skipped = nested.reduce((length, mark) => length + (mark === "italic" ? 1 : 2), 0);
  return { start: at + skipped, end: start + after };
}
