import { isInsideMarkdownCode } from "@t3tools/shared/composerContextReferences";

import { githubEmojiAliases } from "./pullRequestMarkdown.ts";

// A colon after a word, path or another colon belongs to it, as in `10:30:` or `std::max:`.
export const CLOSED_EMOJI_ALIAS = /(?<![\w:/\\]):[a-z\d_+-]+:$/;

/** The emoji for the `:alias:` that ends `beforeCaret`, unless an open backtick makes it code. */
export function closedEmojiAlias(
  beforeCaret: string,
): { readonly alias: string; readonly emoji: string } | null {
  const line = beforeCaret.slice(beforeCaret.lastIndexOf("\n") + 1);
  const alias = CLOSED_EMOJI_ALIAS.exec(line)?.[0];
  if (alias === undefined || line.split("`").length % 2 === 0) return null;
  const emoji = githubEmojiAliases(alias)[0]?.emoji;
  return emoji === undefined ? null : { alias, emoji };
}

/**
 * Swaps `:smile:` for its emoji when `text` is `previous` plus the typed closing colon. Pasted and
 * restored text stays as written.
 */
export function expandTypedEmojiAlias(
  previous: string,
  text: string,
): { readonly text: string; readonly cursor: number } | null {
  if (text.length !== previous.length + 1) return null;
  let index = 0;
  while (index < previous.length && previous[index] === text[index]) index += 1;
  const caret = index + 1;
  if (text[index] !== ":" || previous.slice(index) !== text.slice(caret)) return null;
  const closed = closedEmojiAlias(text.slice(0, caret));
  if (closed === null || isInsideMarkdownCode(text, caret)) return null;
  const before = text.slice(0, caret - closed.alias.length) + closed.emoji;
  return { text: before + text.slice(caret), cursor: before.length };
}
