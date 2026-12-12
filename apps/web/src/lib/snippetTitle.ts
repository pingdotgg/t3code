export function compactSnippetTitle(text: string) {
  return Array.from(text.trim().replace(/\s+/gu, " ")).slice(0, 60).join("").trimEnd();
}

export function snippetTitleSuggestion(text: string, heading?: string) {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstHeading = lines.find((line) => /^#{1,6}\s/u.test(line));
  return compactSnippetTitle(
    heading ||
      (firstHeading ?? lines.find((line) => !line.startsWith("```")) ?? text).replace(
        /^#{1,6}\s+/u,
        "",
      ),
  );
}

export function nearbySnippetHeading(source: HTMLElement, range: Range) {
  return Array.from(source.querySelectorAll("h1,h2,h3,h4,h5,h6"))
    .filter((node) => range.comparePoint(node, 0) <= 0 || node.contains(range.startContainer))
    .at(-1)
    ?.textContent?.trim();
}
