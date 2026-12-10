import {
  findMessagePhrase,
  findSearchTokenRanges,
  isMessageWordAt,
  isMessageWordStartAt,
  messageSearchTokens,
} from "@t3tools/shared/paletteSearch";

/**
 * apps/web's findForMessageMatch: the text find looks for in a message search match, as the
 * snippet writes it, starting at the matching message.
 */
export function findForMessageMatch(
  match: { readonly snippet: string; readonly messageId?: string | undefined },
  query: string,
): { readonly query: string; readonly entryId?: string } {
  const start = match.messageId === undefined ? {} : { entryId: match.messageId };
  const { snippet } = match;
  const word =
    messageSearchTokens(query).long.reduce(
      (longest, token) => (token.length > longest.length ? token : longest),
      "",
    ) || query;
  const words = findSearchTokenRanges(snippet, word);
  const shown =
    (messageSearchTokens(query).exact ? findSearchTokenRanges(snippet, query)[0] : undefined) ??
    findMessagePhrase(snippet, query) ??
    // As search ranked it: a whole word ("Café"), then a word start ("Cafeteria"), then "decafe".
    words.find((range) => isMessageWordAt(snippet, range)) ??
    words.find((range) => isMessageWordStartAt(snippet, range)) ??
    words[0];
  return { query: shown ? snippet.slice(shown.start, shown.end) : word, ...start };
}
