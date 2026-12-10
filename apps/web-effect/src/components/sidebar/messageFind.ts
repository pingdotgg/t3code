import {
  findMessagePhrase,
  findSearchTokenRanges,
  isMessageWordAt,
  isMessageWordStartAt,
  messageSearchTokens,
} from "@t3tools/shared/paletteSearch";
import * as Schema from "effect/Schema";

const NEAR_LENGTH = 120;

/** The text around a search snippet's hit, which find starts nearest to in its message. */
export const FindNear = Schema.Struct({ before: Schema.String, after: Schema.String });
export type FindNear = typeof FindNear.Type;

/** A find a message search result opens: its text, from its message, near its hit. */
export const MessageFind = Schema.Struct({
  query: Schema.String,
  entryId: Schema.optional(Schema.String),
  near: Schema.optional(FindNear),
});
export type MessageFind = typeof MessageFind.Type;

/**
 * apps/web's findForMessageMatch, on the snippet's hit: the whole query when the snippet holds it
 * as typed ("vp run dev"), else its longest word ("sidebar" in "fix sidebar"), written as the
 * snippet writes it ("Café").
 */
export function findForMessageMatch(
  match: { readonly snippet: string; readonly messageId?: string | undefined },
  query: string,
): MessageFind {
  const { snippet, messageId } = match;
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
  if (shown === undefined) {
    return { query: word, ...(messageId === undefined ? {} : { entryId: messageId }) };
  }
  return {
    query: snippet.slice(shown.start, shown.end),
    ...(messageId === undefined
      ? {}
      : {
          entryId: messageId,
          // The message can hold the same text earlier, as in "décafé, then café".
          near: {
            before: snippet.slice(0, shown.start).slice(-NEAR_LENGTH),
            after: snippet.slice(shown.end, shown.end + NEAR_LENGTH),
          },
        }),
  };
}
