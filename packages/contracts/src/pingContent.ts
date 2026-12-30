import * as Schema from "effect/Schema";

import { ModelSelection } from "./modelSelection.ts";
import { TeamRelayConversation } from "./teamRelayChat.ts";

const GroupId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const EventId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

// Link previews

/** How many of a message's links get a preview. */
const PING_LINK_PREVIEWS_PER_MESSAGE = 3;
const PING_LINK_MAX_LENGTH = 2_048;

const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
const LINK = /https?:\/\/[^\s<>"`\\^{}|]+/gi;

/** Without the punctuation and closing brackets that belong to the sentence around a link. */
const trimLink = (link: string): string => {
  let end = link.length;
  while (end > 0) {
    const last = link[end - 1]!;
    if (".,;:!?'*_~".includes(last)) {
      end -= 1;
      continue;
    }
    const open = last === ")" ? "(" : last === "]" ? "[" : null;
    if (open === null) break;
    const kept = link.slice(0, end);
    if (kept.split(last).length <= kept.split(open).length) break;
    end -= 1;
  }
  return link.slice(0, end);
};

/**
 * The links of a message that get a preview, in order. The client asks for these and the server
 * fetches no other, so both sides read a message the same way. Links in code don't count.
 */
export const pingPreviewLinks = (content: string): ReadonlyArray<string> => {
  const links = new Set<string>();
  // A Markdown link closes with ")" right after its URL, and may be followed by more text.
  for (const [match] of content.replace(CODE, " ").replaceAll("](", " (").matchAll(LINK)) {
    if (match.length > PING_LINK_MAX_LENGTH) continue;
    const link = trimLink(match);
    if (!URL.canParse(link)) continue;
    const { username, password } = new URL(link);
    if (username !== "" || password !== "") continue;
    links.add(link);
    if (links.size === PING_LINK_PREVIEWS_PER_MESSAGE) break;
  }
  return [...links];
};

/** One link of one message. The server refuses a `url` the message doesn't contain. */
export const PingLinkPreviewInput = Schema.Struct({
  conversation: TeamRelayConversation,
  eventId: EventId,
  url: Schema.String.check(Schema.isMaxLength(PING_LINK_MAX_LENGTH)),
});
export type PingLinkPreviewInput = typeof PingLinkPreviewInput.Type;

/** What the page says about itself. All of it is the site's own claim, as plain text. */
export const PingLinkPreview = Schema.Struct({
  title: Schema.NullOr(Schema.String),
  description: Schema.NullOr(Schema.String),
  siteName: Schema.NullOr(Schema.String),
  /** The page names a picture; `teamRelay.pingLinkPreviewImage` fetches it. */
  hasImage: Schema.Boolean,
});
export type PingLinkPreview = typeof PingLinkPreview.Type;

/** `preview` is null when the page can't be reached or says nothing about itself. */
export const PingLinkPreviewResult = Schema.Struct({ preview: Schema.NullOr(PingLinkPreview) });
export type PingLinkPreviewResult = typeof PingLinkPreviewResult.Type;

export const PingLinkPreviewImageMime = Schema.Literals([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
export type PingLinkPreviewImageMime = typeof PingLinkPreviewImageMime.Type;

/** `image` is null when it can't be fetched, is too large or isn't one of those types. */
export const PingLinkPreviewImageResult = Schema.Struct({
  image: Schema.NullOr(
    Schema.Struct({ mime: PingLinkPreviewImageMime, dataBase64: Schema.String }),
  ),
});
export type PingLinkPreviewImageResult = typeof PingLinkPreviewImageResult.Type;

/** Hides a message's previews for everyone, or shows them again. Only its author can. */
export const PingLinkPreviewsHideInput = Schema.Struct({
  groupId: GroupId,
  eventId: EventId,
  hidden: Schema.Boolean,
});
export type PingLinkPreviewsHideInput = typeof PingLinkPreviewsHideInput.Type;

// Summaries

const PING_SUMMARY_MAX_DAYS = 30;

export const PingSummaryRange = Schema.Union([
  /** Messages after this moment (seconds since the epoch), where the person stopped reading. */
  Schema.TaggedStruct("unread", { after: Schema.Number }),
  Schema.TaggedStruct("days", {
    days: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PING_SUMMARY_MAX_DAYS })),
  }),
]);
export type PingSummaryRange = typeof PingSummaryRange.Type;

export const PingSummaryInput = Schema.Struct({
  conversation: TeamRelayConversation,
  /** Only this thread: its first message and its replies. */
  threadRootId: Schema.optionalKey(EventId),
  range: PingSummaryRange,
  /** What the person was told the messages go to; the server refuses when that isn't its choice. */
  modelSelection: ModelSelection,
});
export type PingSummaryInput = typeof PingSummaryInput.Type;

export const PingSummary = Schema.Struct({
  points: Schema.Array(
    Schema.Struct({
      /** Plain text from a model that read other people's messages: never render it as Markdown. */
      text: Schema.String,
      /** The messages it cites, all of them among those summarized. */
      messages: Schema.Array(
        Schema.Struct({
          eventId: EventId,
          author: Schema.String,
          /** Seconds since the epoch. */
          createdAt: Schema.Number,
        }),
      ),
    }),
  ),
  /** How many messages the model read; 0 when there was nothing to summarize, so none ran. */
  messageCount: Schema.Int,
  /** The range held more than fits, so its oldest messages were left out. */
  truncated: Schema.Boolean,
  /** What wrote it: the provider asked for, and the model it ran when it can't run the chosen one. */
  modelSelection: Schema.NullOr(ModelSelection),
});
export type PingSummary = typeof PingSummary.Type;
