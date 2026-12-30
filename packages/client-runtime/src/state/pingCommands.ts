import type { PingFeature } from "@t3tools/contracts/pingFeatures";
import type { TeamRelayChannelKind } from "@t3tools/contracts/teamRelay";
import type { TeamRelayChatOverview, TeamRelayChatPerson } from "@t3tools/contracts/teamRelayChat";
import {
  TEAM_RELAY_STATUS_TEXT_MAX,
  type TeamRelayPersonStatus,
} from "@t3tools/contracts/teamRelayPeople";
import * as Atom from "effect/reactivity/Atom";
import { msg, type Msg } from "gt-i18n";

import { draftMentions } from "./teamRelayMessaging.ts";
import { isSingleEmoji } from "./teamRelayPeople.ts";

/**
 * Ping's slash commands: one table for every client's menu. A client runs a command by its `id`
 * and offers only the ones it can run, so a command without a handler never shows.
 */
export interface PingCommand {
  /** Which handler runs it. */
  readonly id: string;
  /** What people type after `/`, lowercase. */
  readonly name: string;
  /** What follows the name, as the menu shows it. */
  readonly args?: string | Msg;
  /** One line of help. */
  readonly help: string | Msg;
  /** The least it needs after its name; the menu completes such a command instead of running it. */
  readonly needsArgs?: boolean;
  /** It sends a message, so mentions in it notify people. The others only act on what they name. */
  readonly sends?: boolean;
  /** Where it works; everywhere when absent. */
  readonly available?: (context: PingCommandContext) => boolean;
}

export interface PingCommandContext {
  readonly kind: TeamRelayChannelKind | "confidential";
  readonly orgAdmin: boolean;
  readonly isOn: (feature: PingFeature) => boolean;
}

const inChannel = ({ kind }: PingCommandContext) => kind === "public" || kind === "private";

const PING_COMMANDS = [
  {
    id: "remind",
    name: "remind",
    args: msg("me, @person or #channel [what] [when]"),
    help: msg("Save a reminder to Later, such as “me send the notes tomorrow at 9am”"),
    needsArgs: true,
    available: ({ isOn, kind }) => isOn("later") && kind !== "confidential",
  },
  {
    id: "status",
    name: "status",
    args: msg("[emoji] [text]"),
    help: msg("Set your status, or clear it with “clear”"),
    needsArgs: true,
  },
  { id: "away", name: "away", help: msg("Show as away on this computer until you use /active") },
  { id: "active", name: "active", help: msg("Stop showing as away on this computer") },
  {
    id: "dnd",
    name: "dnd",
    args: msg("[how long]"),
    help: msg("Pause notifications on this computer, such as for “1 hour”, or “off” to end it"),
    needsArgs: true,
  },
  {
    id: "topic",
    name: "topic",
    args: msg("[text]"),
    help: msg("Set this channel's topic"),
    needsArgs: true,
    available: inChannel,
  },
  {
    id: "rename",
    name: "rename",
    args: msg("[name]"),
    help: msg("Rename this channel"),
    needsArgs: true,
    available: inChannel,
  },
  {
    id: "invite",
    name: "invite",
    args: msg("@person"),
    help: msg("Add people to this channel"),
    needsArgs: true,
    available: inChannel,
  },
  { id: "leave", name: "leave", help: msg("Leave this channel"), available: inChannel },
  {
    id: "archive",
    name: "archive",
    help: msg("Archive this channel for everyone"),
    available: (context) => context.orgAdmin && inChannel(context),
  },
  {
    id: "msg",
    name: "msg",
    args: msg("@person or #channel"),
    help: msg("Open a conversation"),
    needsArgs: true,
  },
  { id: "dm", name: "dm", args: msg("@person"), help: msg("Open a direct message") },
  { id: "search", name: "search", args: msg("[words]"), help: msg("Search messages") },
  { id: "saved", name: "saved", help: msg("Open your saved messages") },
  { id: "drafts", name: "drafts", help: msg("Open your drafts") },
  { id: "mentions", name: "mentions", help: msg("Open your mentions") },
  {
    id: "huddle",
    name: "huddle",
    help: msg("Start or join a huddle here"),
    available: ({ isOn }) => isOn("huddles"),
  },
  {
    id: "shrug",
    name: "shrug",
    args: msg("[message]"),
    help: msg("Send your message with ¯\\_(ツ)_/¯ after it"),
    sends: true,
  },
  {
    id: "me",
    name: "me",
    args: msg("[message]"),
    help: msg("Send your message in italics, as something you're doing"),
    needsArgs: true,
    sends: true,
  },
  { id: "collapse", name: "collapse", help: msg("Hide image previews in this conversation") },
  { id: "expand", name: "expand", help: msg("Show image previews in this conversation again") },
  {
    id: "summarize",
    name: "summarize",
    help: msg("Summarize what's unread or the last few days, just for you"),
    available: ({ kind, isOn }) => kind !== "confidential" && isOn("summaries"),
  },
  { id: "shortcuts", name: "shortcuts", help: msg("Open keyboard shortcuts") },
  { id: "help", name: "help", help: msg("List the commands you can use here") },
] as const satisfies ReadonlyArray<PingCommand>;

