export function parseOpeningFence(line: string): { fence: string; language: string } | null {
  // Unlike `.`, `[^\n]` accepts the stored \r in CRLF lines.
  const match = /^(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!match) return null;
  const fence = match[1]!;
  const language = match[2]!;
  if (fence.startsWith("`") && language.includes("`")) return null;
  return { fence, language };
}

export function isClosingFence(line: string, fence: string): boolean {
  const match = /^(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
  if (!match) return false;
  const run = match[1]!;
  return run[0] === fence[0] && run.length >= fence.length;
}

export function nextCodeFence(line: string, fence: string | undefined): string | undefined {
  if (!fence) return parseOpeningFence(line)?.fence;
  return isClosingFence(line, fence) ? undefined : fence;
}

/** The code blocks the composer draws: fences at the start of a line, closed or not. */
export function composerCodeBlockRanges(text: string) {
  const ranges: Array<{ start: number; end: number; open?: true }> = [];
  let open: { fence: string; start: number } | null = null;
  let offset = 0;
  for (const line of text.split("\n")) {
    const end = offset + line.length;
    if (open === null) {
      const opening = parseOpeningFence(line);
      if (opening) open = { fence: opening.fence, start: offset };
    } else if (isClosingFence(line, open.fence)) {
      ranges.push({ start: open.start, end });
      open = null;
    }
    offset = end + 1;
  }
  if (open !== null) ranges.push({ start: open.start, end: text.length, open: true });
  return ranges;
}
