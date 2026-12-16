import { visitMarkdownLines } from "./markdownLinks.ts";

export function shouldPreserveAssistantLineBreaks(text: string): boolean {
  if (!text.includes("★ Insight")) return false;
  // An insight quoted inside a code block stays code, so it turns nothing on.
  let prose = "";
  visitMarkdownLines(text.replace(/^\uFEFF/u, ""), (line, _start, code) => {
    if (!code) prose += `${line}\n`;
  });
  return /^★ Insight(?:\s|─)|(?<![^\r\n])`★ Insight[ \t]+─{3,}`[ \t]*(?![^\r\n])/mu.test(prose);
}
