import { visitMarkdownLines } from "./markdownLinks.ts";

// Claude Code's built-in output styles write ✶; its output style plugins write ★.
export const INSIGHT_OPENING = /^( {0,3})(`?)[★✶] Insight[ \t]+─{3,}\2[ \t]*$/u;

export function mayContainInsight(text: string): boolean {
  return text.includes("★ Insight") || text.includes("✶ Insight");
}

export function shouldPreserveAssistantLineBreaks(text: string): boolean {
  if (!mayContainInsight(text)) return false;
  // An insight quoted inside a code block stays code, so it turns nothing on.
  let prose = "";
  // The scanner splits on LF only, so lone CR line endings become LF first.
  const source = text.replace(/^\uFEFF/u, "").replace(/\r(?!\n)/gu, "\n");
  visitMarkdownLines(source, (line, start, code) => {
    if (!code) prose += line + (source[start + line.length] === "\n" ? "\n" : "");
  });
  return /^[★✶] Insight(?:\s|─)|(?<![^\r\n])`[★✶] Insight[ \t]+─{3,}`[ \t]*(?![^\r\n])/mu.test(
    prose,
  );
}
