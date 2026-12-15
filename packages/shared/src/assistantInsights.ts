export function shouldPreserveAssistantLineBreaks(text: string): boolean {
  if (!text.includes("★ Insight")) return false;
  return /^★ Insight(?:\s|─)|(?<![^\r\n])`★ Insight[ \t]+─{3,}`[ \t]*(?![^\r\n])/mu.test(
    text.replace(/^\uFEFF/u, ""),
  );
}
