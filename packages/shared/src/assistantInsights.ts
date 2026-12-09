const INSIGHT_LINE_BREAK_PATTERN =
  /^★ Insight(?:\s|─)|(?<![^\r\n])`★ Insight[ \t]+─{3,}`[ \t]*(?![^\r\n])/mu;

interface AssistantLineBreaksCacheEntry {
  readonly text: string;
  readonly result: boolean;
}

const MAX_LINE_BREAKS_CACHE = 8;
const lineBreaksCache: AssistantLineBreaksCacheEntry[] = [];

function recordLineBreaks(text: string, result: boolean, replaceIndex = -1): boolean {
  if (replaceIndex !== -1) {
    lineBreaksCache[replaceIndex] = { text, result };
    return result;
  }
  if (lineBreaksCache.length >= MAX_LINE_BREAKS_CACHE) {
    lineBreaksCache.shift();
  }
  lineBreaksCache.push({ text, result });
  return result;
}

export function shouldPreserveAssistantLineBreaks(text: string): boolean {
  for (let index = lineBreaksCache.length - 1; index >= 0; index -= 1) {
    const entry = lineBreaksCache[index]!;
    if (entry.text === text) return entry.result;
    if (text.length > entry.text.length && text.startsWith(entry.text)) {
      if (entry.result) {
        const nextChar = text.charCodeAt(entry.text.length);
        // Appending past a line boundary cannot invalidate an earlier complete insight opener.
        if (entry.text.endsWith("\n") || nextChar === 10 || nextChar === 13) {
          return recordLineBreaks(text, true, index);
        }
        return recordLineBreaks(
          text,
          INSIGHT_LINE_BREAK_PATTERN.test(text.startsWith("\uFEFF") ? text.slice(1) : text),
          index,
        );
      }
      // Nothing before the final line of `entry.text` matched; check only from that line onward.
      const prevNewline = entry.text.lastIndexOf("\n");
      const tailStart = prevNewline === -1 ? 0 : prevNewline + 1;
      if (text.indexOf("★ Insight", tailStart) === -1) {
        return recordLineBreaks(text, false, index);
      }
      const tail = tailStart === 0 ? text.replace(/^\uFEFF/u, "") : text.slice(tailStart);
      return recordLineBreaks(text, INSIGHT_LINE_BREAK_PATTERN.test(tail), index);
    }
  }
  if (!text.includes("★ Insight")) {
    return recordLineBreaks(text, false);
  }
  return recordLineBreaks(
    text,
    INSIGHT_LINE_BREAK_PATTERN.test(text.startsWith("\uFEFF") ? text.slice(1) : text),
  );
}
