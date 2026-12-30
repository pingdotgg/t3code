import { randomBytes, bytesToHex } from "@noble/hashes/utils";
import * as Schema from "effect/Schema";
import type { PingFeatures } from "@t3tools/contracts/pingFeatures";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
  PingButton,
  PingBotCommand,
  pingBotCard,
  type PingRegistration,
} from "@t3tools/contracts/pingAdmin";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import type { TeamRelayChatAction, TeamRelayChatOverview } from "@t3tools/contracts/teamRelayChat";
import {
  KIND,
  botPost,
  tagValue,
  threadReplyTags,
  mentionTags,
  signEvent,
  hasValidSignature,
  type NostrEvent,
} from "../nostr.ts";
import type { PersonSession } from "../TeamRelayChat.ts";
import type { RelayConnection } from "../relayConnection.ts";

export const COMMAND_TOPIC = "ping-commands";
const isButton = Schema.is(PingButton);
const isCommand = Schema.is(PingBotCommand);

export function botPostCard(text: string, flags: PingFeatures | undefined, onBehalfOf?: string) {
  const card = pingBotCard(text);
  const tags: string[][] = [];
  if (card?.commands && flags?.slashCommands) {
    tags.push(["t", COMMAND_TOPIC]);
    for (const command of card.commands)
      tags.push(["ping_command", command.name, command.args, command.help]);
  }
  if (card?.buttons && flags?.messageActions)
    for (const button of card.buttons) tags.push(["ping_button", button.id, button.label]);
  const post = botPost(card && tags.length ? card.text : text, onBehalfOf);
  post.tags.push(...tags);
  return post;
}

export function botButtons(event: NostrEvent) {
  const buttons = event.tags.flatMap(([tag, id, label]) => {
    if (tag !== "ping_button") return [];
    const button = { id, label };
    return isButton(button) ? [button] : [];
  });
  return buttons.length && new Set(buttons.map((b) => b.id)).size === buttons.length
    ? buttons
    : undefined;
}

export const readCommands = Effect.fn("PingBotCommands.read")(function* (
  connection: RelayConnection,
  bots: ReadonlySet<string>,
) {
  const groups = new Map<string, PingRegistration[]>();
  if (!bots.size) return groups;
  const events = yield* connection.query([
    { kinds: [KIND.chat], "#t": [COMMAND_TOPIC], authors: [...bots] },
  ]);
  const seen = new Set<string>();
  for (const event of events.toSorted(
    (a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id),
  )) {
    const groupId = tagValue(event, "h");
    const key = groupId + ":" + event.pubkey;
    if (!groupId || seen.has(key) || !bots.has(event.pubkey) || !hasValidSignature(event)) continue;
    if (!event.tags.some((t) => t[0] === "t" && t[1] === COMMAND_TOPIC)) continue;
    const commands = event.tags.flatMap(([tag, name, args, help]) => {
      const command = { name, args, help };
      return tag === "ping_command" && isCommand(command) ? [command] : [];
    });
    seen.add(key);
    if (commands.length)
      groups.set(groupId, [...(groups.get(groupId) ?? []), { bot: event.pubkey, commands }]);
  }
  return groups;
});

const refused = () =>
  new TeamRelayError({ reason: "refused", detail: "This bot action is no longer available here." });

/** No arbitrary callback URL, impersonation, or approval. A click is a signed reply visible to everyone. */
export const sendToBot = Effect.fn("PingBotCommands.send")(function* (
  session: Pick<PersonSession, "connection" | "secretKey">,
  view: TeamRelayChatOverview,
  action: Extract<TeamRelayChatAction, { _tag: "botAction" | "botCommand" }>,
) {
  const { groupId } = action;
  const group = view.channels.find((c) => c.groupId === groupId);
  if (!group?.member || group.archived || group.kind === "t3_thread") return yield* refused();
  const tags = [["h", groupId]];
  let content: string;
  let bot: string;
  if (action._tag === "botCommand") {
    bot = action.bot;
    content = action.content;
    const name = content.split(/\s/, 1)[0];
    if (
      !group.botCommands?.some(
        (r) => r.bot === bot && r.commands.some((c) => "/" + c.name === name),
      )
    )
      return yield* refused();
    if (action.rootId) tags.push(...threadReplyTags({ ...action, rootId: action.rootId }));
  } else {
    const [event] = yield* session.connection.query([
      { ids: [action.eventId], kinds: [KIND.chat], "#h": [groupId], limit: 1 },
    ]);
    if (
      !event ||
      event.id !== action.eventId ||
      event.kind !== KIND.chat ||
      tagValue(event, "h") !== groupId ||
      !hasValidSignature(event)
    )
      return yield* refused();
    const button = botButtons(event)?.find((b) => b.id === action.button);
    if (!button) return yield* refused();
    bot = event.pubkey;
    const rootId = event.tags.find((t) => t[0] === "e" && t[3] === "root")?.[1] ?? event.id;
    if (group.kind !== "dm") tags.push(...threadReplyTags({ rootId, replyTo: event.id }));
    else tags.push(["e", event.id, "", "mention"]);
    // Repeated clicks within one second must have distinct event ids.
    tags.push(["ping_click", event.id, button.id], ["nonce", bytesToHex(randomBytes(12))]);
    content = `Selected “${button.label}” (${button.id})`;
  }
  if (!group.members.includes(bot) || !view.people.some((p) => p.pubkey === bot && p.bot))
    return yield* refused();
  tags.push(
    ...mentionTags([bot, ...(action._tag === "botCommand" ? (action.mentions ?? []) : [])]),
  );
  const event = signEvent(session.secretKey, {
    kind: KIND.chat,
    content,
    tags,
    created_at: Math.floor((yield* Clock.currentTimeMillis) / 1000),
  });
  yield* session.connection.publish(event);
  return { eventId: event.id };
});
