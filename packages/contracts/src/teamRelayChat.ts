import * as Schema from "effect/Schema";

import {
  PingButton,
  PingChannelRules,
  PingSetEmoji,
  PingEmoji,
  PingRegistration,
  PingBotAction,
  PingRunCommand,
} from "./pingAdmin.ts";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { BotWriteWindowChoice } from "./bots.ts";
import {
  TeamRelayChannelKind,
  TeamRelayShareSubjectType,
  TeamRelayOrgRole,
  TeamRelayThreadShareLevel,
} from "./teamRelay.ts";
import { TeamRelayPersonStatus } from "./teamRelayPeople.ts";

/**
 * Team Relay chat (Labs): channels, DMs and shared T3 threads, read and written by this server
 * with its own key. Clients see decoded messages only; signing, encryption and the relay
 * connection stay on the server.
 */
const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const GroupId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const EventId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
/** An environment or thread id named in an agent tag: short and free of markup. */
export const TEAM_RELAY_AGENT_REF_ID = /^[A-Za-z0-9:._-]{1,128}$/;
const TeamRelayAgentRefId = Schema.String.check(Schema.isPattern(TEAM_RELAY_AGENT_REF_ID));

/** A group conversation (channel, standard DM or shared thread), or a confidential DM with one person. */
export const TeamRelayConversation = Schema.Union([
  Schema.TaggedStruct("group", { groupId: GroupId }),
  Schema.TaggedStruct("confidential", { peer: Pubkey }),
]);
export type TeamRelayConversation = typeof TeamRelayConversation.Type;

export const teamRelayConversationKey = (conversation: TeamRelayConversation) =>
  conversation._tag === "group" ? `g:${conversation.groupId}` : `c:${conversation.peer}`;

export const TeamRelayAttachment = Schema.Struct({
  sha256: Sha256,
  name: Schema.String,
  mime: Schema.String,
  size: Schema.Number,
});
export type TeamRelayAttachment = typeof TeamRelayAttachment.Type;

/** One emoji's reactions (NIP-25, kind 7) on a message. */
export const TeamRelayReaction = Schema.Struct({
  authors: Schema.optionalKey(Schema.Array(Pubkey)),
  emoji: Schema.String,
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  /** This person's own reaction with this emoji; a `delete` of it takes the reaction back. */
  myEventId: Schema.optionalKey(EventId),
});
export type TeamRelayReaction = typeof TeamRelayReaction.Type;

/** How far this person has read a conversation, kept in their NIP-78 read-cursor event. */
export const TeamRelayReadCursor = Schema.Struct({
  eventId: EventId,
  /** The read message's `createdAt`: everything at or before it counts as read. */
  at: Schema.Number,
});
export type TeamRelayReadCursor = typeof TeamRelayReadCursor.Type;

/**
 * A history page boundary. Clients treat it as opaque and only echo it back: `(createdAt,
 * eventId)` orders messages that share a second, which the old `before` number can't.
 */
export const TeamRelayChatCursor = Schema.Struct({ createdAt: Schema.Number, eventId: EventId });
export type TeamRelayChatCursor = typeof TeamRelayChatCursor.Type;

/**
 * A client's id for one mutation. A retry with the same id resends the same signed event,
 * so a send whose outcome was unknown is never posted twice. Event tag `["op", id]`.
 */
export const TeamRelayClientOperationId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/),
);
export type TeamRelayClientOperationId = typeof TeamRelayClientOperationId.Type;

/** A message this client sent: `outcome_unknown` means retry with the same `clientOperationId`. */
export const TeamRelayChatSendState = Schema.Literals([
  "pending",
  "outcome_unknown",
  "rejected",
  "delivered",
]);
export type TeamRelayChatSendState = typeof TeamRelayChatSendState.Type;

/**
 * Where a forwarded message came from, as much as the destination may know: a DM never names its
 * people, and a channel is named only when everyone in the destination could already read it.
 */
export const TeamRelayForwardSource = Schema.Union([
  Schema.TaggedStruct("dm", {}),
  Schema.TaggedStruct("channel", { name: Schema.String }),
  Schema.TaggedStruct("other", {}),
]);
export type TeamRelayForwardSource = typeof TeamRelayForwardSource.Type;

/** A mention of everyone in a channel, or everyone there who is online (tag `t3_mention`). */
export const TeamRelayGroupMention = Schema.Literals(["channel", "here", "everyone"]);
export type TeamRelayGroupMention = typeof TeamRelayGroupMention.Type;

const UserGroupId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));
/** What people type after `@` for a user group, made from its name. */
const UserGroupHandle = Schema.String.check(Schema.isPattern(/^[\p{L}\p{N}_.-]{1,64}$/u));

/**
 * A forwarded message's snapshot of the original, taken when it was forwarded (tag
 * `["t3_forward", json]`). The forwarder signs the copy; `origin` lets a viewer who can read the
 * original's conversation find it without telling anyone else which conversation that is.
 */
