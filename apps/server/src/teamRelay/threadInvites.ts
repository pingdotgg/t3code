/**
 * Thread invites on the wire, no I/O. An invite is a kind 9 message in the conversation; asking
 * to join, the owner's answer and closing it are kind 7 reactions on it, so retention and holds
 * cover each step. Each carries a `t` tag so the owner's server can filter for its own.
 */
import {
  teamRelayShareLevelRank,
  type TeamRelayThreadInviteOutcome,
  type TeamRelayThreadInviteScope,
} from "@t3tools/contracts/teamRelayChat";
import { type TeamRelayThreadShareLevel } from "@t3tools/contracts/teamRelay";
import {
  nip44ConversationKey,
  nip44Decrypt,
  nip44Encrypt,
  tagValue,
  type NostrEvent,
} from "./nostr.ts";

export const INVITE_TOPIC = "t3-thread-invite";
export const REDEEM_TOPIC = "t3-thread-redeem";
export const RESULT_TOPIC = "t3-thread-invite-result";
export const STATE_TOPIC = "t3-thread-invite-state";
/** On host activity (kind 4011): liveness heartbeats, and the thread's deletion. */
export const HOST_TOPIC = "t3-host";
export const DELETED_TOPIC = "t3-thread-deleted";
/** On every other host activity, so a reader can ask for it without the heartbeats around it. */
export const ACTIVITY_TOPIC = "t3-activity";
/** On the heartbeat that follows a shared thread's earlier messages, once all of them are sent. */
export const TRANSCRIPT_TOPIC = "t3-transcript";

const INVITE_TAG = "t3_thread_invite";
const INVITEE_TAG = "t3_invitee";
const TITLE_TAG = "t3_thread_title";
const PROJECT_TAG = "t3_thread_project";
const SEALED_TAG = "t3_thread_sealed";
const NOTE_TAG = "t3_thread_note";
const OWNER_REF_TAG = "t3_thread_owner_ref";
const REDEEM_TAG = "t3_thread_redeem";
const RESULT_TAG = "t3_thread_invite_result";
const STATE_TAG = "t3_thread_invite_state";

const HEX = /^[0-9a-f]{64}$/;
const GROUP_ID = /^[a-z0-9_-]{1,64}$/;
const INVITE_ID = /^[A-Za-z0-9_-]{8,64}$/;
const LEVELS = new Set(["view", "comment", "suggest", "prompt", "full"]);
const REASON_LIMIT = 200;
/** A request dated this far past the owner's clock is not believed. */
const FUTURE_SKEW_SECONDS = 5 * 60;

export interface InviteRecord {
  /** The invite message's event id. */
  readonly eventId: string;
  readonly author: string;
  readonly createdAt: number;
  /** The channel or DM it was posted in. */
  readonly conversation: string;
  readonly inviteId: string;
  /** The shared thread's group. */
  readonly groupId: string;
  readonly level: TeamRelayThreadShareLevel;
  readonly scope: TeamRelayThreadInviteScope;
  readonly expiresAt: number | null;
  readonly invitees: ReadonlyArray<string>;
  readonly title?: string;
  readonly project?: string;
  readonly note?: string;
  /** Title and project sealed per reader key (NIP-44) for a `people` invite. */
  readonly sealed: ReadonlyMap<string, string>;
  /** The local thread id, sealed to each of the owner's keys. */
  readonly ownerRef: ReadonlyMap<string, string>;
}

interface Meta {
  readonly title: string;
  readonly project?: string | undefined;
}

const levelLabel: Record<TeamRelayThreadShareLevel, string> = {
  view: "View only",
  comment: "View & comment",
  suggest: "Suggest",
  prompt: "Can message agent",
  full: "Can approve",
};

/**
 * The plain text every client and every export shows, in place of the card. A `people` invite
 * leaves the title out: only its invitees may read it.
 */
const inviteFallback = (input: {
  readonly scope: TeamRelayThreadInviteScope;
  readonly level: TeamRelayThreadShareLevel;
  readonly title: string;
  readonly invitees: number;
  readonly note?: string | undefined;
}) => {
  const what =
    input.scope === "conversation"
      ? `Invited this conversation to the thread "${input.title}" in The Hub`
      : `Invited ${input.invitees === 1 ? "1 person" : `${input.invitees} people`} to a thread in The Hub`;
  const line = `${what} (${levelLabel[input.level]}). Join from Ping in The Hub.`;
  return input.note ? `${input.note}\n\n${line}` : line;
};

