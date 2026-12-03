function aboutLine(card: { readonly title: string; readonly source: string }): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- message text for the agent, which parseJarvisTell reads back
  return `About "${card.title}" (${card.source}):`;
}

/** A non-empty `draft` follows the about-line and request after a blank line, so nothing typed is lost. */
export function jarvisTellPrompt(
  card: { readonly title: string; readonly source: string },
  request?: string,
  draft = "",
): string {
  const head = `${aboutLine(card)}\n${request ?? ""}`;
  if (draft === "") return head;
  return `${head}${request ? "\n" : ""}\n${draft}`;
}

/** Null unless the prompt starts with exactly the first line `jarvisTellPrompt` writes. */
export function parseJarvisTell(
  prompt: string,
): { readonly title: string; readonly source: string; readonly rest: string } | null {
  const newline = prompt.indexOf("\n");
  if (newline < 0) return null;
  // Greedy title: a title may hold `" (`, while the source is the short tail Jarvis names.
  const match = /^About "(.*)" \((.*)\):$/.exec(prompt.slice(0, newline));
  if (match === null) return null;
  const [, title = "", source = ""] = match;
  return { title, source, rest: prompt.slice(newline + 1) };
}
