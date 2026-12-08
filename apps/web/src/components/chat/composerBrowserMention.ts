import type { ComposerCommandItem } from "./ComposerCommandMenu";

type ComposerBrowserItem = Extract<ComposerCommandItem, { type: "browser" }>;

/**
 * The built-in browser as an `@` candidate, matched by name prefix in English or the UI
 * language. Like apps and machines it needs a query, so bare `@` stays a file picker.
 */
export function matchComposerBrowserItem(input: {
  readonly query: string;
  readonly label: string;
  readonly description: string;
}): ComposerBrowserItem[] {
  const query = input.query.trim().toLowerCase();
  if (query.length === 0) return [];
  const names = ["browser", input.label.toLowerCase()];
  if (!names.some((name) => name.startsWith(query))) return [];
  return [{ id: "browser", type: "browser", label: input.label, description: input.description }];
}