export type PingCommandId = (typeof PING_COMMANDS)[number]["id"];

/** The commands to offer here: the ones that work in this conversation and this client can run. */
export const pingCommandsFor = (
  context: PingCommandContext,
  canRun: (id: string) => boolean,
  all: ReadonlyArray<PingCommand> = PING_COMMANDS,
): ReadonlyArray<PingCommand> =>
  all.filter((command) => canRun(command.id) && command.available?.(context) !== false);

/** What's typed after the `/` while the caret is still in the command's name; null otherwise. */
export function pingCommandQuery(draft: string, caret: number): string | null {
  const match = /^\/([a-z-]{0,32})$/i.exec(draft.slice(0, caret));
  return match && !/^[^\s]/.test(draft.slice(caret)) ? match[1]!.toLowerCase() : null;
}

/** Matches for the menu: by name, then by anything in the name. An exact name comes first. */
export function matchPingCommands(query: string, commands: ReadonlyArray<PingCommand>) {
  const starts = commands.filter((command) => command.name.startsWith(query));
  const contains = commands.filter((command) => command.name.indexOf(query) > 0);
  return [...starts, ...contains].sort(
    (a, b) => Number(b.name === query) - Number(a.name === query),
  );
}

/**
 * The command a draft runs, or null for a message. A draft that starts with `/word` never sends,
 * even mistyped (`/dnd30m`, `/status:tree:`), as what follows may be private. A path (`/usr/bin`,
 * `/index.html`), `//` or a line starting with a space is a message.
 */
export function parsePingCommand(
  draft: string,
  commands: ReadonlyArray<PingCommand>,
):
  | { readonly command: PingCommand; readonly args: string }
  | { readonly command: null; readonly name: string }
  | null {
  const match = /^\/(?![a-z][\w-]*(?:\/|\.\w))([a-z]\S*)([\s\S]*)$/i.exec(draft);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  const command = commands.find((candidate) => candidate.name === name);
  return command ? { command, args: match[2]!.trim() } : { command: null, name };
}

/**
 * What `/status` asks for: null clears it, `too-long` can't be saved. The emoji is one character
 * or a `:shortcode:`; anything else is text.
 */
export function parsePingStatus(
  args: string,
  emojiOf: (shortcode: string) => string | undefined,
): TeamRelayPersonStatus | null | "too-long" {
  if (/^(?:clear|off)?$/i.test(args)) return null;
  const [, first, rest] = /^(\S+)\s*([\s\S]*)$/.exec(args)!;
  const shortcode = /^:([a-z0-9_+-]+):$/i.exec(first!)?.[1];
  const emoji = shortcode
    ? emojiOf(shortcode.toLowerCase())
    : isSingleEmoji(first!)
      ? first
      : undefined;
  const text = (emoji === undefined ? args : rest!).trim();
  if (text.length > TEAM_RELAY_STATUS_TEXT_MAX) return "too-long";
  return { emoji: emoji ?? null, text, expiresAt: null, dnd: false };
}

/**
 * The people a command names, as in `/invite @Ann Lee, @Bob`. `rest` is what named nobody, so a
 * misspelled name is reported instead of skipped.
 */
export function pingPeopleNamed(
  args: string,
  overview: Pick<TeamRelayChatOverview, "me" | "people">,
  picked: ReadonlyArray<TeamRelayChatPerson>,
): { readonly people: ReadonlyArray<TeamRelayChatPerson>; readonly rest: string } {
  const text = args.replaceAll(",", " ");
  const people = draftMentions(text, overview, picked).flatMap(
    (key) => overview.people.find((person) => person.pubkey === key) ?? [],
  );
  let rest = text.toLowerCase();
  for (const { displayName } of [...people].sort(
    (a, b) => b.displayName.length - a.displayName.length,
  ))
    rest = rest.replaceAll(`@${displayName.trim().toLowerCase()}`, " ");
  return {
    people,
    rest: rest
      .replace(/(^|\s)and(?=\s|$)/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
  };
}

/** The message `/shrug` and `/me` send, in Markdown. */
export const pingShrug = (args: string) => `${args} ¯\\\\\\_(ツ)\\_/¯`.trim();
export const pingMe = (args: string) =>
  args
    .split("\n")
    .map((line) => (line.trim() === "" ? "" : `_${line.trim()}_`))
    .join("\n");

/** "Only visible to you": what a command answered, shown in the conversation and sent nowhere. */
export interface PingLocalReply {
  readonly id: string;
  readonly tone: "info" | "error";
  readonly text: string;
  /** `/help`'s list. */
  readonly commands?: ReadonlyArray<PingCommand>;
}

const LOCAL_REPLIES_MAX = 5;

/** Local replies for one conversation or thread, in memory only: reloading clears them. */
export const pingLocalReplies = Atom.family((_place: string) =>
  Atom.make<ReadonlyArray<PingLocalReply>>([]).pipe(Atom.keepAlive),
);

export const withLocalReply = (
  replies: ReadonlyArray<PingLocalReply>,
  reply: PingLocalReply,
): ReadonlyArray<PingLocalReply> => [...replies, reply].slice(-LOCAL_REPLIES_MAX);