export const TeamRelayForward = Schema.Struct({
  id: EventId,
  author: Pubkey,
  createdAt: Schema.Number,
  content: Schema.String,
  source: TeamRelayForwardSource,
  /** sha256 of `${groupId}\n${id}` for the original's conversation. */
  origin: Sha256,
  /** Files of the original that couldn't be shared to the destination and aren't attached. */
  omittedAttachments: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type TeamRelayForward = typeof TeamRelayForward.Type;

export const TEAM_RELAY_FORWARD_TAG = "t3_forward";

/**
 * A forward's text ends with a quote of the original, so clients that don't know forwards still
 * show it. The quote's lines start with "> ", so the real header is the last one after a blank line.
 */
export const TEAM_RELAY_FORWARD_HEADER = "↪ Forwarded from ";

/** The forwarder's own comment: a forward's text without its trailing quote. */
export const teamRelayForwardComment = (content: string): string => {
  if (
    content.startsWith(TEAM_RELAY_FORWARD_HEADER) &&
    !content.includes(`\n\n${TEAM_RELAY_FORWARD_HEADER}`)
  )
    return "";
  const at = content.lastIndexOf(`\n\n${TEAM_RELAY_FORWARD_HEADER}`);
  return at === -1 ? content : content.slice(0, at).trimEnd();
};

/** Puts an edited comment back in front of the forward's quote. */
export const teamRelayForwardWithComment = (content: string, comment: string): string => {
  const quote = content.slice(teamRelayForwardComment(content).length).trimStart();
  return comment.trim() === "" ? quote : `${comment.trimEnd()}\n\n${quote}`;
};

/**
 * An invitation to join a shared T3 thread, posted as a chat message in a channel or DM. Nobody
 * gets access until they ask to join; the owner's server running The Hub then grants it. Every step is a
 * relay event, so retention and holds cover it.
 */
export const TeamRelayThreadInviteId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/),
);
export type TeamRelayThreadInviteId = typeof TeamRelayThreadInviteId.Type;

/** Levels an invite can offer. `suggest` has no host support; `full` waits on approval summaries. */
export const TeamRelayThreadInviteLevel = Schema.Literals(["view", "comment", "prompt"]);
export type TeamRelayThreadInviteLevel = typeof TeamRelayThreadInviteLevel.Type;
export const TEAM_RELAY_THREAD_INVITE_LEVELS: ReadonlyArray<TeamRelayThreadInviteLevel> = [
  "view",
  "comment",
  "prompt",
];

/** Everyone in the conversation when it was sent, or the people it names. */
export const TeamRelayThreadInviteScope = Schema.Literals(["conversation", "people"]);
export type TeamRelayThreadInviteScope = typeof TeamRelayThreadInviteScope.Type;

/** Longest an invite lives: 7 days, or 24 hours for a channel-wide invite to message the agent. */
export const TEAM_RELAY_THREAD_INVITE_MAX_SECONDS = 7 * 24 * 60 * 60;
export const TEAM_RELAY_THREAD_INVITE_PROMPT_CHANNEL_MAX_SECONDS = 24 * 60 * 60;

/** The owner's answer to one person's request to join. */
export const TeamRelayThreadInviteOutcome = Schema.Literals(["joined", "refused", "removed"]);
export type TeamRelayThreadInviteOutcome = typeof TeamRelayThreadInviteOutcome.Type;

