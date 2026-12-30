/**
 * Link previews in Ping. The server showing a message fetches the pages it links to, so a site sees
 * this server's address and never a client's, and only for links that are really in a message this
 * person can read. Everything is kept in memory for a while and never stored or sent to the relay.
 */
import {
  pingPreviewLinks,
  type PingLinkPreviewImageResult,
  type PingLinkPreviewInput,
  type PingLinkPreviewResult,
  type PingLinkPreviewsHideInput,
} from "@t3tools/contracts/pingContent";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import {
  TEAM_RELAY_CONVERSATION_CAPABILITIES,
  teamRelayConversationClass,
} from "@t3tools/contracts/teamRelayCapabilities";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import * as ServerSettings from "../../serverSettings.ts";
import { LINK_PREVIEWS_TAG, makeChatMessages } from "../chatMessages.ts";
import { KIND } from "../nostr.ts";
import * as TeamRelayChat from "../TeamRelayChat.ts";
import { publishMessageEdit } from "./pingMessageEdits.ts";
import { makeLinkFetcher } from "./PingLinkPreviewsFetch.ts";
import { readPageHead } from "./PingLinkPreviewsHead.ts";

export class PingLinkPreviews extends Context.Service<
  PingLinkPreviews,
  {
    readonly preview: (
      input: PingLinkPreviewInput,
    ) => Effect.Effect<PingLinkPreviewResult, TeamRelayError>;
    readonly image: (
      input: PingLinkPreviewInput,
    ) => Effect.Effect<PingLinkPreviewImageResult, TeamRelayError>;
    /** Publishes an edit that changes only the previews, so every reader's server follows it. */
    readonly hide: (
      input: PingLinkPreviewsHideInput,
    ) => Effect.Effect<Record<string, never>, TeamRelayError>;
  }
>()("t3/teamRelay/ping/PingLinkPreviews") {}

const FOUND_FOR = "1 hour";
const MISSING_FOR = "10 minutes";
const MAX_FETCHES = 6;

const failed = (detail: string) => new TeamRelayError({ reason: "failed", detail });
const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });
const disabled = (detail: string) => new TeamRelayError({ reason: "disabled", detail });

/** `allowedHosts` are fetched although they are private: only a test has any. */
export const make = Effect.fn("PingLinkPreviews.make")(function* (
  allowedHosts: ReadonlyArray<string>,
) {
  const chat = yield* TeamRelayChat.TeamRelayChat;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fetcher = yield* makeLinkFetcher(allowedHosts);
  const fetches = yield* Semaphore.make(MAX_FETCHES);

  const timeToLive = (exit: Exit.Exit<unknown>) =>
    Exit.isSuccess(exit) && exit.value !== null ? FOUND_FOR : MISSING_FOR;
  const pages = yield* Cache.makeWith(
    (url: string) =>
      fetcher.page(url).pipe(
        fetches.withPermits(1),
        Effect.map((page) => {
          const head = page && readPageHead(page);
          return head && (head.title !== null || head.imageUrl !== null) ? head : null;
        }),
      ),
    { capacity: 500, timeToLive },
  );
  const images = yield* Cache.makeWith(
    (url: string) => fetcher.image(url).pipe(fetches.withPermits(1)),
    { capacity: 24, timeToLive },
  );

  const requireOn = Effect.fnUntraced(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => failed("Could not read this computer's settings.")),
    );
    if (!current.pingFeatures.linkPreviews)
      return yield* disabled("Turn this Ping feature on in Settings → Labs first.");
    return current;
  });

  /** A message as its author last edited it, read with this person's access. */
  const loadMessage = Effect.fnUntraced(function* (groupId: string, eventId: string) {
    const person = yield* chat.personSession;
    const { connection, secretKey } = person;
    const events = yield* connection.query([
      { kinds: [KIND.chat], ids: [eventId], "#h": [groupId], limit: 1 },
    ]);
    const [event] = events;
    const [message] = yield* makeChatMessages(connection, secretKey).project(events, false, true);
    if (!event || !message) return yield* refused("You can't see that message.");
    return { person, message, event };
  });

  /** Fails unless the link is in a message whose previews this person may and wants to see. */
  const requireLink = Effect.fnUntraced(function* (input: PingLinkPreviewInput) {
    const { messagingLinkPreviews } = yield* requireOn();
    const { conversation } = input;
    // Every kind of group allows the same, so its kind isn't looked up.
    const { linkPreviews } =
      TEAM_RELAY_CONVERSATION_CAPABILITIES[teamRelayConversationClass(conversation, null)];
    if (!linkPreviews || conversation._tag !== "group")
      return yield* refused("Confidential messages have no link previews.");
    if (!messagingLinkPreviews) return yield* disabled("You turned link previews off in Settings.");
    const { message } = yield* loadMessage(conversation.groupId, input.eventId);
    if (message.linkPreviewsHidden || !pingPreviewLinks(message.content).includes(input.url))
      return yield* refused("That message has no preview of this link.");
  });

  const preview = Effect.fn("PingLinkPreviews.preview")(function* (input: PingLinkPreviewInput) {
    yield* requireLink(input);
    const head = yield* Cache.get(pages, input.url);
    return {
      preview: head && {
        title: head.title,
        description: head.description,
        siteName: head.siteName,
        hasImage: head.imageUrl !== null,
      },
    } satisfies PingLinkPreviewResult;
  });

  const image = Effect.fn("PingLinkPreviews.image")(function* (input: PingLinkPreviewInput) {
    yield* requireLink(input);
    const head = yield* Cache.get(pages, input.url);
    const found = head?.imageUrl ? yield* Cache.get(images, head.imageUrl) : null;
    return {
      image: found && {
        mime: found.mime,
        dataBase64: Buffer.from(found.bytes).toString("base64"),
      },
    } satisfies PingLinkPreviewImageResult;
  });

  const hide = Effect.fn("PingLinkPreviews.hide")(function* (input: PingLinkPreviewsHideInput) {
    yield* requireOn();
    const { person, message, event } = yield* loadMessage(input.groupId, input.eventId);
    // The relay takes edits only from the key that sent the message.
    if (message.author !== person.me)
      return yield* refused("Only the computer that sent this message can change its previews.");
    yield* publishMessageEdit(person, input, (latest) =>
      Effect.succeed({
        tags: [
          ...(latest ?? event).tags.filter(([name]) => name === "emoji"),
          [LINK_PREVIEWS_TAG, input.hidden ? "off" : "on"],
        ],
        content: (latest ?? event).content,
      }),
    );
    return {};
  });

  return PingLinkPreviews.of({ preview, image, hide });
});

export const layer = Layer.effect(PingLinkPreviews, make([]));
