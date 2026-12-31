import { BOT_WRITE_WINDOW_CHOICES, type BotWriteWindowChoice } from "@t3tools/contracts/bots";
import {
  TEAM_RELAY_FORWARD_TAG,
  TeamRelayForward,
  TEAM_RELAY_AGENT_REF_ID,
  type TeamRelayAttachment,
  type TeamRelayChatMessage,
  type TeamRelayReaction,
  type TeamRelayThreadInvite,
} from "@t3tools/contracts/teamRelayChat";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { botButtons } from "./ping/PingBotCommands.ts";
import { KIND, tagValue, tagValues, threadRefsOf, type NostrEvent } from "./nostr.ts";
import { groupMentionOf, userGroupsOf } from "./ping/pingMentions.ts";
import type { RelayConnection } from "./relayConnection.ts";
import {
  inviteMetaFor,
  inviteThreadIdFor,
  parseInvite,
  parseInviteReaction,
  reactionTarget,
  type InviteReaction,
  type InviteRecord,
} from "./threadInvites.ts";
import { isBookmarkEvent, isBookmarkReaction } from "./ping/PingFilesBookmarks.ts";

const WINDOW = 500;
const HEX = /^[0-9a-f]{64}$/;
const attachmentsOf = (event: Pick<NostrEvent, "tags">): Array<TeamRelayAttachment> =>
  event.tags.flatMap((tag) => {
    if (tag[0] !== "imeta") return [];
    const fields = new Map(
      tag.slice(1).map((part) => {
        const space = part.indexOf(" ");
        return [part.slice(0, space), part.slice(space + 1)] as const;
      }),
    );
    const sha256 = fields.get("x");
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256)) return [];
    return [
      {
        sha256,
        name: fields.get("name") ?? sha256.slice(0, 12),
        mime: fields.get("m") ?? "application/octet-stream",
        size: Number(fields.get("size") ?? 0) || 0,
      },
    ];
  });

const GROUP_ID = /^[a-z0-9_-]{1,64}$/;

const decodeForward = Schema.decodeOption(Schema.fromJsonString(TeamRelayForward));

/** A forward's snapshot; a malformed tag leaves the message as its plain-text quote. */
const forwardOf = (event: Pick<NostrEvent, "tags">): TeamRelayForward | undefined => {
  const json = event.tags.find((tag) => tag[0] === TEAM_RELAY_FORWARD_TAG)?.[1];
  return json === undefined ? undefined : Option.getOrUndefined(decodeForward(json));
};

/** Tag `["t3_agent", environmentId?, threadId?]`: an agent sent this for its author. */
const AGENT_TAG = "t3_agent";

export const agentTag = (agent: {
  readonly environmentId: string;
  readonly threadId: string;
}): Array<string> =>
  TEAM_RELAY_AGENT_REF_ID.test(agent.environmentId) && TEAM_RELAY_AGENT_REF_ID.test(agent.threadId)
    ? [AGENT_TAG, agent.environmentId, agent.threadId]
    : [AGENT_TAG];

const sentByAgentOf = (event: NostrEvent): TeamRelayChatMessage["sentByAgent"] => {
  const tag = event.tags.find((candidate) => candidate[0] === AGENT_TAG);
  if (tag === undefined) return undefined;
  const [, environmentId, threadId] = tag;
  return environmentId !== undefined &&
    threadId !== undefined &&
    TEAM_RELAY_AGENT_REF_ID.test(environmentId) &&
    TEAM_RELAY_AGENT_REF_ID.test(threadId)
    ? { environmentId, threadId }
    : {};
};

/** Tag `["t3_write_windows", ...choices]` on a bot's approval question: what a Yes may open. */
export const WRITE_WINDOWS_TAG = "t3_write_windows";
/** Tag `["t3_write_window", botThread, grantId, expiresAt seconds | "ended"]`. */
export const WRITE_WINDOW_TAG = "t3_write_window";

const isWindowChoice = (value: string): value is BotWriteWindowChoice =>
  (BOT_WRITE_WINDOW_CHOICES as ReadonlyArray<string>).includes(value);

const writeWindowOf = (
  event: NostrEvent,
  holders: ReadonlyArray<string>,
): TeamRelayChatMessage["writeWindow"] => {
  const tag = event.tags.find((candidate) => candidate[0] === WRITE_WINDOW_TAG);
  const [, groupId, grantId, state] = tag ?? [];
  if (groupId === undefined || grantId === undefined || state === undefined) return undefined;
  if (!GROUP_ID.test(groupId)) return undefined;
  if (state === "ended") return { groupId, grantId, holders: [...holders], ended: true };
  const expiresAt = Number(state);
  return Number.isFinite(expiresAt)
    ? { groupId, grantId, holders: [...holders], expiresAt }
    : undefined;
};

