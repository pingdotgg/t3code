import {
  findSearchTokenRanges,
  messagePhrase,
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
  if (messageSearchTokens(query).exact) {
    const range = findSearchTokenRanges(match.snippet, query)[0];
    if (range) return { query: match.snippet.slice(range.start, range.end), ...start };
  }
  // Apostrophes are straight in the query; straightening keeps offsets.
  const together = messagePhrase(query)?.exec(match.snippet.replace(/[\u2018\u2019]/g, "'"));
  if (together) {
    return {
      query: match.snippet.slice(together.index, together.index + together[0].length),
      ...start,
    };
  }
  const word =
    messageSearchTokens(query).long.reduce(
      (longest, token) => (token.length > longest.length ? token : longest),
      "",
    ) || query;
  const ranges = findSearchTokenRanges(match.snippet, word);
  // A whole word first, as search ranked it: "Café", not "Cafe" in "Cafeteria".
  const shown =
    ranges.find((range) => !/[\p{L}\p{N}]/u.test(match.snippet[range.end] ?? "")) ?? ranges[0];
  return { query: shown ? match.snippet.slice(shown.start, shown.end) : word, ...start };
}