/** The kind 9 invite. `readers` are keys that may open a sealed title: the invitees' and the owner's. */
export const inviteDraft = (input: {
  readonly secretKey: Uint8Array;
  readonly conversation: string;
  readonly replyTags: ReadonlyArray<ReadonlyArray<string>>;
  readonly inviteId: string;
  readonly groupId: string;
  readonly level: TeamRelayThreadShareLevel;
  readonly scope: TeamRelayThreadInviteScope;
  readonly expiresAt: number | null;
  /** Every key of every invitee. */
  readonly invitees: ReadonlyArray<string>;
  /** One key per invitee, mentioned on a `people` invite so they're notified. */
  readonly mentions: ReadonlyArray<string>;
  readonly inviteeCount: number;
  readonly readers: ReadonlyArray<string>;
  readonly meta: Meta;
  readonly note?: string | undefined;
  readonly threadId: string;
  /** The owner's keys, which may open the thread id. */
  readonly ownerKeys: ReadonlyArray<string>;
}) => {
  const sealed =
    input.scope === "people"
      ? [...new Set(input.readers)].map((reader) => [
          SEALED_TAG,
          reader,
          nip44Encrypt(JSON.stringify(input.meta), nip44ConversationKey(input.secretKey, reader)),
        ])
      : [];
  return {
    tags: [
      ["h", input.conversation],
      ...input.replyTags.map((tag) => [...tag]),
      ["t", INVITE_TOPIC],
      [
        INVITE_TAG,
        input.inviteId,
        input.groupId,
        input.level,
        input.scope,
        input.expiresAt === null ? "" : String(input.expiresAt),
      ],
      ...[...new Set(input.invitees)].map((key) => [INVITEE_TAG, key]),
      ...(input.scope === "people" ? [...new Set(input.mentions)].map((key) => ["p", key]) : []),
      ...(input.scope === "conversation"
        ? [
            [TITLE_TAG, input.meta.title],
            ...(input.meta.project ? [[PROJECT_TAG, input.meta.project]] : []),
          ]
        : sealed),
      ...(input.note ? [[NOTE_TAG, input.note]] : []),
      ...[...new Set(input.ownerKeys)].map((key) => [
        OWNER_REF_TAG,
        key,
        nip44Encrypt(input.threadId, nip44ConversationKey(input.secretKey, key)),
      ]),
    ],
    content: inviteFallback({
      scope: input.scope,
      level: input.level,
      title: input.meta.title,
      invitees: input.inviteeCount,
      note: input.note,
    }),
  };
};

/** The invite a kind 9 message carries, if it carries a well-formed one. */
export const parseInvite = (event: NostrEvent): InviteRecord | null => {
  const tag = event.tags.find((candidate) => candidate[0] === INVITE_TAG);
  const conversation = tagValue(event, "h");
  if (!tag || !conversation) return null;
  const [, inviteId, groupId, level, scope, expires] = tag;
  if (
    !inviteId ||
    !INVITE_ID.test(inviteId) ||
    !groupId ||
    !GROUP_ID.test(groupId) ||
    !level ||
    !LEVELS.has(level) ||
    (scope !== "conversation" && scope !== "people")
  )
    return null;
  const expiresAt = expires ? Number(expires) : null;
  if (expiresAt !== null && !Number.isFinite(expiresAt)) return null;
  const sealed = new Map<string, string>();
  const ownerRef = new Map<string, string>();
  for (const candidate of event.tags) {
    if (!candidate[1] || !HEX.test(candidate[1]) || !candidate[2]) continue;
    if (candidate[0] === SEALED_TAG) sealed.set(candidate[1], candidate[2]);
    if (candidate[0] === OWNER_REF_TAG) ownerRef.set(candidate[1], candidate[2]);
  }
  const title = scope === "conversation" ? tagValue(event, TITLE_TAG) : undefined;
  const project = scope === "conversation" ? tagValue(event, PROJECT_TAG) : undefined;
  const note = tagValue(event, NOTE_TAG);
  return {
    eventId: event.id,
    author: event.pubkey,
    createdAt: event.created_at,
    conversation,
    inviteId,
    groupId,
    level: level as TeamRelayThreadShareLevel,
    scope,
    expiresAt,
    invitees: [
      ...new Set(
        event.tags.flatMap((t) => (t[0] === INVITEE_TAG && t[1] && HEX.test(t[1]) ? [t[1]] : [])),
      ),
    ],
    ...(title === undefined ? {} : { title }),
    ...(project === undefined ? {} : { project }),
    ...(note === undefined ? {} : { note }),
    sealed,
    ownerRef,
  };
};

/** The owner's local thread id, for the owner's own keys only. */
export const inviteThreadIdFor = (
  invite: InviteRecord,
  secretKey: Uint8Array,
  me: string,
): string | undefined => {
  const sealed = invite.ownerRef.get(me);
  if (!sealed) return undefined;
  return nip44Decrypt(sealed, nip44ConversationKey(secretKey, invite.author)) ?? undefined;
};

/** Title and project for this key: plain on a conversation invite, else only if sealed to it. */
export const inviteMetaFor = (
  invite: InviteRecord,
  secretKey: Uint8Array,
  me: string,
): Meta | undefined => {
  if (invite.title !== undefined)
    return { title: invite.title, ...(invite.project ? { project: invite.project } : {}) };
  const sealed = invite.sealed.get(me);
  if (!sealed) return undefined;
  const opened = nip44Decrypt(sealed, nip44ConversationKey(secretKey, invite.author));
  if (opened === null) return undefined;
  try {
    const meta = JSON.parse(opened) as { title?: unknown; project?: unknown };
    if (typeof meta.title !== "string") return undefined;
    return {
      title: meta.title,
      ...(typeof meta.project === "string" && meta.project ? { project: meta.project } : {}),
    };
  } catch {
    return undefined;
  }
};