/** Tag `["t3_previews", "off" | "on"]` on an edit: its author hid the link previews, or shows them. */
export const LINK_PREVIEWS_TAG = "t3_previews";

const editedMessage = (
  { linkPreviewsHidden: _, ...message }: TeamRelayChatMessage,
  event: NostrEvent,
): TeamRelayChatMessage => {
  const previews = tagValue(event, LINK_PREVIEWS_TAG);
  return {
    ...message,
    // Changing only the previews is an edit to the relay, but not to a reader.
    edited: message.edited || previews === undefined || event.content !== message.content,
    content: event.content,
    ...(previews === "off" ? { linkPreviewsHidden: true } : {}),
  };
};

const messageOf = (event: NostrEvent): TeamRelayChatMessage => {
  const botThread = tagValue(event, "t3_thread");
  const buttons = botButtons(event);
  const sentByAgent = sentByAgentOf(event);
  const approval = event.tags.find((tag) => tag[0] === "approval");
  const refs = threadRefsOf(event);
  const mentions = [...new Set(tagValues(event, "p").filter((p) => HEX.test(p)))];
  const writeWindows = event.tags
    .find((tag) => tag[0] === WRITE_WINDOWS_TAG)
    ?.slice(1)
    .filter(isWindowChoice);
  const writeWindow = writeWindowOf(event, mentions);
  const forwarded = forwardOf(event);
  const groupMention = groupMentionOf(event);
  const userGroups = userGroupsOf(event);
  return {
    ...(refs.rootId && HEX.test(refs.rootId)
      ? {
          rootId: refs.rootId,
          ...(refs.replyTo && HEX.test(refs.replyTo) ? { replyTo: refs.replyTo } : {}),
          alsoToChannel: refs.alsoToChannel,
        }
      : {}),
    ...(mentions.length ? { mentions } : {}),
    ...(groupMention === undefined ? {} : { groupMention }),
    ...(userGroups.length ? { userGroups } : {}),
    id: event.id,
    author: event.pubkey,
    createdAt: event.created_at,
    content: event.content,
    edited: false,
    attachments: attachmentsOf(event),
    ...(tagValue(event, "webhook") ? { sentByWebhook: true as const } : {}),
    ...(buttons ? { buttons } : {}),
    ...(botThread !== undefined && GROUP_ID.test(botThread) ? { botThread } : {}),
    ...(sentByAgent === undefined ? {} : { sentByAgent }),
    ...(approval?.[1] !== undefined && approval[2] !== undefined && GROUP_ID.test(approval[1])
      ? {
          approval: {
            groupId: approval[1],
            requestId: approval[2],
            askers: mentions,
            ...(writeWindows !== undefined && writeWindows.length > 0 ? { writeWindows } : {}),
          },
        }
      : {}),
    ...(writeWindow === undefined ? {} : { writeWindow }),
    ...(forwarded === undefined ? {} : { forwarded }),
  };
};

interface InviteEvent {
  readonly author: string;
  readonly createdAt: number;
  readonly reaction: InviteReaction;
}

interface Entry {
  readonly groupId: string;
  message: TeamRelayChatMessage;
  readonly reactions: Map<string, { emoji: string; author: string }>;
  readonly replies: Map<string, string>;
  readonly clicks: Map<string, { button: string; author: string }>;
  /** A thread invite, and the requests, answers and closings posted on it. */
  readonly invite?: InviteRecord;
  readonly inviteEvents: Map<string, InviteEvent>;
}

const entryOf = (event: NostrEvent): Entry => {
  const invite = event.kind === KIND.chat ? parseInvite(event) : null;
  return {
    groupId: tagValue(event, "h")!,
    message: messageOf(event),
    reactions: new Map(),
    replies: new Map(),
    clicks: new Map(),
    ...(invite ? { invite } : {}),
    inviteEvents: new Map(),
  };
};

/**
 * The invite as this key sees it. Only the invite's author can answer or close it; anyone may
 * ask to join, and the author's server decides.
 */
