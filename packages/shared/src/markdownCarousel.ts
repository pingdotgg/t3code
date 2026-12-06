const LINE_SPLIT = /(?<=\n)|(?<=\r)(?!\n)/u;
// Backtick fence info strings cannot contain backticks (CommonMark §4.5).
const FENCE_OPEN = /^( {0,3})(`{3,}(?![^`]*`)|~{3,})([\s\S]*)$/;
const CAROUSEL_FENCE_HINT = /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*carousel[ \t]*$/im;
const SLIDE_SEPARATOR = /^[ \t]*<!--\s*slide\s*-->[ \t]*$/i;
const HTML_IMAGE_TAG = /<img\b/i;

// Linear check for Markdown/HTML image syntax; the real Markdown parser runs after unwrapping.
function hasImageSyntax(content: string): boolean {
  if (HTML_IMAGE_TAG.test(content)) return true;
  const open = content.indexOf("![");
  if (open < 0) return false;
  for (
    let index = content.indexOf("]", open + 2);
    index >= 0;
    index = content.indexOf("]", index + 1)
  ) {
    const next = content[index + 1];
    if (next === "(" || next === "[") return true;
  }
  return false;
}

interface OpenFence {
  readonly char: string;
  readonly length: number;
  readonly indent: number;
  readonly info: string;
}

function splitLineEnding(line: string): readonly [content: string, ending: string] {
  const length = line.length;
  if (length === 0) return ["", ""];
  const last = line[length - 1];
  if (last === "\n") {
    const cut = length >= 2 && line[length - 2] === "\r" ? length - 2 : length - 1;
    return [line.slice(0, cut), line.slice(cut)];
  }
  if (last === "\r") return [line.slice(0, length - 1), "\r"];
  return [line, ""];
}

function parseOpenFence(content: string): OpenFence | null {
  const match = FENCE_OPEN.exec(content);
  if (!match) return null;
  const [, spaces = "", fence = "", info = ""] = match;
  return {
    char: fence[0]!,
    length: fence.length,
    indent: spaces.length,
    info,
  };
}

function isClosingFence(content: string, char: string, length: number): boolean {
  let index = 0;
  while (index < 3 && content[index] === " ") index += 1;
  let count = 0;
  while (content[index] === char) {
    count += 1;
    index += 1;
  }
  if (count < length) return false;
  while (index < content.length) {
    const ch = content[index];
    if (ch !== " " && ch !== "\t") return false;
    index += 1;
  }
  return true;
}

function stripLeadingSpaces(content: string, maxSpaces: number): string {
  if (maxSpaces <= 0) return content;
  let removed = 0;
  while (removed < maxSpaces && content[removed] === " ") removed += 1;
  return content.slice(removed);
}

/** Whether a fenced code block's language/meta matches an Antigravity `carousel` block. */
export function isCarouselFenceLanguage(
  lang: string | null | undefined,
  meta?: string | null,
): boolean {
  if (typeof meta === "string" && meta.trim().length > 0) return false;
  return typeof lang === "string" && lang.trim().toLowerCase() === "carousel";
}

/**
 * Unwraps the inner body of an Antigravity `carousel` fenced code block into standard Markdown.
 * Returns `null` when the block has neither `<!-- slide -->` separators nor Markdown/HTML images,
 * so non-carousel code blocks stay untouched.
 */
export function unwrapCarouselSlideBody(body: string): string | null {
  if (body.trim().length === 0) return null;
  const lines = body.split(LINE_SPLIT);
  let nestedFence: { readonly char: string; readonly length: number } | null = null;
  let hasSlideSeparator = false;
  let hasMarkdownImage = false;
  const output: string[] = [];

  for (const line of lines) {
    const [content, ending] = splitLineEnding(line);
    if (nestedFence !== null) {
      output.push(line);
      if (isClosingFence(content, nestedFence.char, nestedFence.length)) {
        nestedFence = null;
      }
      continue;
    }

    const opened = parseOpenFence(content);
    if (opened !== null) {
      nestedFence = { char: opened.char, length: opened.length };
      output.push(line);
      continue;
    }

    if (SLIDE_SEPARATOR.test(content)) {
      hasSlideSeparator = true;
      // Turn the slide comment into a blank line so adjacent slides stay separate blocks.
      output.push(ending);
      continue;
    }

    if (!hasMarkdownImage && hasImageSyntax(content)) {
      hasMarkdownImage = true;
    }
    output.push(line);
  }

  return hasSlideSeparator || hasMarkdownImage ? output.join("") : null;
}

/**
 * Unwraps top-level Antigravity `carousel` fenced code blocks into standard Markdown while
 * preserving any `carousel` fences nested inside outer code blocks (e.g. documentation examples).
 */
export function unwrapMarkdownCarouselBlocks(markdown: string): string {
  const bom = markdown.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = bom.length > 0 ? markdown.slice(1) : markdown;
  if (!CAROUSEL_FENCE_HINT.test(source)) return markdown;
  const lines = source.split(LINE_SPLIT);

  let outerFence: { readonly char: string; readonly length: number } | null = null;
  const out: string[] = [];
  let changed = false;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const [content, ending] = splitLineEnding(line);

    if (outerFence !== null) {
      out.push(line);
      if (isClosingFence(content, outerFence.char, outerFence.length)) {
        outerFence = null;
      }
      continue;
    }

    const opened = parseOpenFence(content);
    if (opened === null) {
      out.push(line);
      continue;
    }

    if (!isCarouselFenceLanguage(opened.info)) {
      outerFence = { char: opened.char, length: opened.length };
      out.push(line);
      continue;
    }

    const rawInner: string[] = [];
    const strippedInner: string[] = [];
    let closingLine: string | undefined;
    let cursor = index + 1;
    while (cursor < lines.length) {
      const innerLine = lines[cursor]!;
      const [innerContent, innerEnding] = splitLineEnding(innerLine);
      if (isClosingFence(innerContent, opened.char, opened.length)) {
        closingLine = innerLine;
        break;
      }
      rawInner.push(innerLine);
      strippedInner.push(stripLeadingSpaces(innerContent, opened.indent) + innerEnding);
      cursor += 1;
    }

    const unwrapped = unwrapCarouselSlideBody(strippedInner.join(""));
    if (unwrapped === null) {
      out.push(line, ...rawInner);
      if (closingLine !== undefined) out.push(closingLine);
      index = cursor;
      continue;
    }

    changed = true;
    const newline = ending || "\n";
    const previous = out.at(-1);
    if (previous !== undefined && splitLineEnding(previous)[0].trim().length > 0) {
      out.push(newline);
    }
    out.push(unwrapped);
    const nextLine = lines[cursor + 1];
    if (nextLine !== undefined && splitLineEnding(nextLine)[0].trim().length > 0) {
      const last = unwrapped.at(-1);
      const endsWithNewline = last === "\n" || last === "\r";
      out.push(endsWithNewline ? newline : newline + newline);
    }
    index = cursor;
  }

  return changed ? bom + out.join("") : markdown;
}
