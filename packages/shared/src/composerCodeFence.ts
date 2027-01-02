export function inlineCodeDelimiters(code: string) {
  let width = 1;
  for (const [run] of code.matchAll(/`+/g)) width = Math.max(width, run.length + 1);
  const fence = "`".repeat(width);
  // CommonMark strips one edge space from content that has both and isn't all spaces.
  const spaceEdges = code.startsWith(" ") && code.endsWith(" ") && /[^ ]/.test(code);
  const pad = spaceEdges || code.startsWith("`") || code.endsWith("`") ? " " : "";
  return { open: fence + pad, close: pad + fence };
}

export function parseOpeningFence(line: string): { fence: string; language: string } | null {
  // Unlike `.`, `[^\n]` accepts the stored \r in CRLF lines.
  const match = /^(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!match) return null;
  const fence = match[1]!;
  const language = match[2]!;
  if (fence.startsWith("`") && language.includes("`")) return null;
  return { fence, language };
}

export function parseInteractiveOpeningFence(
  line: string,
): { fence: string; language: string } | null {
  const match = /^(`{3,}|~{3,})([ \t]*[^\s`~]*[ \t]*)\r?$/.exec(line);
  if (!match) return null;
  return { fence: match[1]!, language: match[2]!.trim() };
}

export function padMultilinePasteAtOpeningFence(input: {
  readonly lineBefore: string;
  readonly lineAfter: string;
  readonly text: string;
}): {
  readonly prefix: string;
  readonly suffix: string;
  readonly paddedText: string;
} | null {
  if (!/[\r\n]/.test(input.text)) return null;
  const opening = parseInteractiveOpeningFence(input.lineBefore);
  if (!opening) return null;
  const afterEmpty = /^\r?$/.test(input.lineAfter);
  const closesAfter = !afterEmpty && isClosingFence(input.lineAfter, opening.fence);
  if (!afterEmpty && !closesAfter) return null;
  const prefix = /^[\r\n]/.test(input.text) ? "" : "\n";
  const suffix = closesAfter && !/[\r\n]$/.test(input.text) ? "\n" : "";
  return {
    prefix,
    suffix,
    paddedText: `${prefix}${input.text}${suffix}`,
  };
}

export function padMultilinePasteInText(input: {
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}): { readonly text: string; readonly cursorOffset: number } | null {
  const boundedStart = Math.max(0, Math.min(input.value.length, input.start));
  const boundedEnd = Math.max(boundedStart, Math.min(input.value.length, input.end));
  const lineStart = input.value.lastIndexOf("\n", boundedStart - 1) + 1;
  const nextNewline = input.value.indexOf("\n", boundedEnd);
  const lineEnd = nextNewline === -1 ? input.value.length : nextNewline;
  const lineBefore = input.value.slice(lineStart, boundedStart);
  if (lineStart > 0) {
    let openFence: string | undefined;
    for (const line of input.value.slice(0, lineStart - 1).split("\n")) {
      openFence = nextCodeFence(line, openFence);
    }
    if (openFence !== undefined && !isClosingFence(lineBefore, openFence)) return null;
  }
  const padded = padMultilinePasteAtOpeningFence({
    lineBefore,
    lineAfter: input.value.slice(boundedEnd, lineEnd),
    text: input.text,
  });
  if (!padded) return null;
  return {
    text: padded.paddedText,
    cursorOffset: padded.prefix.length + input.text.length,
  };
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
  const ranges: Array<{ start: number; end: number }> = [];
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
  if (open !== null) ranges.push({ start: open.start, end: text.length });
  return ranges;
}