export const TeamRelayThreadInvite = Schema.Struct({
  inviteId: TeamRelayThreadInviteId,
  /** The shared thread's group. */
  groupId: GroupId,
  level: TeamRelayThreadShareLevel,
  scope: TeamRelayThreadInviteScope,
  /** Who may join, fixed when it was sent: every key of each person then. */
  invitees: Schema.Array(Pubkey),
  /** Seconds since the epoch; null never expires. */
  expiresAt: Schema.NullOr(Schema.Number),
  /** Only when this person may see it: everyone for a conversation invite, else invitees. */
  title: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
  /** The owner's local thread, shown only to the owner (sealed to their keys). */
  threadId: Schema.optionalKey(ThreadId),
  /** `revoked` by the owner, or `deleted` with its thread. */
  state: Schema.Literals(["open", "revoked", "deleted"]),
  /** Requests to join and the owner's answers, one entry per key, newest answer wins. */
  redemptions: Schema.Array(
    Schema.Struct({
      pubkey: Pubkey,
      requestedAt: Schema.optionalKey(Schema.Number),
      outcome: Schema.optionalKey(TeamRelayThreadInviteOutcome),
      reason: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type TeamRelayThreadInvite = typeof TeamRelayThreadInvite.Type;

export const TeamRelayChatMessage = Schema.Struct({
  id: Schema.String,
  author: Pubkey,
  /** Seconds since the epoch, as the author's client set it. */
  createdAt: Schema.Number,
  content: Schema.String,
  edited: Schema.Boolean,
  attachments: Schema.Array(TeamRelayAttachment),
  /** A bot's reply: the bot thread (a shared T3 thread) that answered it. */
  botThread: Schema.optionalKey(GroupId),
  sentByWebhook: Schema.optionalKey(Schema.Literal(true)),
  buttons: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        ...PingButton.fields,
        chosenBy: Schema.optionalKey(Schema.Array(Pubkey)),
      }),
    ),
  ),
  /**
   * Sent by an agent for its author (tag `["t3_agent", environmentId, threadId]`), with the T3
   * thread the agent ran in when its ids fit a tag. Only the author's environment can open it.
   */
  sentByAgent: Schema.optionalKey(
    Schema.Struct({
      environmentId: Schema.optionalKey(TeamRelayAgentRefId),
      threadId: Schema.optionalKey(TeamRelayAgentRefId),
    }),
  ),
  /**
   * A bot asking Yes/No: answering sends `answer_approval` to `groupId`, the bot thread. Only
   * the asker's keys (`askers`) can answer; the bot's host checks that itself. `writeWindows`, for
   * a team bot's operator only, are the windows a Yes may open for their further writes.
   */
  approval: Schema.optionalKey(
    Schema.Struct({
      groupId: GroupId,
      requestId: Schema.String,
      askers: Schema.Array(Pubkey),
      writeWindows: Schema.optionalKey(Schema.Array(BotWriteWindowChoice)),
    }),
  ),
  /**
   * A bot saying an operator's write window opened (`expiresAt`, seconds) or ended (`ended`).
   * Its `holders` may end it early by sending `answer_approval` with `endWriteWindow` to `groupId`.
   */
  writeWindow: Schema.optionalKey(
    Schema.Struct({
      groupId: GroupId,
      grantId: Schema.String,
      holders: Schema.Array(Pubkey),
      expiresAt: Schema.optionalKey(Schema.Number),
      ended: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /** A thread reply (NIP-10): the thread's first message, and the message it answers if not that. */
  rootId: Schema.optionalKey(EventId),
  replyTo: Schema.optionalKey(EventId),
  /** A thread reply also shown in the channel. */
  alsoToChannel: Schema.optionalKey(Schema.Boolean),
  /** On a thread's first message: how many replies it has. */
  replyCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** People and bots the message mentions (NIP-27 `p` tags). */
  mentions: Schema.optionalKey(Schema.Array(Pubkey)),
  groupMention: Schema.optionalKey(TeamRelayGroupMention),
  /** User groups it mentions (tag `t3_group`); their members are in `mentions`. */
  userGroups: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: UserGroupId, handle: UserGroupHandle })),
  ),
  reactions: Schema.optionalKey(Schema.Array(TeamRelayReaction)),
  /** Pinned in its channel (kind 39010). */
  pinned: Schema.optionalKey(Schema.Boolean),
  /** The `op` tag of the event, so a client matches its own pending send. */
  clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  /** A forward: `content` is the forwarder's comment followed by a quote of `forwarded`. */
  forwarded: Schema.optionalKey(TeamRelayForward),
  /** An invitation to a shared T3 thread; `content` holds a plain-text summary of it. */
  threadInvite: Schema.optionalKey(TeamRelayThreadInvite),
  /** Its author hid the previews of its links, for everyone. */
  linkPreviewsHidden: Schema.optionalKey(Schema.Literal(true)),
});
export type TeamRelayChatMessage = typeof TeamRelayChatMessage.Type;

/** What a T3 host mirrors from a shared thread (kind 4011 content). */
export const TeamRelayThreadActivity = Schema.Union([
  Schema.TaggedStruct("message", {
    messageId: Schema.String,
    role: Schema.Literals(["user", "assistant", "system"]),
    text: Schema.String,
    truncated: Schema.Boolean,
  }),
  Schema.TaggedStruct("run", { runId: Schema.String, status: Schema.String }),
  Schema.TaggedStruct("request", {
    requestId: Schema.String,
    kind: Schema.String,
    status: Schema.Literals(["pending", "resolved", "expired", "cancelled"]),
  }),
  /**
   * The host's liveness: `online` until `until`, refreshed while it runs, or `deleted` when the
   * owner deleted the thread. Readers that don't know it ignore it.
   */
  Schema.TaggedStruct("host", {
    status: Schema.Literals(["online", "deleted"]),
    until: Schema.optionalKey(Schema.Number),
  }),
  /** The host's answer to a collaborator's action, after its own level check. */
  Schema.TaggedStruct("actionResult", {
    actionId: Schema.String,
    outcome: Schema.Literals(["done", "refused", "unsupported"]),
    reason: Schema.optionalKey(Schema.String),
  }),
]);
export type TeamRelayThreadActivity = typeof TeamRelayThreadActivity.Type;

export const TeamRelayThreadActivityEntry = Schema.Struct({
  id: Schema.String,
  author: Pubkey,
  createdAt: Schema.Number,
  activity: TeamRelayThreadActivity,
});
export type TeamRelayThreadActivityEntry = typeof TeamRelayThreadActivityEntry.Type;

/** A person's presence. Only `online`, `away` and `dnd` travel; `offline` is their absence. */
export const TeamRelayPresenceStatus = Schema.Literals(["online", "away", "dnd", "offline"]);
export type TeamRelayPresenceStatus = typeof TeamRelayPresenceStatus.Type;

/** How far someone else has read a channel (kind 31013), as their receipt said it. */
export const TeamRelayReadReceipt = Schema.Struct({
  /** The key that sent it; clients map it to the person with `sameAs`. */
  pubkey: Pubkey,
  eventId: EventId,
  /** The read message's `createdAt`: everything at or before it counts as read. */
  at: Schema.Number,
  /** When they read it: the receipt's own `created_at`. */
  readAt: Schema.Number,
});
export type TeamRelayReadReceipt = typeof TeamRelayReadReceipt.Type;

