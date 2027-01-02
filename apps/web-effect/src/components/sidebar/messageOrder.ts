import { nextShownOrder } from "@t3tools/client-runtime/state/thread-search";
import { rankMessageMatches, type ThreadSearchSubject } from "@t3tools/shared/paletteSearch";
import * as Schema from "effect/Schema";

/**
 * client-runtime's `ShownOrder` for message results, and whether it holds them in place: it
 * locks once the user moves through the results or every machine has answered (or the settle
 * window passed), as apps/web's `nextShownOrder` with `locked`.
 */
export const MessageOrder = Schema.Struct({
  query: Schema.String,
  keys: Schema.Array(Schema.String),
  shown: Schema.Number,
  lead: Schema.NullOr(Schema.String),
  locked: Schema.Boolean,
});
export type MessageOrder = typeof MessageOrder.Type;

/** The rows for `ranked` now: re-ranked freely until `previous` locked for this query. */
export function nextMessageOrder(
  previous: MessageOrder | null,
  query: string,
  ranked: ReadonlyArray<string>,
  limit: number,
  /** apps/web's `canLead`: whether a match may lead the rows matched only by name. */
  canLead?: (key: string) => boolean,
): MessageOrder {
  const locked = previous !== null && previous.query === query && previous.locked;
  const order = nextShownOrder(previous, query, ranked, limit, {
    locked,
    ...(canLead === undefined ? {} : { canLead }),
  });
  return order === previous ? previous : { ...order, locked };
}

/** `order`, held in place from now on. */
export const lockedMessageOrder = (order: MessageOrder): MessageOrder =>
  order.locked ? order : { ...order, locked: true };

/** A message match as the server ranked it; older servers leave the ranking fields out. */
interface RankedMessage {
  readonly source?: "user" | "assistant" | undefined;
  readonly quality?: number | undefined;
  readonly hits?: number | undefined;
  readonly messageCreatedAt?: string | null | undefined;
}

/** `entries`' keys ranked across machines as apps/web ranks message matches. */
export function rankMessageKeys(
  entries: ReadonlyArray<{
    readonly key: string;
    readonly match: RankedMessage;
    readonly subject: ThreadSearchSubject;
  }>,
  normalizedQuery: string,
  now: number,
  options?: { readonly picks?: boolean; readonly withoutTitleMatches?: boolean },
): ReadonlyArray<string> {
  const subjectByKey = new Map(entries.map((entry) => [entry.key, entry.subject]));
  return rankMessageMatches(
    entries.map(({ key, match }) => ({
      key,
      ...(match.source === undefined ? {} : { source: match.source }),
      ...(match.quality === undefined ? {} : { quality: match.quality }),
      ...(match.hits === undefined ? {} : { hits: match.hits }),
      ...(match.messageCreatedAt === undefined ? {} : { messageCreatedAt: match.messageCreatedAt }),
    })),
    (match) => subjectByKey.get(match.key),
    normalizedQuery,
    now,
    options,
  ).map((match) => match.key);
}