const inviteView = (
  invite: InviteRecord,
  events: ReadonlyMap<string, InviteEvent>,
  secretKey: Uint8Array,
  me: string,
): TeamRelayThreadInvite => {
  let state: TeamRelayThreadInvite["state"] = "open";
  const requested = new Map<string, number>();
  const answers = new Map<
    string,
    { at: number; outcome: "joined" | "refused" | "removed"; reason?: string }
  >();
  for (const { author, createdAt, reaction } of events.values()) {
    if (reaction.inviteId !== invite.inviteId) continue;
    if (reaction._tag === "redeem") {
      requested.set(author, Math.max(requested.get(author) ?? 0, createdAt));
      continue;
    }
    if (author !== invite.author) continue;
    if (reaction._tag === "state") {
      if (state !== "deleted") state = reaction.state;
      continue;
    }
    const previous = answers.get(reaction.person);
    if (!previous || createdAt >= previous.at)
      answers.set(reaction.person, {
        at: createdAt,
        outcome: reaction.outcome,
        ...(reaction.reason ? { reason: reaction.reason } : {}),
      });
  }
  const meta = inviteMetaFor(invite, secretKey, me);
  const threadId = inviteThreadIdFor(invite, secretKey, me);
  return {
    inviteId: invite.inviteId,
    groupId: invite.groupId,
    level: invite.level,
    scope: invite.scope,
    invitees: invite.invitees,
    expiresAt: invite.expiresAt,
    ...(meta ? { title: meta.title, ...(meta.project ? { project: meta.project } : {}) } : {}),
    ...(invite.note === undefined ? {} : { note: invite.note }),
    ...(threadId === undefined ? {} : { threadId: ThreadId.make(threadId) }),
    state,
    redemptions: [...new Set([...requested.keys(), ...answers.keys()])].map((pubkey) => {
      const requestedAt = requested.get(pubkey);
      const answer = answers.get(pubkey);
      // A request after the last answer is still waiting for the owner.
      const answered = answer && (requestedAt === undefined || answer.at >= requestedAt);
      return {
        pubkey,
        ...(requestedAt === undefined ? {} : { requestedAt }),
        ...(answered
          ? { outcome: answer.outcome, ...(answer.reason ? { reason: answer.reason } : {}) }
          : {}),
      };
    }),
  };
};

const render = (entry: Entry, me: string, secretKey: Uint8Array): TeamRelayChatMessage => {
  const reactions = new Map<string, TeamRelayReaction & { authors: string[] }>();
  for (const [id, { emoji, author }] of entry.reactions) {
    const previous = reactions.get(emoji);
    const authors = previous?.authors ?? [];
    authors.push(author);
    reactions.set(emoji, {
      authors,
      ...previous,
      emoji,
      count: (previous?.count ?? 0) + 1,
      ...(author === me ? { myEventId: id } : {}),
    });
  }
  return {
    ...entry.message,
    ...(entry.clicks.size && entry.message.buttons
      ? {
          buttons: entry.message.buttons.map((button) => {
            const chosenBy = new Set<string>();
            for (const click of entry.clicks.values())
              if (click.button === button.id) chosenBy.add(click.author);
            return chosenBy.size ? { ...button, chosenBy: [...chosenBy] } : button;
          }),
        }
      : {}),
    ...(entry.message.rootId ? {} : { replyCount: entry.replies.size }),
    ...(reactions.size ? { reactions: [...reactions.values()] } : {}),
    ...(entry.invite
      ? { threadInvite: inviteView(entry.invite, entry.inviteEvents, secretKey, me) }
      : {}),
  };
};

// A card can itself be a reply, so the chosen button and the thread count may update different rows.
const applyClick = (entries: Map<string, Entry>, event: NostrEvent) => {
  if (event.kind !== KIND.chat) return;
  const tag = event.tags.find((t) => t[0] === "ping_click");
  const id = tag?.[1];
  const button = tag?.[2];
  if (!id || !button || !tagValues(event, "e").includes(id)) return;
  const entry = entries.get(id);
  if (
    !entry ||
    entry.groupId !== tagValue(event, "h") ||
    entry.clicks.size >= WINDOW ||
    !entry.message.buttons?.some((b) => b.id === button) ||
    !tagValues(event, "p").includes(entry.message.author)
  )
    return;
  entry.clicks.set(event.id, { button, author: event.pubkey });
  return entry;
};

