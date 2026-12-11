export function compactSnippetTitle(text: string) {
  return Array.from(text.trim().replace(/\s+/gu, " ")).slice(0, 60).join("").trimEnd();
}

export function snippetTitleSuggestion(text: string, heading?: string) {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstHeading = lines.find((line) => /^#{1,6}\s/u.test(line));
  const passage = compactSnippetTitle(text);
  if (heading && passage !== compactSnippetTitle(heading)) {
    return compactSnippetTitle(`${heading}: ${passage}`);
  }
  return compactSnippetTitle(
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

type LocalSummarizer = {
  availability(options: { type: "headline" }): Promise<string>;
  create(options: {
    type: "headline";
  }): Promise<{ summarize(input: string): Promise<string>; destroy(): void }>;
};

export async function localSnippetHeadline(text: string, heading?: string) {
  const api = (globalThis as typeof globalThis & { Summarizer?: LocalSummarizer }).Summarizer;
  if (!api || (await api.availability({ type: "headline" })) !== "available") return null;
  const session = await api.create({ type: "headline" });
  try {
    return compactSnippetTitle(
      await session.summarize([heading, text.slice(0, 4096)].filter(Boolean).join("\n")),
    );
  } finally {
    session.destroy();
  }
}
