import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PING_EMOJI_BYTES, PingEmoji } from "@t3tools/contracts/pingAdmin";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import type { TeamRelayChatAction } from "@t3tools/contracts/teamRelayChat";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import {
  archiveChannelTags,
  KIND,
  signEvent,
  tagValue,
  tagValues,
  type NostrEvent,
} from "../nostr.ts";
import type { TeamRelay } from "../TeamRelay.ts";
import type { PersonSession } from "../TeamRelayChat.ts";
import type { RelayConnection } from "../relayConnection.ts";

type Session = Pick<PersonSession, "secretKey" | "connection">;
export const EMOJI_KIND = 31014;
export const GROUP_ADMINS = 39001;

export const pingDisabled = () =>
  new TeamRelayError({
    reason: "disabled",
    detail: "Turn this Ping feature on in Settings → Labs first.",
  });

export function channelRules(
  meta: NostrEvent,
  admins: NostrEvent | undefined,
  me: string,
  orgAdmin: boolean,
  sameAs: ReadonlyMap<string, string>,
) {
  return {
    admin:
      (orgAdmin && meta.tags.some((t) => t[0] === "public")) ||
      (admins !== undefined &&
        tagValues(admins, "p").some((key) => (sameAs.get(key) ?? key) === me)),
    ...(tagValue(meta, "posting") === "admins" ? { posting: "admins" as const } : {}),
    ...(tagValue(meta, "mention_all") === "admins" ? { mentionAll: "admins" as const } : {}),
    ...(meta.tags.some((t) => t[0] === "archived") ? { archived: true } : {}),
  };
}

export const changeChannel = Effect.fn("Ping.changeChannel")(function* (
  relay: TeamRelay["Service"],
  s: Session,
  action: Extract<
    TeamRelayChatAction,
    { _tag: "restoreChannel" | "archiveChannel" | "channelRules" }
  >,
) {
  const { groupId } = action;
  if (action._tag === "channelRules" && !action.posting && !action.mentionAll)
    return yield* new TeamRelayError({
      reason: "refused",
      detail: "Choose a channel permission to change.",
    });
  if (action._tag === "restoreChannel") {
    yield* relay.call("teamrelay.restorechannel", [groupId], s.secretKey);
  } else {
    const draft =
      action._tag === "archiveChannel"
        ? { kind: KIND.groupArchive, tags: archiveChannelTags(groupId) }
        : {
            kind: KIND.groupEditMetadata,
            tags: [
              ["h", groupId],
              ...(action.posting ? [["posting", action.posting]] : []),
              ...(action.mentionAll ? [["mention_all", action.mentionAll]] : []),
            ],
          };
    yield* s.connection.publish(
      signEvent(s.secretKey, {
        ...draft,
        content: "",
        created_at: Math.floor((yield* Clock.currentTimeMillis) / 1000),
      }),
    );
    // Older relays can accept a 9002 and silently ignore the new tags.
    if (action._tag === "channelRules") {
      const [meta] = yield* s.connection.query([
        { kinds: [KIND.groupMetadata], "#d": [groupId], limit: 1 },
      ]);
      if (
        !meta ||
        (action.posting && (tagValue(meta, "posting") ?? "everyone") !== action.posting) ||
        (action.mentionAll && (tagValue(meta, "mention_all") ?? "everyone") !== action.mentionAll)
      )
        return yield* new TeamRelayError({
          reason: "refused",
          detail:
            "The relay didn't apply these permissions. Check that it supports channel controls.",
        });
    }
  }
  return { groupId };
});

const isEmoji = Schema.is(PingEmoji);
export const readEmoji = Effect.fn("PingEmoji.read")(function* (
  connection: RelayConnection,
  names?: string[],
) {
  const events = yield* connection.query([
    { kinds: [EMOJI_KIND], ...(names ? { "#d": names } : {}) },
  ]);
  return events.flatMap((event) => {
    if (event.kind !== EMOJI_KIND || event.tags.some((t) => t[0] === "removed")) return [];
    const emoji = {
      name: tagValue(event, "d"),
      sha256: tagValue(event, "x"),
      mime: tagValue(event, "m"),
    };
    return isEmoji(emoji) ? [emoji] : [];
  });
});

export const emojiTags = Effect.fn("PingEmoji.tags")(
  function* (relay: TeamRelay["Service"], connection: RelayConnection, text: string) {
    const names = [...new Set(Array.from(text.matchAll(/:([a-z0-9_+-]{2,32}):/g), (m) => m[1]!))];
    if (!names.length) return [];
    const emoji = yield* readEmoji(connection, names);
    const url = new URL((yield* relay.credentials).url);
    url.protocol = url.protocol === "ws:" || url.protocol === "http:" ? "http:" : "https:";
    return emoji
      .filter((item) => names.includes(item.name))
      .map(({ name, sha256 }) => ["emoji", name, `${url.origin}/${sha256}`]);
  },
  Effect.orElseSucceed((): string[][] => []),
);

export const setEmoji = Effect.fn("PingEmoji.set")(function* (
  relay: TeamRelay["Service"],
  s: Session,
  action: Extract<TeamRelayChatAction, { _tag: "setEmoji" }>,
) {
  const { name, image } = action;
  const tags = [["d", name]];
  if (image) {
    const bytes = Buffer.from(image.dataBase64, "base64");
    if (bytes.length > PING_EMOJI_BYTES || imageMimeTypeFromBytes(bytes) !== image.mime)
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "Choose a PNG, GIF, JPEG or WebP image of at most 256 KiB.",
      });
    const file = yield* relay.blossomUpload({ emoji: name, bytes, mime: image.mime });
    tags.push(["x", file.sha256], ["m", image.mime]);
  } else tags.push(["removed"]);
  const publish = Effect.fnUntraced(function* () {
    const [live] = yield* s.connection.query([{ kinds: [EMOJI_KIND], "#d": [name], limit: 1 }]);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const event = signEvent(s.secretKey, {
      kind: EMOJI_KIND,
      tags,
      content: "",
      created_at: Math.max(now, (live?.created_at ?? 0) + 1),
    });
    yield* s.connection.publish(event);
    return { eventId: event.id };
  });
  return yield* publish().pipe(
    Effect.catchIf(
      (error) => error.reason === "refused" && error.detail.includes("newer"),
      () => publish(),
    ),
  );
});