export const TeamRelayChatPerson = Schema.Struct({
  pubkey: Pubkey,
  displayName: Schema.String,
  /** Another of this person's keys, the one `members` and `me` use; absent for that key itself. */
  sameAs: Schema.optionalKey(Pubkey),
  /** An http(s) profile picture URL from this key's kind 0 profile. */
  picture: Schema.optionalKey(Schema.String),
  bot: Schema.optionalKey(Schema.Literal(true)),
  /** Only live team bots can join channels. Older hosts only reported the profile. */
  botCanJoinChannels: Schema.optionalKey(Schema.Boolean),
});
export type TeamRelayChatPerson = typeof TeamRelayChatPerson.Type;

const LastMessage = Schema.Struct({ author: Pubkey, text: Schema.String });

export const TeamRelayChatChannel = Schema.Struct({
  groupId: GroupId,
  name: Schema.String,
  kind: TeamRelayChannelKind,
  /** Joined (public channels are readable without joining). */
  member: Schema.Boolean,
  /** One key per person: `me` for this person, otherwise their first key. */
  members: Schema.Array(Pubkey),
  /** Shared threads only: this person's level, and whether they own it. */
  level: Schema.optionalKey(TeamRelayThreadShareLevel),
  owner: Schema.optionalKey(Schema.Boolean),
  lastActivityAt: Schema.Number,
  lastMessage: Schema.optionalKey(LastMessage),
  /** The channel's topic (NIP-29 `about`). */
  about: Schema.optionalKey(Schema.String),
  readCursor: Schema.optionalKey(TeamRelayReadCursor),
  /** Messages after `readCursor` from other people, and those of them that mention this person. */
  unreadCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  mentionCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Marked unread from this message on; cleared only by the person reading on. */
  manualUnreadAfterEventId: Schema.optionalKey(EventId),
  /** Archived channels are read-only until restored; their content is kept forever. */
  archived: Schema.optionalKey(Schema.Boolean),
  /** Only channel admins may post outside threads (39000 `posting`). */
  posting: Schema.optionalKey(Schema.Literal("admins")),
  /** Only channel admins may mention everyone here (39000 `mention_all`). */
  mentionAll: Schema.optionalKey(Schema.Literal("admins")),
  /** This person is one of those admins. */
  admin: Schema.optionalKey(Schema.Boolean),
  webhookRestriction: Schema.optionalKey(Schema.Literals(["archived", "admins"])),
  botCommands: Schema.optionalKey(Schema.Array(PingRegistration)),
  /** Pinned messages, newest pin first (kind 39010). */
  pins: Schema.optionalKey(Schema.Array(EventId)),
  /** Shared threads only: whether the owner's copy of The Hub is running, and if they deleted it. */
  hostOnline: Schema.optionalKey(Schema.Boolean),
  threadDeleted: Schema.optionalKey(Schema.Boolean),
  /** Shared threads only: it holds a bot's side of a conversation, and opens from there. */
  botThread: Schema.optionalKey(Schema.Boolean),
  /** A shared thread this person owns: the thread it mirrors on its host. */
  threadId: Schema.optionalKey(ThreadId),
});
export type TeamRelayChatChannel = typeof TeamRelayChatChannel.Type;

export const TeamRelayChatOverview = Schema.Struct({
  emoji: Schema.optionalKey(Schema.Array(PingEmoji)),
  messageActions: Schema.optionalKey(Schema.Boolean),
  me: Pubkey,
  /** From `teamrelay.mypermissions`; false hides starting confidential DMs. */
  confidentialMode: Schema.Boolean,
  channels: Schema.Array(TeamRelayChatChannel),
  /**
   * Set while the `sidebar` Ping flag is on: every channel's `lastActivityAt` is then its real last
   * message. Without it, a channel too quiet for the server's window says when it was made.
   */
  activityKnown: Schema.optionalKey(Schema.Boolean),
  /** People with a confidential conversation, newest first. */
  confidentialPeers: Schema.Array(
    Schema.Struct({
      peer: Pubkey,
      lastActivityAt: Schema.Number,
      lastMessage: Schema.optionalKey(LastMessage),
    }),
  ),
  /** Display names from profiles this person may see. */
  people: Schema.Array(TeamRelayChatPerson),
  /**
   * User groups this person can mention, with each member's main key. The relay tells only org
   * admins who is in a group, so for anyone else it is absent.
   */
  userGroups: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        id: UserGroupId,
        name: Schema.String,
        handle: UserGroupHandle,
        members: Schema.Array(Pubkey),
      }),
    ),
  ),
});
export type TeamRelayChatOverview = typeof TeamRelayChatOverview.Type;

export const TeamRelayChatHistoryInput = Schema.Struct({
  conversation: TeamRelayConversation,
  /** Messages strictly older than this `createdAt`; absent for the newest page. */
  before: Schema.optionalKey(Schema.Number),
  /** Messages strictly older than this cursor; wins over `before` on servers that send `nextCursor`. */
  cursor: Schema.optionalKey(TeamRelayChatCursor),
  /**
   * Only this thread: its first message and a page of its replies. Older servers ignore it and
   * send the conversation's page.
   */
  threadRootId: Schema.optionalKey(EventId),
});
export type TeamRelayChatHistoryInput = typeof TeamRelayChatHistoryInput.Type;