/** A person asking to join: a reaction on the invite, addressed to its owner. */
export const redeemTags = (invite: InviteRecord): Array<Array<string>> => [
  ["h", invite.conversation],
  ["e", invite.eventId],
  ["p", invite.author],
  ["k", "9"],
  ["t", REDEEM_TOPIC],
  [REDEEM_TAG, invite.inviteId],
];

/**
 * The owner's answer to one person. The request is the last `e`, so clients that don't know
 * invites find no message to hang it on and show nothing.
 */
export const resultTags = (input: {
  readonly invite: InviteRecord;
  readonly person: string;
  readonly requestId?: string | undefined;
  readonly outcome: TeamRelayThreadInviteOutcome;
  readonly reason?: string | undefined;
}): Array<Array<string>> => [
  ["h", input.invite.conversation],
  ["e", input.invite.eventId],
  ...(input.requestId ? [["e", input.requestId]] : []),
  ["p", input.person],
  ["t", RESULT_TOPIC],
  [
    RESULT_TAG,
    input.invite.inviteId,
    input.outcome,
    ...(input.reason ? [input.reason.slice(0, REASON_LIMIT)] : []),
  ],
];

/** The owner closing an invite: no more joins. */
export const stateTags = (
  invite: InviteRecord,
  state: "revoked" | "deleted",
): Array<Array<string>> => [
  ["h", invite.conversation],
  ["e", invite.eventId],
  ["t", STATE_TOPIC],
  [STATE_TAG, invite.inviteId, state],
];

export type InviteReaction =
  | { readonly _tag: "redeem"; readonly inviteId: string }
  | {
      readonly _tag: "result";
      readonly inviteId: string;
      readonly person: string;
      readonly requestId?: string;
      readonly outcome: TeamRelayThreadInviteOutcome;
      readonly reason?: string;
    }
  | { readonly _tag: "state"; readonly inviteId: string; readonly state: "revoked" | "deleted" };

/** What an invite reaction says, or null for an ordinary reaction. */
export const parseInviteReaction = (event: NostrEvent): InviteReaction | null => {
  for (const tag of event.tags) {
    if (tag[0] === REDEEM_TAG && tag[1]) return { _tag: "redeem", inviteId: tag[1] };
    if (tag[0] === STATE_TAG && tag[1] && (tag[2] === "revoked" || tag[2] === "deleted"))
      return { _tag: "state", inviteId: tag[1], state: tag[2] };
    if (
      tag[0] === RESULT_TAG &&
      tag[1] &&
      (tag[2] === "joined" || tag[2] === "refused" || tag[2] === "removed")
    ) {
      const person = tagValue({ tags: event.tags.filter((t) => t[0] === "p") }, "p");
      if (!person || !HEX.test(person)) return null;
      const es = event.tags.filter((t) => t[0] === "e" && t[1] && HEX.test(t[1]));
      const requestId = es.length > 1 ? es.at(-1)![1] : undefined;
      return {
        _tag: "result",
        inviteId: tag[1],
        person,
        ...(requestId ? { requestId } : {}),
        outcome: tag[2],
        ...(tag[3] ? { reason: tag[3] } : {}),
      };
    }
  }
  return null;
};

/** The invite message a reaction is about: its first `e`. */
export const reactionTarget = (event: NostrEvent) =>
  event.tags.find((tag) => tag[0] === "e" && tag[1] !== undefined)?.[1];

/**
 * Why the owner refuses a request to join, before looking at who sent it; null lets it on to the
 * invitee check. The request's date is the requester's clock: the relay stamps no receive time
 * yet, so a request must not predate the invite nor sit in the future, and it counts only if
 * dated before the invite expired.
 */
export const requestRefusal = (input: {
  readonly invite: InviteRecord;
  readonly request: Pick<NostrEvent, "created_at">;
  readonly state: "open" | "revoked" | "deleted";
  readonly now: number;
}): string | null => {
  if (input.state === "revoked") return "the invite was revoked";
  if (input.state === "deleted") return "the thread was deleted";
  if (input.request.created_at > input.now + FUTURE_SKEW_SECONDS)
    return "the request is dated in the future";
  if (input.request.created_at < input.invite.createdAt) return "the request predates the invite";
  if (input.invite.expiresAt !== null && input.request.created_at > input.invite.expiresAt)
    return "the invite expired";
  return null;
};

/** A level never goes down by joining: the higher of the share someone has and the invite's. */
export const raisedLevel = (
  existing: TeamRelayThreadShareLevel | undefined,
  offered: TeamRelayThreadShareLevel,
): TeamRelayThreadShareLevel | null =>
  existing !== undefined && teamRelayShareLevelRank(existing) >= teamRelayShareLevelRank(offered)
    ? null
    : offered;
