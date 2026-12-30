import type {
  TeamRelayChatChannel,
  TeamRelayChatMessage,
  TeamRelayChatOverview,
  TeamRelayChatPerson,
  TeamRelayGroupMention,
} from "@t3tools/contracts/teamRelayChat";

import type { TeamRelayLiveState } from "./teamRelay.ts";
import { presenceByPerson } from "./teamRelayPresence.ts";

/**
 * Mentions of more than one person at once, shared by every client: `@channel`, `@here` and
 * `@everyone`, and user groups such as `@eng`. They follow the `mentions` flag.
 */
export type PingGroupTarget =
  | {
      readonly kind: "everyone";
      readonly handle: TeamRelayGroupMention;
      /** How many people it notifies now. */
      readonly count: number;
    }
  | {
      readonly kind: "userGroup";
      readonly handle: string;
      readonly count: number;
      readonly id: string;
      readonly name: string;
    };

/** The group mentions this person can use in a channel. DMs have none: every message notifies. */
export function pingGroupTargets(input: {
  readonly overview: Pick<TeamRelayChatOverview, "me" | "people" | "userGroups">;
  readonly channel:
    | Pick<TeamRelayChatChannel, "kind" | "members" | "mentionAll" | "admin">
    | undefined;
  readonly presence: TeamRelayLiveState["presence"] | undefined;
  /** Milliseconds, as presence expiries are. */
  readonly now: number;
}): ReadonlyArray<PingGroupTarget> {
  const { overview, channel } = input;
  if (channel === undefined || (channel.kind !== "public" && channel.kind !== "private")) return [];
  const bots = new Set(overview.people.flatMap((person) => (person.bot ? [person.pubkey] : [])));
  const others = channel.members.filter((key) => key !== overview.me && !bots.has(key));
  const presence = presenceByPerson(overview.people, input.presence ?? {}, input.now);
  const targets: PingGroupTarget[] = [];
  if (channel.mentionAll !== "admins" || channel.admin === true)
    targets.push(
      { kind: "everyone", handle: "channel", count: others.length },
      {
        kind: "everyone",
        handle: "here",
        count: others.filter((key) => presence.get(key) === "online").length,
      },
      { kind: "everyone", handle: "everyone", count: others.length },
    );
  for (const { id, name, handle, members } of overview.userGroups ?? [])
    targets.push({
      kind: "userGroup",
      id,
      name,
      handle,
      count: others.filter((key) => members.includes(key)).length,
    });
  return targets;
}

/** Targets for the menu while `@query` is being typed. */
export const matchPingGroupTargets = (query: string, targets: ReadonlyArray<PingGroupTarget>) => {
  const needle = query.toLowerCase();
  return targets
    .filter(
      (target) =>
        target.handle.startsWith(needle) ||
        (target.kind === "userGroup" && target.name.toLowerCase().includes(needle)),
    )
    .slice(0, 8);
};

/** What can't follow a handle: more of a longer word, or the rest of a domain (`@here.test`). */
export const PING_HANDLE_END = "(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])";

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The targets a draft names. Text belonging to a picked person ("@Channel Ops") doesn't count. */
export function pingGroupMentionsIn(
  draft: string,
  targets: ReadonlyArray<PingGroupTarget>,
  picked: ReadonlyArray<TeamRelayChatPerson>,
): ReadonlyArray<PingGroupTarget> {
  if (targets.length === 0 || !draft.includes("@")) return [];
  let text = draft;
  for (const { displayName } of picked)
    text = text.replace(new RegExp(`@${escape(displayName)}`, "giu"), "");
  return targets.filter(({ handle }) =>
    new RegExp(`(?:^|\\s)@${escape(handle)}${PING_HANDLE_END}`, "iu").test(text),
  );
}

/** What a `post` says about its group mentions. Naming everyone covers those who are online. */
export function pingGroupMentionFields(named: ReadonlyArray<PingGroupTarget>): {
  readonly groupMention?: TeamRelayGroupMention;
  readonly userGroups?: ReadonlyArray<string>;
} {
  const everyone = named.flatMap((target) => (target.kind === "everyone" ? [target.handle] : []));
  const groupMention = everyone.find((handle) => handle !== "here") ?? everyone[0];
  const userGroups = named.flatMap((target) => (target.kind === "userGroup" ? [target.id] : []));
  return {
    ...(groupMention === undefined ? {} : { groupMention }),
    ...(userGroups.length === 0 ? {} : { userGroups }),
  };
}

/**
 * The group handles to highlight in a message, and whether each one reaches the reader. Nothing in
 * their own message does, whichever of their computers sent it. Only relay admins can read who is
 * in a user group. Anyone else is marked only when it alone explains their own `p` tag: it's the
 * one group there, and the text doesn't name them.
 */
export function pingGroupHighlights(
  message: Pick<
    TeamRelayChatMessage,
    "author" | "content" | "groupMention" | "userGroups" | "mentions"
  >,
  overview: Pick<TeamRelayChatOverview, "me" | "people" | "userGroups">,
): ReadonlyArray<{ readonly handle: string; readonly self: boolean }> {
  const { me, people } = overview;
  const groups = message.userGroups ?? [];
  const own =
    (people.find((person) => person.pubkey === message.author)?.sameAs ?? message.author) === me;
  const myName = people.find((person) => person.pubkey === me)?.displayName;
  const onlyByGroup =
    groups.length === 1 &&
    message.mentions?.includes(me) === true &&
    !(myName && message.content.includes(`@${myName}`));
  const inGroup = (id: string) =>
    overview.userGroups?.find((group) => group.id === id)?.members.includes(me) ?? onlyByGroup;
  return [
    ...(message.groupMention === undefined ? [] : [{ handle: message.groupMention, self: !own }]),
    ...groups.map(({ id, handle }) => ({ handle, self: !own && inGroup(id) })),
  ];
}