export const TeamRelayChatHistory = Schema.Struct({
  messages: Schema.Array(TeamRelayChatMessage),
  activity: Schema.Array(TeamRelayThreadActivityEntry),
  hasMore: Schema.Boolean,
  /**
   * The next older page's cursor. Older servers leave it out and ignore `cursor`, so its
   * presence is how a client knows cursors work.
   */
  nextCursor: Schema.optionalKey(TeamRelayChatCursor),
  /** A `fetchAround` page: the cursor for newer messages, when there are any. */
  newerCursor: Schema.optionalKey(TeamRelayChatCursor),
  /** Other people's read receipts in a group conversation; absent with receipts off. */
  receipts: Schema.optionalKey(Schema.Array(TeamRelayReadReceipt)),
});
export type TeamRelayChatHistory = typeof TeamRelayChatHistory.Type;

/** A page centred on one message, for jumping to a search hit or a pin. */
export const TeamRelayChatFetchAroundInput = Schema.Struct({
  conversation: TeamRelayConversation,
  eventId: EventId,
  before: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 }))),
  after: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 200 }))),
});
export type TeamRelayChatFetchAroundInput = typeof TeamRelayChatFetchAroundInput.Type;

export const TeamRelayChatSubscribeInput = Schema.Struct({
  /** The conversation on screen gets whole messages; every other one only an activity ping. */
  conversation: Schema.NullOr(TeamRelayConversation),
  /**
   * Also send each new message (not an edit or reaction) from every other conversation as an
   * `incoming` event, so the client can decide whether to notify.
   */
  incoming: Schema.optionalKey(Schema.Boolean),
});
export type TeamRelayChatSubscribeInput = typeof TeamRelayChatSubscribeInput.Type;

export const TeamRelayChatEvent = Schema.Union([
  Schema.TaggedStruct("message", { key: Schema.String, message: TeamRelayChatMessage }),
  Schema.TaggedStruct("activity", { key: Schema.String, entry: TeamRelayThreadActivityEntry }),
  Schema.TaggedStruct("deleted", { key: Schema.String, ids: Schema.Array(Schema.String) }),
  /** Something changed in a conversation not on screen. */
  Schema.TaggedStruct("ping", { key: Schema.String, at: Schema.Number }),
  /**
   * A new message in a conversation not on screen, sent only when `incoming` was asked for.
   * `inThread` is true for a thread reply when this person wrote the thread's first message or
   * replied in it.
   */
  Schema.TaggedStruct("incoming", {
    key: Schema.String,
    message: TeamRelayChatMessage,
    inThread: Schema.Boolean,
    /** It mentions everyone, this person included: for `@here`, they were online as it arrived. */
    groupMentioned: Schema.optionalKey(Schema.Literal(true)),
  }),
  /** Refetch the overview. A directory change also invalidates other open people pickers. */
  Schema.TaggedStruct("overviewChanged", { people: Schema.optionalKey(Schema.Literal(true)) }),
  /**
   * A key's presence, sent to every subscription (current statuses first, on subscribe). It
   * lapses `expiresIn` seconds after arrival unless renewed; `offline` ends it at once.
   */
  Schema.TaggedStruct("presence", {
    pubkey: Pubkey,
    status: TeamRelayPresenceStatus,
    expiresIn: Schema.Number,
  }),
  /** Someone is typing in the conversation on screen, for `expiresIn` seconds after arrival. */
  Schema.TaggedStruct("typing", { key: Schema.String, pubkey: Pubkey, expiresIn: Schema.Number }),
  /** Someone read further in the conversation on screen; sent only with receipts on. */
  Schema.TaggedStruct("receipt", { key: Schema.String, receipt: TeamRelayReadReceipt }),
  /**
   * A key's custom status from the relay (current ones first, on subscribe); `null` cleared it.
   * `at` is when it was set, so the newest across a person's keys wins over a TruSphere card's.
   */
  Schema.TaggedStruct("status", {
    pubkey: Pubkey,
    status: Schema.NullOr(TeamRelayPersonStatus),
    at: Schema.Number,
  }),
  /** Targeted live invalidation for Ping pins, bookmarks, attachments or links (flag `files`). */
  Schema.TaggedStruct("pingFilesChanged", {
    key: Schema.String,
    kind: Schema.Literals(["pins", "bookmarks", "files", "links"]),
  }),
]);
export type TeamRelayChatEvent = typeof TeamRelayChatEvent.Type;

/** Thread actions, as in team-relay's `ThreadAction`. */
export const TeamRelayThreadAction = Schema.Literals([
  "view",
  "view_diffs",
  "comment",
  "send_prompt",
  "interrupt",
  "answer_approval",
  "change_settings",
  "manage_sharing",
]);
export type TeamRelayThreadAction = typeof TeamRelayThreadAction.Type;

