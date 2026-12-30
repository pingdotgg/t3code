/**
 * Mentions of more than one person: everyone in a channel (`t3_mention`) and user groups
 * (`t3_group` beside a `p` tag per member). Bots wake on `p` tags naming them, so neither wakes one.
 */
import {
  TeamRelayGroupMention,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
} from "@t3tools/contracts/teamRelayChat";
import { TeamRelayGroup } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { DirectoryPerson } from "../directory.ts";
import { tagValue, type NostrEvent } from "../nostr.ts";
import type { TeamRelay } from "../TeamRelay.ts";

const GROUP_MENTION_TAG = "t3_mention";
const USER_GROUP_TAG = "t3_group";
const USER_GROUP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const HANDLE = /^[\p{L}\p{N}_.-]{1,64}$/u;

export type UserGroup = NonNullable<TeamRelayChatOverview["userGroups"]>[number];

const decodeGroups = Schema.decodeUnknownEffect(Schema.Array(TeamRelayGroup));
const isGroupMention = Schema.is(TeamRelayGroupMention);

export const groupMentionOf = (event: Pick<NostrEvent, "tags">) => {
  const value = tagValue(event, GROUP_MENTION_TAG);
  return isGroupMention(value) ? value : undefined;
};

export const userGroupsOf = (
  event: Pick<NostrEvent, "tags">,
): NonNullable<TeamRelayChatMessage["userGroups"]> =>
  event.tags.flatMap(([name, id, handle]) =>
    name === USER_GROUP_TAG &&
    id !== undefined &&
    handle !== undefined &&
    USER_GROUP_ID.test(id) &&
    HANDLE.test(handle)
      ? [{ id, handle }]
      : [],
  );

export const groupMentionTags = (
  groupMention: TeamRelayGroupMention | undefined,
  userGroups: ReadonlyArray<UserGroup>,
): Array<Array<string>> => [
  ...(groupMention === undefined ? [] : [[GROUP_MENTION_TAG, groupMention]]),
  ...userGroups.map(({ id, handle }) => [USER_GROUP_TAG, id, handle]),
];

/** "Customer Care" is `@customer-care`; a name with nothing to type has no handle. */
const handleOf = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, "-")
    .replace(/[^\p{L}\p{N}_.-]/gu, "")
    .replace(/^[.-]+|[.-]+$/gu, "")
    .slice(0, 32);

/**
 * The org's user groups with their members' main keys. Only org admins may ask the relay who is
 * in a group (`teamrelay.listgroups`), so for anyone else, or on a failure, there are none.
 */
export const loadUserGroups = Effect.fn("pingMentions.loadUserGroups")(function* (
  relay: Pick<TeamRelay["Service"], "call">,
  directory: ReadonlyArray<DirectoryPerson>,
  mainKey: (key: string) => string,
) {
  const listed = yield* relay.call("teamrelay.listgroups", []).pipe(
    Effect.flatMap(decodeGroups),
    Effect.orElseSucceed(() => []),
  );
  const keyOf = new Map(
    directory.flatMap(({ id, pubkeys }) =>
      id !== undefined && pubkeys[0] !== undefined ? [[id, mainKey(pubkeys[0])] as const] : [],
    ),
  );
  const taken = new Set<string>(["channel", "here", "everyone"]);
  return listed.flatMap((group): ReadonlyArray<UserGroup> => {
    const base = handleOf(group.name);
    if (base === "" || !USER_GROUP_ID.test(group.id)) return [];
    let handle = base;
    for (let n = 2; taken.has(handle); n++) handle = `${base}-${n}`;
    taken.add(handle);
    const members = group.memberIds.flatMap((id) => keyOf.get(id) ?? []);
    return [{ id: group.id, name: group.name, handle, members: [...new Set(members)] }];
  });
});
