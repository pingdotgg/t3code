/** Android never repositions children after maxWidth clamps; wide blocks and ordered lists need definite width. */

const FENCED_CODE_BLOCK = /^ {0,3}(?:```|~~~)/m;
const ORDERED_LIST_ITEM = /^ {0,3}\d{1,9}[.)](?:[ \t]+|$)/;
const INDENTED_ORDERED_LIST_ITEM = /^( {4,})\d{1,9}[.)](?:[ \t]+|$)/;
const ANY_LIST_ITEM = /^( *)(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const BLOCKQUOTE_PREFIX = /^ {0,3}>[ \t]?/;

export interface WideMarkdownBlockOptions {
  readonly includeOrderedLists?: boolean;
  readonly includeBlockquotes?: boolean;
}

function stripBlockquotePrefixes(line: string): string {
  let content = line;
  while (BLOCKQUOTE_PREFIX.test(content)) {
    content = content.replace(BLOCKQUOTE_PREFIX, "");
  }
  return content;
}

function hasIndentedCodeBlock(lines: ReadonlyArray<string>): boolean {
  return lines.some((rawLine) => {
    const line = stripBlockquotePrefixes(rawLine);
    let column = 0;
    let index = 0;

    // Markdown tabs advance to the next four-column stop.
    while (index < line.length) {
      if (line[index] === " ") {
        column += 1;
      } else if (line[index] === "\t") {
        column += 4 - (column % 4);
      } else {
        break;
      }
      index += 1;
    }

    return column >= 4 && index < line.length && line[index] !== "\r";
  });
}

function hasOrderedListItem(lines: ReadonlyArray<string>): boolean {
  let previousNonEmptyLine: string | null = null;

  for (const rawLine of lines) {
    const line = stripBlockquotePrefixes(rawLine);
    if (ORDERED_LIST_ITEM.test(line)) {
      return true;
    }

    const nestedMatch = INDENTED_ORDERED_LIST_ITEM.exec(line);
    const parentMatch =
      nestedMatch === null || previousNonEmptyLine === null
        ? null
        : ANY_LIST_ITEM.exec(previousNonEmptyLine);
    if (
      nestedMatch?.[1] !== undefined &&
      parentMatch?.[1] !== undefined &&
      parentMatch[1].length < nestedMatch[1].length
    ) {
      return true;
    }

    if (line.trim().length > 0) {
      previousNonEmptyLine = line;
    }
  }

  return false;
}

function isTableDelimiterRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) {
    return false;
  }
  return /^[|\-: \t]+$/.test(trimmed);
}

export function hasWideMarkdownBlock(
  text: string,
  options: WideMarkdownBlockOptions = {},
): boolean {
  if (FENCED_CODE_BLOCK.test(text)) {
    return true;
  }
  const lines = text.split("\n");
  if (options.includeBlockquotes === true && lines.some((line) => BLOCKQUOTE_PREFIX.test(line))) {
    return true;
  }
  if (hasIndentedCodeBlock(lines)) {
    return true;
  }
  if (options.includeOrderedLists !== false && hasOrderedListItem(lines)) {
    return true;
  }
  if (!text.includes("|")) {
    return false;
  }
  return lines.some(isTableDelimiterRow);
}