const SHARE_LEVEL_ORDER: ReadonlyArray<TeamRelayThreadShareLevel> = [
  "view",
  "comment",
  "suggest",
  "prompt",
  "full",
];
const ACTION_MIN_LEVEL: Record<TeamRelayThreadAction, TeamRelayThreadShareLevel> = {
  view: "view",
  view_diffs: "view",
  comment: "comment",
  send_prompt: "prompt",
  interrupt: "prompt",
  answer_approval: "full",
  change_settings: "full",
  manage_sharing: "full",
};
export const teamRelayShareLevelRank = (level: TeamRelayThreadShareLevel) =>
  SHARE_LEVEL_ORDER.indexOf(level);
/** Whether a share at `level` may take `action` directly; the host checks again on receipt. */
export const teamRelayThreadActionAllowed = (
  level: TeamRelayThreadShareLevel,
  action: TeamRelayThreadAction,
) => teamRelayShareLevelRank(level) >= teamRelayShareLevelRank(ACTION_MIN_LEVEL[action]);

/** Largest file this server uploads for a client in one call. */
export const TEAM_RELAY_MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

/**
 * A NIP-50 search of the channels and DMs this person may read; the relay enforces that. The
 * relay matches plain words, so scoping goes in the fields, never as `from:` or `in:` text.
 */
export const TeamRelayChatSearchInput = Schema.Struct({
  query: Schema.Union([TrimmedNonEmptyString.check(Schema.isMaxLength(500)), Schema.Literal("")]),
  /** Opt in to filter-only searches and a bounded scan of projected messages. */
  advanced: Schema.optionalKey(Schema.Literal(true)),
  has: Schema.optionalKey(Schema.Array(Schema.Literals(["file", "link", "reaction"]))),
  thread: Schema.optionalKey(Schema.Boolean),
  groupIds: Schema.optionalKey(Schema.Array(GroupId)),
  authors: Schema.optionalKey(Schema.Array(Pubkey)),
  /** Seconds since the epoch, inclusive. */
  since: Schema.optionalKey(Schema.Number),
  until: Schema.optionalKey(Schema.Number),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
});
export type TeamRelayChatSearchInput = typeof TeamRelayChatSearchInput.Type;

export const TeamRelayChatSearchHit = Schema.Struct({
  groupId: GroupId,
  message: TeamRelayChatMessage,
});
export type TeamRelayChatSearchHit = typeof TeamRelayChatSearchHit.Type;

/** A channel role a NIP-29 put-user can set; without one, existing members keep theirs. */
export const TeamRelayChannelRole = Schema.Literals(["member", "admin"]);
export type TeamRelayChannelRole = typeof TeamRelayChannelRole.Type;

