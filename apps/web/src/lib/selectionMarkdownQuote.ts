import {
  isClosingFence,
  parseOpeningFence,
} from "@t3tools/client-runtime/composer-editor/rich-text-doc";

export function formatMarkdownBlockquote(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let start = 0;
  while (start < lines.length && lines[start]!.trim().length === 0) start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end]!.trim().length === 0) end -= 1;
  if (start > end) return "";
  // Consistent `> ` prefix on blank interior lines keeps Tiptap's blockquote parser in one block.
  return lines
    .slice(start, end + 1)
    .map((line) => (line.length > 0 ? `> ${line}` : "> "))
    .join("\n");
}

function resolveInsertionOutsideCodeFence(
  prompt: string,
  cursor: number,
  richText: boolean,
): { readonly start: number; readonly closingFence: string | null } {
  // Plain-text prompts render as CommonMark, where a fence may be indented up to three spaces.
  const fenceLine = (line: string) => (richText ? line : line.replace(/^ {1,3}/, ""));
  const lines = prompt.split("\n");
  let offset = 0;
  let openFence: string | null = null;
  let cursorInsideFence = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    const lineStart = offset;
    const lineEnd = lineStart + line.length;
    offset = lineEnd + 1;

    if (openFence === null) {
      const opening = parseOpeningFence(fenceLine(line));
      if (opening) {
        openFence = opening.fence;
        if (cursor > lineStart && cursor <= lineEnd) {
          cursorInsideFence = true;
        }
      }
      continue;
    }

    if (cursor >= lineStart && cursor <= lineEnd) {
      cursorInsideFence = true;
    }

    if (isClosingFence(fenceLine(line), openFence)) {
      if (cursorInsideFence) {
        return { start: lineEnd, closingFence: null };
      }
      openFence = null;
    }
  }

  if (openFence !== null && cursorInsideFence) {
    return { start: prompt.length, closingFence: openFence };
  }
  return { start: cursor, closingFence: null };
}

export function buildMarkdownQuoteInsertion(input: {
  readonly prompt: string;
  readonly cursor: number;
  readonly markdown: string;
  readonly richText: boolean;
}): { readonly start: number; readonly text: string; readonly cursor: number } | null {
  const quote = formatMarkdownBlockquote(input.markdown);
  if (quote.length === 0) return null;

  const clampedCursor = Math.max(0, Math.min(input.prompt.length, input.cursor));
  const resolved = resolveInsertionOutsideCodeFence(input.prompt, clampedCursor, input.richText);
  const before = input.prompt.slice(0, resolved.start);
  const after = input.prompt.slice(resolved.start);

  let leading = "";
  if (resolved.closingFence !== null) {
    const fencePrefix = before.endsWith("\n") ? "" : "\n";
    leading = `${fencePrefix}${resolved.closingFence}${input.richText ? "\n" : "\n\n"}`;
  } else if (before.length > 0 && !before.endsWith("\n\n")) {
    const endsWithNewline = before.endsWith("\n");
    const lastLine = (endsWithNewline ? before.slice(0, -1) : before).split("\n").at(-1) ?? "";
    const previousIsQuote = /^>[ \t]*/.test(lastLine);
    if (endsWithNewline) {
      leading = !input.richText || previousIsQuote ? "\n" : "";
    } else {
      leading = !input.richText || previousIsQuote ? "\n\n" : "\n";
    }
  }

  let trailing: string;
  let cursorOffsetFromEndOfQuote: number;
  if (after.length === 0) {
    trailing = input.richText ? "\n" : "\n\n";
    cursorOffsetFromEndOfQuote = trailing.length;
  } else if (after.startsWith("\n\n")) {
    trailing = "";
    cursorOffsetFromEndOfQuote = 2;
  } else if (after.startsWith("\n")) {
    trailing = "\n";
    cursorOffsetFromEndOfQuote = 2;
  } else {
    trailing = "\n\n";
    cursorOffsetFromEndOfQuote = 2;
  }

  const text = `${leading}${quote}${trailing}`;
  const cursor = resolved.start + leading.length + quote.length + cursorOffsetFromEndOfQuote;
  return { start: resolved.start, text, cursor };
}