const applyRelated = (entries: Map<string, Entry>, event: NostrEvent) => {
  if (isBookmarkEvent(event) || isBookmarkReaction(event)) return;
  const invite = event.kind === KIND.reaction ? parseInviteReaction(event) : null;
  if (invite) {
    const entry = entries.get(reactionTarget(event) ?? "");
    if (!entry?.invite || entry.groupId !== tagValue(event, "h")) return;
    if (entry.inviteEvents.size >= WINDOW) return;
    entry.inviteEvents.set(event.id, {
      author: event.pubkey,
      createdAt: event.created_at,
      reaction: invite,
    });
    return entry;
  }
  const target =
    event.kind === KIND.chat
      ? threadRefsOf(event).rootId
      : event.kind === KIND.messageEdit
        ? tagValue(event, "d")
        : tagValues(event, "e").at(-1);
  const entry = target && entries.get(target);
  if (!entry || entry.groupId !== tagValue(event, "h")) return;
  switch (event.kind) {
    case KIND.chat:
      if (entry.message.rootId || entry.replies.size >= WINDOW) return;
      entry.replies.set(event.id, event.pubkey);
      break;
    case KIND.messageEdit:
      if (event.pubkey !== entry.message.author) return;
      entry.message = editedMessage(entry.message, event);
      break;
    case KIND.reaction:
      if (entry.reactions.size >= WINDOW || event.content.length > 64) return;
      entry.reactions.set(event.id, { emoji: event.content || "+", author: event.pubkey });
      break;
    default:
      return;
  }
  return entry;
};

/** Only recent messages can need live replacements. A new page always reads through the relay. */
export const makeChatMessages = (connection: RelayConnection, secretKey: Uint8Array) => {
  const recent = new Map<string, Entry>();
  const remember = (entry: Entry) => {
    recent.delete(entry.message.id);
    recent.set(entry.message.id, entry);
    if (recent.size > WINDOW) recent.delete(recent.keys().next().value!);
  };

  const projectPage = Effect.fn("TeamRelayChat.project")(function* (
    events: ReadonlyArray<NostrEvent>,
    cache: boolean,
    editsOnly = false,
  ) {
    const entries = new Map(
      events.filter((e) => !isBookmarkEvent(e)).map((e) => [e.id, entryOf(e)]),
    );
    if (!entries.size) return { messages: [], reactionsLimited: false };
    const ids = [...entries.keys()];
    const groups = [...new Set([...entries.values()].map((e) => e.groupId))];
    const related = yield* connection.query([
      { kinds: [KIND.messageEdit], "#h": groups, "#d": ids, limit: ids.length },
      ...(editsOnly
        ? []
        : [
            { kinds: [KIND.reaction], "#h": groups, "#e": ids, limit: WINDOW * 2 },
            { kinds: [KIND.chat], "#h": groups, "#e": ids, limit: WINDOW },
          ]),
    ]);
    let reactionCount = 0;
    for (const event of [...related].reverse()) {
      if (event.kind === KIND.reaction) reactionCount++;
      applyRelated(entries, event);
      applyClick(entries, event);
    }
    const messages = [...entries.values()].map((entry) => {
      if (cache) remember(entry);
      return render(entry, connection.pubkey, secretKey);
    });
    return { messages, reactionsLimited: reactionCount >= WINDOW * 2 };
  });

  const project = (...args: Parameters<typeof projectPage>) =>
    projectPage(...args).pipe(Effect.map((page) => page.messages));

  const update = (event: NostrEvent): TeamRelayChatMessage[] => {
    if (isBookmarkEvent(event) || isBookmarkReaction(event)) return [];
    const changed = new Set<Entry>();
    if (event.kind === KIND.chat) {
      const entry = entryOf(event);
      remember(entry);
      changed.add(entry);
    }
    if (event.kind === KIND.deletion) {
      const ids = new Set(tagValues(event, "e"));
      for (const [id, entry] of recent) {
        if (entry.groupId !== tagValue(event, "h")) continue;
        if (ids.has(id) && entry.message.author === event.pubkey) {
          recent.delete(id);
          continue;
        }
        for (const deleted of ids) {
          if (entry.clicks.get(deleted)?.author === event.pubkey) {
            entry.clicks.delete(deleted);
            changed.add(entry);
          }
          if (entry.replies.get(deleted) === event.pubkey) {
            entry.replies.delete(deleted);
            changed.add(entry);
          }
          if (entry.reactions.get(deleted)?.author === event.pubkey) {
            entry.reactions.delete(deleted);
            changed.add(entry);
          }
        }
      }
    } else {
      const card = applyClick(recent, event);
      if (card) changed.add(card);
      const target = applyRelated(recent, event);
      if (target) changed.add(target);
    }
    return [...changed].map((entry) => render(entry, connection.pubkey, secretKey));
  };

  /**
   * Who wrote a thread's first message and its replies, when that message is still cached;
   * undefined when it isn't (the caller asks the relay).
   */
  const threadAuthors = (rootId: string): ReadonlySet<string> | undefined => {
    const entry = recent.get(rootId);
    return entry === undefined
      ? undefined
      : new Set([entry.message.author, ...entry.replies.values()]);
  };

  return { project, projectPage, update, threadAuthors };
};