export const TeamRelayChatAction = Schema.Union([
  PingChannelRules,
  PingSetEmoji,
  PingBotAction,
  PingRunCommand,
  Schema.TaggedStruct("post", {
    groupId: GroupId,
    content: Schema.String,
    attachments: Schema.optionalKey(Schema.Array(TeamRelayAttachment)),
    /** Reply in the thread under this message (NIP-10 `root`). */
    rootId: Schema.optionalKey(EventId),
    /** The reply's direct parent, when it isn't `rootId` (NIP-10 `reply`). */
    replyTo: Schema.optionalKey(EventId),
    alsoToChannel: Schema.optionalKey(Schema.Boolean),
    /** Mentioned people and bots, one NIP-27 `p` tag each; a mention wakes a bot. */
    mentions: Schema.optionalKey(Schema.Array(Pubkey)),
    /** Mentions everyone in the channel, or everyone online; never wakes a bot. */
    groupMention: Schema.optionalKey(TeamRelayGroupMention),
    /** User groups to mention, by id; the server names their members who are in the channel. */
    userGroups: Schema.optionalKey(Schema.Array(UserGroupId).check(Schema.isMaxLength(20))),
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  /**
   * Copies a message this person can read into a conversation they can post in, as a new message
   * they sign. Files are shared to the destination again, or left out and counted.
   */
  Schema.TaggedStruct("forward", {
    sourceGroupId: GroupId,
    eventId: EventId,
    groupId: GroupId,
    comment: Schema.optionalKey(Schema.String),
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  Schema.TaggedStruct("edit", {
    groupId: GroupId,
    eventId: EventId,
    content: TrimmedNonEmptyString,
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  Schema.TaggedStruct("delete", {
    groupId: GroupId,
    eventId: EventId,
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  Schema.TaggedStruct("join", { groupId: GroupId }),
  Schema.TaggedStruct("leave", { groupId: GroupId }),
  Schema.TaggedStruct("createChannel", {
    name: TrimmedNonEmptyString,
    private: Schema.Boolean,
  }),
  /** A standard DM: the relay can read it, so the org's retention and holds cover it. */
  Schema.TaggedStruct("startDm", { people: Schema.Array(Pubkey) }),
  /** End-to-end encrypted (NIP-17); refused unless this person has confidential mode. */
  Schema.TaggedStruct("sendConfidential", {
    peer: Pubkey,
    content: TrimmedNonEmptyString,
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  Schema.TaggedStruct("upload", {
    groupId: GroupId,
    name: TrimmedNonEmptyString,
    mime: Schema.String,
    dataBase64: Schema.String,
  }),
  Schema.TaggedStruct("download", { sha256: Sha256 }),
  /** A collaborator's request to the host of a shared thread (kind 4010). */
  Schema.TaggedStruct("threadAction", {
    groupId: GroupId,
    action: TeamRelayThreadAction,
    text: Schema.optionalKey(Schema.String),
    requestId: Schema.optionalKey(Schema.String),
    decision: Schema.optionalKey(Schema.Literals(["accept", "decline"])),
    /** With an accepted `answer_approval` on a team bot: how long the operator's writes skip asking. */
    writeWindow: Schema.optionalKey(BotWriteWindowChoice),
    /** With `answer_approval` on a bot thread: ends this write window now. */
    endWriteWindow: Schema.optionalKey(Schema.String),
  }),
  /** NIP-25 reaction. To take it back, `delete` the reaction's event (`myEventId`). */
  Schema.TaggedStruct("react", {
    groupId: GroupId,
    eventId: EventId,
    /** The reacted-to message's author, for the reaction's `p` tag. */
    author: Schema.optionalKey(Pubkey),
    emoji: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  /** NIP-29 put-user (kind 9000): add people or bots to a channel, or change their role. */
  Schema.TaggedStruct("putUser", {
    groupId: GroupId,
    people: Schema.Array(Pubkey).check(Schema.isMinLength(1)),
    role: Schema.optionalKey(TeamRelayChannelRole),
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  /** NIP-29 remove-user (kind 9001). Anyone may remove themselves; others need a channel admin. */
  Schema.TaggedStruct("removeUser", {
    groupId: GroupId,
    pubkey: Pubkey,
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  /** NIP-29 edit-metadata (kind 9002): a channel admin renames it or sets its topic. */
  Schema.TaggedStruct("editMetadata", {
    groupId: GroupId,
    name: Schema.optionalKey(TrimmedNonEmptyString),
    about: Schema.optionalKey(Schema.String),
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  /**
   * Moves this person's read cursor: forward marks read, back marks unread, and null marks the
   * whole conversation unread.
   */
  Schema.TaggedStruct("setReadCursor", {
    conversation: TeamRelayConversation,
    cursor: Schema.NullOr(TeamRelayReadCursor),
  }),
  /**
   * Marks every channel and direct message read, up to its newest message (Ping feature
   * `shortcuts`). Shared threads keep their own unread marks.
   */
  Schema.TaggedStruct("markAllRead", {}),
  Schema.TaggedStruct("search", { search: TeamRelayChatSearchInput }),
  /** Org admins only (kind 9008); DMs can't be archived. Content is kept forever. */
  Schema.TaggedStruct("archiveChannel", {
    groupId: GroupId,
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  /** Org admins only. Restores through NIP-86. */
  Schema.TaggedStruct("restoreChannel", {
    groupId: GroupId,
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  /** Pins or unpins a message for everyone in the channel (kind 39010). */
  Schema.TaggedStruct("pin", {
    groupId: GroupId,
    eventId: EventId,
    pinned: Schema.Boolean,
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  Schema.TaggedStruct("fetchAround", { around: TeamRelayChatFetchAroundInput }),
  /** Asks the owner to let this person into the thread an invite message offers. */
  Schema.TaggedStruct("redeemThreadInvite", {
    groupId: GroupId,
    eventId: EventId,
    clientOperationId: Schema.optionalKey(TeamRelayClientOperationId),
  }),
  /** Asks the owner's host to end this person's own share of a shared thread. */
  Schema.TaggedStruct("leaveThread", { groupId: GroupId }),
  /** The person used a client just now (at most once a minute): keeps their presence online. */
  Schema.TaggedStruct("reportActivity", {}),
  /**
   * Sets this person's presence by hand. `away` lasts until it is taken back; Do Not Disturb
   * ends at `doNotDisturbUntil` (epoch milliseconds), or now when that is null.
   */
  Schema.TaggedStruct("setPresence", {
    away: Schema.optionalKey(Schema.Boolean),
    doNotDisturbUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  }),
  /** The person is typing in a channel, DM or shared thread (never a confidential DM). */
  Schema.TaggedStruct("typing", { groupId: GroupId }),
]);
export type TeamRelayChatAction = typeof TeamRelayChatAction.Type;

export const TeamRelayChatActionResult = Schema.Struct({
  groupId: Schema.optionalKey(GroupId),
  eventId: Schema.optionalKey(Schema.String),
  attachment: Schema.optionalKey(TeamRelayAttachment),
  file: Schema.optionalKey(Schema.Struct({ mime: Schema.String, dataBase64: Schema.String })),
  /** A `search` action's hits, newest first. */
  found: Schema.optionalKey(Schema.Array(TeamRelayChatSearchHit)),
  searchPartial: Schema.optionalKey(Schema.Boolean),
  searchScanned: Schema.optionalKey(Schema.Int),
  /** Inclusive until for the next page, including a second split across pages. */
  searchNextUntil: Schema.optionalKey(Schema.Int),
  /** A `fetchAround` action's page. */
  around: Schema.optionalKey(TeamRelayChatHistory),
});
export type TeamRelayChatActionResult = typeof TeamRelayChatActionResult.Type;

export const TeamRelayThreadShare = Schema.Struct({
  subjectType: TeamRelayShareSubjectType,
  subjectId: Schema.String,
  level: TeamRelayThreadShareLevel,
});
export type TeamRelayThreadShare = typeof TeamRelayThreadShare.Type;

export const TeamRelayThreadShareInput = Schema.Struct({ threadId: ThreadId });

/** An invite the owner sent for one of their threads, for managing access. */
export const TeamRelayThreadInviteSummary = Schema.Struct({
  inviteId: TeamRelayThreadInviteId,
  /** The channel or DM it was posted in, and the message. */
  conversation: GroupId,
  eventId: EventId,
  level: TeamRelayThreadShareLevel,
  scope: TeamRelayThreadInviteScope,
  invitees: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  joined: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  sentAt: Schema.Number,
  expiresAt: Schema.NullOr(Schema.Number),
  state: Schema.Literals(["open", "revoked", "deleted"]),
});
export type TeamRelayThreadInviteSummary = typeof TeamRelayThreadInviteSummary.Type;

/** A local thread's sharing, as the relay reports it. `groupId` is null until first shared. */
export const TeamRelayThreadSharing = Schema.Struct({
  groupId: Schema.NullOr(GroupId),
  shares: Schema.Array(TeamRelayThreadShare),
  /** Everyone the shares reach, with their effective level after the org's caps. */
  people: Schema.Array(
    Schema.Struct({
      personId: Schema.String,
      displayName: Schema.NullOr(Schema.String),
      level: TeamRelayThreadShareLevel,
    }),
  ),
  /** Who this person may share the thread with (`teamrelay.sharetargets`). */
  candidates: Schema.Struct({
    people: Schema.Array(Schema.Struct({ id: Schema.String, displayName: Schema.String })),
    groups: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    channels: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  }),
  /** The highest level a share can give each role; null when org settings aren't readable. */
  caps: Schema.NullOr(Schema.Record(TeamRelayOrgRole, TeamRelayThreadShareLevel)),
  /** Invites posted in Messaging for this thread, newest first. Older servers leave it out. */
  invites: Schema.optionalKey(Schema.Array(TeamRelayThreadInviteSummary)),
});
export type TeamRelayThreadSharing = typeof TeamRelayThreadSharing.Type;

/** The org's people this person can name, by relay person id (`teamrelay.sharetargets`). */
export const TeamRelayPeopleCandidates = Schema.Struct({
  people: Schema.Array(Schema.Struct({ id: Schema.String, displayName: Schema.String })),
});
export type TeamRelayPeopleCandidates = typeof TeamRelayPeopleCandidates.Type;

export const TeamRelayThreadShareAction = Schema.Union([
  Schema.TaggedStruct("share", {
    threadId: ThreadId,
    subjectType: TeamRelayShareSubjectType,
    subjectId: TrimmedNonEmptyString,
    level: TeamRelayThreadShareLevel,
  }),
  Schema.TaggedStruct("unshare", {
    threadId: ThreadId,
    subjectType: TeamRelayShareSubjectType,
    subjectId: TrimmedNonEmptyString,
  }),
  /**
   * Posts an invite in a channel or DM (or a reply in one of its threads). `people` limits it to
   * some of the conversation's people; without it, everyone in it now may join.
   */
  Schema.TaggedStruct("invite", {
    threadId: ThreadId,
    conversation: GroupId,
    rootId: Schema.optionalKey(EventId),
    alsoToChannel: Schema.optionalKey(Schema.Boolean),
    people: Schema.optionalKey(Schema.Array(Pubkey).check(Schema.isMinLength(1))),
    level: TeamRelayThreadInviteLevel,
    /** The thread's project, as the inviting client names it; shown with the title. */
    project: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
    /** Null never expires, which only a one-to-one DM may choose. */
    expiresInSeconds: Schema.NullOr(
      Schema.Int.check(
        Schema.isBetween({ minimum: 60, maximum: TEAM_RELAY_THREAD_INVITE_MAX_SECONDS }),
      ),
    ),
  }),
  /** Stops new joins from an invite; people who joined keep their access. */
  Schema.TaggedStruct("revokeInvite", { inviteId: TeamRelayThreadInviteId }),
  /** Ends one person's direct share and keeps them from rejoining through an invite. */
  Schema.TaggedStruct("removePerson", {
    threadId: ThreadId,
    personId: TrimmedNonEmptyString,
  }),
  /** Revokes every share and every open invite of the thread. */
  Schema.TaggedStruct("stopSharing", { threadId: ThreadId }),
]);
export type TeamRelayThreadShareAction = typeof TeamRelayThreadShareAction.Type;

/** `teamrelay.compliance.directory`: everyone and every channel, for picking hold scope. */
export const TeamRelayComplianceDirectory = Schema.Struct({
  people: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      email: Schema.String,
      displayName: Schema.String,
      orgRole: TeamRelayOrgRole,
      status: Schema.String,
    }),
  ),
  channels: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      groupId: Schema.String,
      name: Schema.String,
      kind: Schema.String,
      archivedAt: Schema.NullOr(Schema.String),
    }),
  ),
});
export type TeamRelayComplianceDirectory = typeof TeamRelayComplianceDirectory.Type;
