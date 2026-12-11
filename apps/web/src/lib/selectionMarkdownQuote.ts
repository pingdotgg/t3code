export function formatMarkdownBlockquote(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+|(?:\n[ \t]*)+$/g, "");
  if (normalized.trim().length === 0) return "";
  // Consistent `> ` prefix on blank interior lines keeps Tiptap's blockquote parser in one block.
  return normalized
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : "> "))
    .join("\n");
}

export function buildMarkdownQuoteInsertion(input: {
  readonly prompt: string;
  readonly rangeStart: number;
  readonly rangeEnd: number;
  readonly markdown: string;
  readonly richText: boolean;
}): { readonly text: string; readonly cursor: number } | null {
  const quote = formatMarkdownBlockquote(input.markdown);
  if (quote.length === 0) return null;

  const safeStart = Math.max(0, Math.min(input.prompt.length, input.rangeStart));
  const safeEnd = Math.max(safeStart, Math.min(input.prompt.length, input.rangeEnd));
  const before = input.prompt.slice(0, safeStart);
  const after = input.prompt.slice(safeEnd);

  let leading = "";
  if (before.length > 0 && !before.endsWith("\n\n")) {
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
  const cursor = safeStart + leading.length + quote.length + cursorOffsetFromEndOfQuote;
  return { text, cursor };
}
