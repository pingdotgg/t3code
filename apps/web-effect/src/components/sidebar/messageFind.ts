import { messageFindRange } from "@t3tools/shared/paletteSearch";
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
 * apps/web's findForMessageMatch, on the snippet's hit (`messageFindRange`), written as the
 * snippet writes it ("Café").
 */
export function findForMessageMatch(
  match: {
    readonly snippet: string;
    readonly messageId?: string | undefined;
    readonly quality?: number | undefined;
  },
  query: string,
): MessageFind {
  const { snippet, messageId, quality } = match;
  const { word, range: shown } = messageFindRange(snippet, query, quality);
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
