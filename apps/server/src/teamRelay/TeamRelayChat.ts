/**
 * Team Relay chat (Messaging) as this server's person: channels and standard DMs (NIP-29), confidential
 * DMs (NIP-17 gift wraps, only with confidential mode), files (Blossom) and actions in threads
 * shared with this person. One relay session per key, opened on first use; clients get decoded
 * messages and never the key. The relay decides every read and write.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import { extractPingLinks, PING_FILES_MAX_UPLOAD_BYTES } from "@t3tools/contracts/pingFiles";
import {
  TEAM_RELAY_FORWARD_HEADER,
  TEAM_RELAY_FORWARD_TAG,
  TEAM_RELAY_MAX_UPLOAD_BYTES,
  TeamRelayForward,
  TeamRelayThreadActivity,
  teamRelayConversationKey,
  type TeamRelayAttachment,
  type TeamRelayChatAction,
  type TeamRelayChatActionResult,
  type TeamRelayChatChannel,
  type TeamRelayChatEvent,
  type TeamRelayChatHistory,
  type TeamRelayChatHistoryInput,
  type TeamRelayChatMessage,
  type TeamRelayChatOverview,
  type TeamRelayChatSubscribeInput,
  type TeamRelayForwardSource,
  type TeamRelayPresenceStatus,
  type TeamRelayThreadActivityEntry,
  type TeamRelayReadCursor,
} from "@t3tools/contracts/teamRelayChat";
import { pingKeywordMatcher, type PingKeywordMatcher } from "@t3tools/shared/pingKeywords";
import {
  TeamRelayError,
  TeamRelayIdentity,
  teamRelayBotState,
  type TeamRelayThreadShareLevel,
} from "@t3tools/contracts/teamRelay";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { type TeamRelayPersonStatus } from "@t3tools/contracts/teamRelayPeople";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { agentTag, LINK_PREVIEWS_TAG, makeChatMessages } from "./chatMessages.ts";
import {
  editMetadataTags,
  giftWrapDm,
  KIND,
  mentionTags,
  ProfileContent,
  profileIsBot,
  profileName,
  profilePicture,
  putUserTags,
  reactionTags,
  removeUserTags,
  searchFilter,
  signEvent,
  tagValue,
  tagValues,
  ThreadActionPayload,
  threadReplyTags,
  unwrapGiftWrap,
  type NostrEvent,
  type Rumor,
} from "./nostr.ts";
import {
  makeThrottle,
  newestReceipts,
  parsePresence,
  parseReceipt,
  parseStatus,
  parseTyping,
  PRESENCE_HEARTBEAT_SECONDS,
  presenceDraft,
  presenceStatus,
  receiptDraft,
  statusDraft,
  TYPING_THROTTLE_SECONDS,
  typingDraft,
} from "./presence.ts";
import {
  GROUP_ADMINS,
  EMOJI_KIND,
  channelRules,
  changeChannel,
  emojiTags,
  pingDisabled,
  readEmoji,
  setEmoji,
} from "./ping/PingEmoji.ts";
import { COMMAND_TOPIC, readCommands, sendToBot } from "./ping/PingBotCommands.ts";
import { publishMessageEdit } from "./ping/pingMessageEdits.ts";
import { messageableBotPubkeys } from "./botVisibility.ts";
import { loadDirectory, withDirectorySameAs, type DirectoryPerson } from "./directory.ts";
import { newestMessages } from "./ping/newestMessages.ts";
import { turnedOff } from "./ping/turnedOff.ts";
import {
  groupMentionOf,
  groupMentionTags,
  loadUserGroups,
  type UserGroup,
} from "./ping/pingMentions.ts";
import { openReadCursors } from "./readCursors.ts";
import {
  ACTIVITY_TOPIC,
  DELETED_TOPIC,
  HOST_TOPIC,
  parseInvite,
  redeemTags,
} from "./threadInvites.ts";
import { openRelayConnection, type RelayConnection } from "./relayConnection.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelaySocket from "./TeamRelaySocket.ts";
import { PING_FILES_TEMP_SUBDIR, streamCopyBlossomBlob } from "./ping/PingFilesBlossom.ts";
import { isBookmarkEvent, isBookmarkReaction } from "./ping/PingFilesBookmarks.ts";
import { newestPinEvent, pinIdsFromEvent, publishChannelPin } from "./ping/PingPinsLogic.ts";

type ChatSubscription = TeamRelayChatSubscribeInput & {
  readonly inbox?: (event: NostrEvent | undefined) => Effect.Effect<boolean>;
};

export class TeamRelayChat extends Context.Service<
  TeamRelayChat,
  {
    readonly overview: Effect.Effect<TeamRelayChatOverview, TeamRelayError>;
    readonly history: (
      input: TeamRelayChatHistoryInput,
    ) => Effect.Effect<TeamRelayChatHistory, TeamRelayError>;
    /**
     * Live events. `present` marks a person's client (not an agent's wait): while one is
     * subscribed, this server sends the person's presence.
     */
    readonly subscribe: (
      input: ChatSubscription,
      options?: { readonly present?: boolean },
    ) => Stream.Stream<TeamRelayChatEvent, TeamRelayError>;
    readonly act: (
      action: TeamRelayChatAction,
    ) => Effect.Effect<TeamRelayChatActionResult, TeamRelayError>;
    /**
     * Posts a message an agent wrote for this person, as this person, tagged with the agent's
     * thread so clients label it. Server-side only: agents reach it through MCP tools.
     */
    readonly postAsAgent: (
      post: AgentPost,
    ) => Effect.Effect<{ readonly eventId: string; readonly createdAt: number }, TeamRelayError>;
    /**
     * Publishes this person's custom status (`null` clears it) so others' cards change live.
     * False when the relay doesn't take status events yet; TruSphere still has it.
     */
    readonly publishStatus: (status: TeamRelayPersonStatus | null) => Effect.Effect<boolean>;
    /**
     * This person's relay session, for server-side work done as them (thread invites). Never
     * hand it to a client: it signs as this person.
     */
    readonly personSession: Effect.Effect<PersonSession, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelayChat") {}

/** Which relay a computer is signed in to, and as whom. */
export const relayAccount = (credentials: { readonly url: string; readonly pubkey: string }) =>
  `${credentials.url}|${credentials.pubkey}`;

export interface PersonSession {
  readonly me: string;
  readonly account: string;
  readonly secretKey: Uint8Array;
  readonly connection: RelayConnection;
  /** Every active key of this person, one per computer, this server's first; asks the relay. */
  readonly keys: Effect.Effect<ReadonlyArray<string>, TeamRelayError>;
  readonly membership: Effect.Effect<Membership, TeamRelayError>;
  readonly channelReadAt: (id: string) => number;
  /** The words that count as a mention of this person when a channel message has one. */
  readonly countKeywords: (keywords: ReadonlyArray<string>) => Effect.Effect<void>;
  /** Held while an edit is built from the message's newest one and published. */
  readonly editing: Semaphore.Semaphore;
}

export interface AgentPost {
  readonly groupId: string;
  readonly content: string;
  readonly agent: { readonly environmentId: string; readonly threadId: string };
}

const PAGE = 50;
const RECENT_LIMIT = 300;
const UNREAD_LIMIT = 500;
const FILTERS_PER_REQUEST = 10;
/** A host heartbeat older than this says nothing; hosts refresh well inside it. */
const HOST_LOOKBACK_SECONDS = 15 * 60;
/** NIP-59 backdates wraps up to two days, so a live wrap filter has to reach that far back. */
const WRAP_LOOKBACK_SECONDS = 2 * 24 * 60 * 60 + 60;
const CONFIDENTIAL_LOAD_LIMIT = 500;
const STATUS_LOAD_LIMIT = 1000;
/** Leaving is an action, and the relay renews an old grant before each one: that isn't a new share. */
const LEAVE_RENEWAL_SECONDS = 10;

const LIVE_KINDS = [
  KIND.profile,
  KIND.chat,
  KIND.reaction,
  KIND.messageEdit,
  KIND.deletion,
  KIND.threadActivity,
  KIND.groupMetadata,
  KIND.groupMembers,
  KIND.threadGrant,
  KIND.presence,
  KIND.typing,
  KIND.readReceipt,
];

const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodeActivity = Schema.decodeOption(Schema.fromJsonString(TeamRelayThreadActivity));
const encodeProfile = Schema.encodeSync(ProfileContent);
const encodePayload = Schema.encodeSync(ThreadActionPayload);
const encodeForward = Schema.encodeSync(Schema.fromJsonString(TeamRelayForward));

const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });

/** NIP-92 `imeta` tags carry each attachment; the message text stays plain. */
const attachmentTag = (a: TeamRelayAttachment) => [
  "imeta",
  `x ${a.sha256}`,
  `m ${a.mime}`,
  `size ${a.size}`,
  `name ${a.name}`,
];

/** Names a message's conversation only to someone who already knows its group id. */
export const forwardOrigin = (groupId: string, eventId: string) =>
  bytesToHex(sha256(new TextEncoder().encode(`${groupId}\n${eventId}`)));

/**
 * What the destination may learn about where a message came from. A channel is named only when
 * it is public or everyone in the destination is already in it.
 */
const forwardSourceOf = (
  source: TeamRelayChatChannel,
  destination: TeamRelayChatChannel,
): TeamRelayForwardSource =>
  source.kind === "dm"
    ? { _tag: "dm" }
    : source.kind !== "t3_thread" &&
        (source.kind === "public" ||
          destination.members.every((member) => source.members.includes(member)))
      ? { _tag: "channel", name: source.name }
      : { _tag: "other" };

/** The quote clients without forwards show: a header line, then the original as "> " lines. */
const forwardText = (input: {
  readonly comment: string;
  readonly authorName: string;
  readonly forward: TeamRelayForward;
  readonly attached: number;
}) => {
  const { source, content, omittedAttachments } = input.forward;
  const where =
    source._tag === "dm"
      ? " in a direct message"
      : source._tag === "channel"
        ? ` in #${source.name}`
        : "";
  const files = [
    ...(input.attached > 0 ? [`${input.attached} file${input.attached === 1 ? "" : "s"}`] : []),
    ...(omittedAttachments
      ? [`${omittedAttachments} file${omittedAttachments === 1 ? "" : "s"} not included`]
      : []),
  ];
  const quote = [
    `${TEAM_RELAY_FORWARD_HEADER}${input.authorName}${where}`,
    ...(content === "" ? [] : content.split("\n").map((line) => `> ${line}`)),
    ...(files.length > 0 ? [`> (${files.join(", ")})`] : []),
  ].join("\n");
  return input.comment.trim() === "" ? quote : `${input.comment.trimEnd()}\n\n${quote}`;
};

const activityOf = (event: NostrEvent): TeamRelayThreadActivityEntry | null => {
  const activity = decodeActivity(event.content);
  return activity._tag === "Some"
    ? { id: event.id, author: event.pubkey, createdAt: event.created_at, activity: activity.value }
    : null;
};

/** The newest event per `d` tag (replaceable state such as 39000), NIP-01 order. */
const newestByD = (events: ReadonlyArray<NostrEvent>) => {
  const out = new Map<string, NostrEvent>();
  for (const event of events) {
    const d = tagValue(event, "d") ?? "";
    const best = out.get(d);
    if (
      !best ||
      event.created_at > best.created_at ||
      (event.created_at === best.created_at && event.id < best.id)
    )
      out.set(d, event);
  }
  return out;
};

/** A host's liveness heartbeat: not activity anyone should be told about. */
const isHostBeat = (event: NostrEvent) =>
  event.kind === KIND.threadActivity && tagValues(event, "t").includes(HOST_TOPIC);

const noteNewest = (
  { newest, deleted }: Pick<Session, "newest" | "deleted">,
  events: ReadonlyArray<NostrEvent>,
) => {
  for (const event of events) {
    // A request that was under way can still bring one its author deleted since.
    if (deleted.get(event.id) === event.pubkey || isBookmarkEvent(event)) continue;
    const groupId = event.kind === KIND.chat ? tagValue(event, "h") : undefined;
    if (groupId !== undefined && event.created_at > (newest.get(groupId)?.at ?? -1))
      newest.set(groupId, { eventId: event.id, at: event.created_at });
  }
};

const randomId = (bytes: number) => bytesToHex(randomBytes(bytes));

/**
 * Which shared threads' hosts are running now, and which threads their owners deleted. Only a
 * thread's host or owner may post its activity, so the relay vouches for who sent these.
 */
const hostStatus = (events: ReadonlyArray<NostrEvent>, now: number) => {
  const online = new Set<string>();
  const deleted = new Set<string>();
  for (const event of events) {
    const groupId = tagValue(event, "h");
    const activity = decodeActivity(event.content);
    if (!groupId || activity._tag !== "Some" || activity.value._tag !== "host") continue;
    if (activity.value.status === "deleted") deleted.add(groupId);
    else if ((activity.value.until ?? 0) > now) online.add(groupId);
  }
  for (const groupId of deleted) online.delete(groupId);
  return { online, deleted };
};

const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "channel";

/** A message as its wrap said it: `author` and `to` may be any key of their person. */
interface ConfidentialEntry {
  readonly author: string;
  readonly to: string;
  readonly message: TeamRelayChatMessage;
}

interface Counts {
  readonly after: number;
  /** Whether group mentions were counted, so turning them on or off counts again. */
  readonly groupMentions: boolean;
  unreadCount: number;
  mentionCount: number;
}

interface Membership {
  readonly members: ReadonlyMap<string, NostrEvent>;
  readonly shared: ReadonlySet<string>;
}

interface Session {
  watchEmoji?: Effect.Effect<void>;
  keywords?: { readonly key: string; readonly matcher: PingKeywordMatcher | null };
  membership?: Membership;
  counts: Map<string, Counts>;
  /**
   * Each channel's newest message, as far as anything read here told: no entry when nothing did,
   * null when its last message was deleted. Kept by channel, so news in one doesn't forget the
   * others.
   */
  readonly newest: Map<string, TeamRelayReadCursor | null>;
  /**
   * Messages someone asked to delete while this ran, and who: only their author can. They are not
   * activity, also not as the last one read.
   */
  readonly deleted: Map<string, string>;
  revision: number;
  /** The conversations the last overview listed, and any heard from since; null before the first. */
  listed: Set<string> | null;
  /** This person's own shared threads: a comment lists one, and is all that marks it unread. */
  owned: ReadonlySet<string>;
  /** When this person left a shared thread; only a share from after that brings it back. */
  readonly left: Map<string, number>;
  readonly key: string;
  readonly me: string;
  readonly secretKey: Uint8Array;
  readonly connection: RelayConnection;
  readonly editing: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  readonly messages: ReturnType<typeof makeChatMessages>;
  readonly cursors: Effect.Success<ReturnType<typeof openReadCursors>>;
  open: boolean;
  /** Decrypted confidential DMs by rumor id; loaded once per session, then kept live. */
  readonly confidential: Map<string, ConfidentialEntry>;
  confidentialLoaded: boolean;
  /** Each other key of a person with several, to the one key that stands for them (`me` for mine). */
  sameAs: ReadonlyMap<string, string>;
  /** The org's people with their keys, as the last overview read them. */
  directory: ReadonlyArray<DirectoryPerson>;
  readonly knownKeys: Set<string>;
  /** Live statuses by key, until each one's `expiresAt` (this server's clock, seconds). */
  readonly presence: Map<string, Presence>;
  /** Each key's newest custom status (kind 30315), `null` once cleared. */
  readonly statuses: Map<string, HeldStatus>;
  /** Kinds the relay refused as unknown: sent no more this session. */
  readonly unsupported: Set<number>;
  /** The message each channel's last receipt named. */
  readonly receiptsSent: Map<string, string>;
}

interface Presence {
  readonly status: TeamRelayPresenceStatus;
  readonly expiresAt: number;
}

interface StatusEntry {
  readonly status: TeamRelayPersonStatus | null;
  readonly at: number;
}

interface HeldStatus extends StatusEntry {
  /** The event it came from, so the relay echoing one back isn't news. */
  readonly eventId: string;
}

const sameAsFrom = (members: Iterable<NostrEvent>, me: string) => {
  const sameAs = new Map<string, string>();
  for (const list of members)
    for (const [name, ...keys] of list.tags) {
      if (name !== "keys" || keys.length < 2) continue;
      const main = keys.includes(me) ? me : keys[0]!;
      for (const key of keys) if (key !== main) sameAs.set(key, main);
    }
  return sameAs;
};

const mainKey = (s: Session, key: string) => s.sameAs.get(key) ?? key;

const decodeOwnKeys = Schema.decodeUnknownEffect(
  Schema.Struct({ pubkeys: Schema.optionalKey(Schema.Array(Schema.String)) }),
);

const keysOf = (s: Session, main: string) => [
  main,
  ...[...s.sameAs].flatMap(([key, to]) => (to === main ? [key] : [])),
];

/** The conversation partner and the message with its author's main key. */
const confidentialView = (s: Session, entry: ConfidentialEntry) => {
  const author = mainKey(s, entry.author);
  return {
    peer: author === s.me ? mainKey(s, entry.to) : author,
    message: { ...entry.message, author },
  };
};

interface LiveUpdate {
  readonly connection: RelayConnection;
  readonly event?: NostrEvent;
  readonly peopleChanged?: boolean;
  readonly cursorsChanged?: true;
  readonly membershipLost?: true;
  readonly messages?: ReadonlyArray<TeamRelayChatMessage>;
  readonly ping?: boolean;
  /** A confidential DM opened once on arrival, so every subscription agrees it is new. */
  readonly confidential?: { readonly entry: ConfidentialEntry; readonly isNew: boolean } | null;
  /** A presence event as parsed on arrival. */
  readonly presence?: { readonly pubkey: string } & Presence;
  /** A custom status event as parsed on arrival. */
  readonly status?: { readonly pubkey: string } & StatusEntry;
  /** When a typing or receipt event arrived, in seconds. */
  readonly receivedAt?: number;
}

const make = Effect.gen(function* () {
  const relay = yield* TeamRelay.TeamRelay;
  const settings = yield* ServerSettings.ServerSettingsService;
  const features = settings.getSettings.pipe(
    Effect.map((value) => value.pingFeatures),
    Effect.orElseSucceed(() => undefined),
  );
  const customTags = (s: Session, text: string) =>
    text.includes(":")
      ? features.pipe(
          Effect.flatMap((flags) =>
            flags?.emoji ? emojiTags(relay, s.connection, text) : Effect.succeed([]),
          ),
        )
      : Effect.succeed([]);
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sockets = yield* TeamRelaySocket.TeamRelaySocket;
  const layerScope = yield* Effect.scope;
  const live = yield* PubSub.sliding<LiveUpdate>(1024);
  const lock = yield* Semaphore.make(1);
  let current: Session | null = null;
  /** Clients subscribed for a person; presence is sent only while there is one. */
  let present = 0;
  let lastActiveAt: number | null = null;
  let lastStatus: TeamRelayPresenceStatus | null = null;
  const allowTyping = makeThrottle(TYPING_THROTTLE_SECONDS);
  /**
   * The `@here` messages that came while this person was online, by their key and the event's id.
   * Only then is one a mention of them, and nothing records it, so a restart forgets them.
   */
  const hereReached = new Set<string>();

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));
  const chatSettings = settings.getSettings.pipe(
    Effect.map((current) => ({
      receipts: current.messagingReadReceipts,
      dnd: current.messagingDoNotDisturb,
      files: current.pingFeatures?.files === true,
      away: current.messagingAway && current.pingFeatures.slashCommands,
      mentions: current.pingFeatures.mentions,
      commands: current.pingFeatures.slashCommands,
      archive: current.pingFeatures.slashCommands || current.pingFeatures.channelAdmin,
    })),
    Effect.orElseSucceed(() => ({
      receipts: true,
      dnd: false,
      files: false,
      away: false,
      mentions: false,
      commands: false,
      archive: false,
    })),
  );
  const streamDeps = {
    fs: yield* Effect.serviceOption(FileSystem.FileSystem),
    path: yield* Effect.serviceOption(Path.Path),
    http: yield* Effect.serviceOption(HttpClient.HttpClient),
    serverConfig: yield* Effect.serviceOption(ServerConfig.ServerConfig),
  };

  const pingFeatures = settings.getSettings.pipe(
    Effect.map((current) => current.pingFeatures),
    Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS.pingFeatures),
  );

  /** Whether others see this person as online now: Do Not Disturb on any of their computers wins. */
  const isOnline = Effect.fn("TeamRelayChat.isOnline")(function* (s: Session) {
    const { dnd, away } = yield* chatSettings;
    const now = yield* nowSeconds;
    const statuses = keysOf(s, s.me).flatMap((key) => {
      const entry = key === s.me ? undefined : s.presence.get(key);
      return entry && entry.expiresAt > now ? [entry.status] : [];
    });
    if (dnd || statuses.includes("dnd")) return false;
    return (
      (present > 0 && presenceStatus({ dnd, away, lastActiveAt, now }) === "online") ||
      statuses.includes("online")
    );
  });

  const isHere = (event: NostrEvent) =>
    event.kind === KIND.chat && groupMentionOf(event) === "here";

  const recordHere = (s: Session, event: NostrEvent) =>
    isOnline(s).pipe(
      Effect.map((online) => {
        if (!online) return;
        hereReached.add(`${s.me}:${event.id}`);
        s.counts.delete(tagValue(event, "h") ?? "");
        s.revision++;
      }),
    );

  /** Whether a mention of everyone is one of this person: `@here` only if they were online for it. */
  const groupMentionReached = (
    s: Session,
    id: string,
    groupMention: TeamRelayChatMessage["groupMention"],
  ) => groupMention !== undefined && (groupMention !== "here" || hereReached.has(`${s.me}:${id}`));

  /**
   * Opens a wrap addressed to this person and keeps its message. `isNew` is false for one already
   * kept: a message sent from here, or one another subscription opened first.
   */
  const remember = (
    session: Session,
    wrap: NostrEvent,
  ): { readonly entry: ConfidentialEntry; readonly isNew: boolean } | null => {
    const rumor: Rumor | null = unwrapGiftWrap(session.secretKey, wrap);
    if (rumor === null) return null;
    const known = session.confidential.get(rumor.id);
    if (known) return { entry: known, isNew: false };
    const to = tagValue(rumor, "p");
    if (!to) return null;
    const entry = {
      author: rumor.pubkey,
      to,
      message: {
        id: rumor.id,
        author: rumor.pubkey,
        createdAt: rumor.created_at,
        content: rumor.content,
        edited: false,
        attachments: [],
      },
    };
    session.confidential.set(rumor.id, entry);
    return { entry, isNew: true };
  };

  /** Publishes this person's display name as a kind 0 profile so others can show it. */
  const publishProfile = Effect.fn("TeamRelayChat.publishProfile")(function* (
    connection: RelayConnection,
    secretKey: Uint8Array,
  ) {
    const identity = yield* relay.call("teamrelay.whoami", []).pipe(Effect.flatMap(decodeIdentity));
    const existing = yield* connection.query([
      { kinds: [KIND.profile], authors: [connection.pubkey], limit: 1 },
    ]);
    if (existing[0] && profileName(existing[0].content) === identity.displayName) return;
    // A picture set from another client survives a name change.
    const picture = existing[0] ? profilePicture(existing[0].content) : undefined;
    yield* connection.publish(
      signEvent(secretKey, {
        kind: KIND.profile,
        created_at: yield* nowSeconds,
        tags: [],
        content: encodeProfile({ name: identity.displayName, ...(picture ? { picture } : {}) }),
      }),
    );
  });

  /** The open session for the current URL and key, reconnecting when either changed or it closed. */
  const session = lock.withPermits(1)(
    Effect.gen(function* () {
      const credentials = yield* relay.credentials.pipe(
        Effect.tapError(({ reason }) => {
          // Signed out: nothing may go on listening on the relay it was on.
          if (reason !== "not-configured" || !current) return Effect.void;
          const { scope } = current;
          current = null;
          return Scope.close(scope, Exit.void);
        }),
      );
      const key = relayAccount(credentials);
      if (current && current.open && current.key === key) return current;
      if (current) yield* Scope.close(current.scope, Exit.void);
      current = null;
      const scope = yield* Scope.fork(layerScope);
      const opened = yield* Effect.gen(function* () {
        const wire = yield* sockets.open(credentials.url);
        const connection = yield* openRelayConnection(wire, credentials.url, credentials.secretKey);
        const messages = makeChatMessages(connection, credentials.secretKey);
        // A sign-in can publish both a profile and a first heartbeat. Invalidate once per burst.
        const peopleChanges = yield* Queue.sliding<void>(1);
        yield* Stream.fromQueue(peopleChanges).pipe(
          Stream.debounce("500 millis"),
          Stream.runForEach(() => PubSub.publish(live, { connection, peopleChanged: true })),
          Effect.forkScoped,
        );
        const cursorChanges = yield* Queue.sliding<void>(1);
        yield* Stream.fromQueue(cursorChanges).pipe(
          Stream.debounce("500 millis"),
          Stream.runForEach(() => PubSub.publish(live, { connection, cursorsChanged: true })),
          Effect.forkScoped,
        );
        const cursors = yield* openReadCursors(
          connection,
          credentials.secretKey,
          key,
          Queue.offer(cursorChanges, undefined).pipe(Effect.asVoid),
        ).pipe(Effect.provideService(ServerSecretStore.ServerSecretStore, secrets));
        const created: Session = {
          counts: new Map(),
          newest: new Map(),
          deleted: new Map(),
          revision: 0,
          listed: null,
          owned: new Set(),
          left: new Map(),
          messages,
          cursors,
          key,
          me: connection.pubkey,
          secretKey: credentials.secretKey,
          connection,
          editing: yield* Semaphore.make(1),
          scope,
          open: true,
          confidential: new Map(),
          confidentialLoaded: false,
          sameAs: new Map(),
          directory: [],
          knownKeys: new Set([connection.pubkey]),
          presence: new Map(),
          statuses: new Map(),
          unsupported: new Set(),
          receiptsSent: new Map(),
        };
        yield* connection.closed.pipe(
          Effect.andThen(Effect.sync(() => (created.open = false))),
          Effect.forkScoped,
        );
        const now = yield* nowSeconds;
        const lastPing = new Map<string, number>();
        yield* connection.subscribe(
          "live",
          [
            // Live only. Filtering by the sender's clock would miss late or backdated messages.
            { kinds: LIVE_KINDS, limit: 0 },
            {
              kinds: [KIND.giftWrap],
              "#p": [connection.pubkey],
              since: now - WRAP_LOOKBACK_SECONDS,
              limit: CONFIDENTIAL_LOAD_LIMIT,
            },
            // Stored and live: everyone's current status, then each change.
            { kinds: [KIND.userStatus], "#d": ["general"], limit: STATUS_LOAD_LIMIT },
          ],
          (event) => {
            if (event.kind === KIND.profile) {
              if (event.pubkey === created.me) return Effect.void;
              created.knownKeys.add(event.pubkey);
              return Queue.offer(peopleChanges, undefined).pipe(Effect.asVoid);
            }
            if (event.kind === KIND.userStatus)
              return nowSeconds.pipe(
                Effect.flatMap((receivedAt) => {
                  const update = parseStatus(event, receivedAt);
                  const held = update && created.statuses.get(update.pubkey);
                  if (
                    update === null ||
                    (held && (held.at > update.at || held.eventId === event.id))
                  )
                    return Effect.void;
                  created.statuses.set(update.pubkey, { ...update, eventId: event.id });
                  return PubSub.publish(live, { connection, event, status: update });
                }),
                Effect.asVoid,
              );
            if (event.kind === KIND.presence)
              return nowSeconds.pipe(
                Effect.flatMap((receivedAt) => {
                  const update = parsePresence(event, receivedAt);
                  if (update === null) return Effect.void;
                  if (update.status === "offline") created.presence.delete(update.pubkey);
                  else {
                    created.presence.set(update.pubkey, update);
                    // Profile publication is best effort. A new key can still be in listcontacts.
                    if (!created.knownKeys.has(update.pubkey)) {
                      created.knownKeys.add(update.pubkey);
                      Queue.offerUnsafe(peopleChanges, undefined);
                    }
                  }
                  return PubSub.publish(live, { connection, event, presence: update });
                }),
                Effect.asVoid,
              );
            if (event.kind === KIND.typing || event.kind === KIND.readReceipt)
              return nowSeconds.pipe(
                Effect.flatMap((receivedAt) =>
                  PubSub.publish(live, { connection, event, receivedAt }),
                ),
                Effect.asVoid,
              );
            if (isBookmarkEvent(event) || isBookmarkReaction(event))
              return PubSub.publish(live, { connection, event }).pipe(Effect.asVoid);
            const groupId = tagValue(event, "h");
            if (groupId && (event.kind === KIND.chat || event.kind === KIND.deletion)) {
              created.counts.delete(groupId);
              if (event.kind === KIND.chat) noteNewest(created, [event]);
              else {
                for (const id of tagValues(event, "e")) created.deleted.set(id, event.pubkey);
                const newest = created.newest.get(groupId);
                if (newest && created.deleted.has(newest.eventId)) created.newest.delete(groupId);
              }
              created.revision++;
            }
            if (event.kind === KIND.groupMembers || event.kind === KIND.threadGrant)
              delete created.membership;
            if (event.kind === KIND.groupMembers) {
              created.counts.clear();
              created.revision++;
            }
            const ping =
              groupId !== undefined &&
              (event.kind === KIND.chat ||
                (event.kind === KIND.threadActivity && !isHostBeat(event))) &&
              event.created_at > (lastPing.get(groupId) ?? -1);
            if (ping) lastPing.set(groupId, event.created_at);
            // The relay sends a new share's grant before it lets the recipient read it, so for them
            // the thread's first activity is the news.
            const unlisted =
              groupId !== undefined &&
              (event.kind === KIND.chat || event.kind === KIND.threadActivity) &&
              created.listed?.has(groupId) === false;
            if (unlisted) created.listed?.add(groupId);
            const commented =
              groupId !== undefined && event.kind === KIND.chat && created.owned.has(groupId);
            const publish = PubSub.publishAll(live, [
              ...(unlisted || commented ? [{ connection }] : []),
              {
                connection,
                event,
                ping,
                messages: messages.update(event),
                ...(event.kind === KIND.giftWrap ? { confidential: remember(created, event) } : {}),
              },
            ]).pipe(Effect.asVoid);
            const news = isHere(event)
              ? recordHere(created, event).pipe(Effect.andThen(publish))
              : publish;
            if (event.kind !== KIND.chat || tagValue(event, "t") !== COMMAND_TOPIC) return news;
            return features.pipe(
              Effect.flatMap((flags) => {
                if (flags?.slashCommands) Queue.offerUnsafe(peopleChanges, undefined);
                return news;
              }),
            );
          },
        );
        // Subscribe to kind 39010 pins ONLY while pingFeatures.files is on (flag-off sends no REQ).
        let pinSubScope: Scope.Closeable | null = null;
        const syncPinSubscription = Effect.fn("TeamRelayChat.syncPinSubscription")(function* (
          enabled: boolean,
        ) {
          if (enabled && pinSubScope === null) {
            const subScope = yield* Scope.fork(scope);
            pinSubScope = subScope;
            yield* connection
              .subscribe(
                "live-pins",
                [{ kinds: [KIND.groupPins], limit: 0 }],
                (event) => PubSub.publish(live, { connection, event }).pipe(Effect.asVoid),
                () => Effect.void,
              )
              .pipe(Scope.provide(subScope));
          } else if (!enabled && pinSubScope !== null) {
            const closing = pinSubScope;
            pinSubScope = null;
            yield* Scope.close(closing, Exit.void);
          }
        });
        yield* syncPinSubscription((yield* chatSettings).files);
        yield* settings.subscribeChanges.pipe(
          Effect.flatMap((changes) =>
            Stream.runForEach(changes, (next) =>
              syncPinSubscription(next.pingFeatures?.files === true),
            ),
          ),
          Effect.forkScoped,
        );
        created.watchEmoji = connection
          .subscribe("ping-emoji", [{ kinds: [EMOJI_KIND], limit: 0 }], () =>
            features.pipe(
              Effect.flatMap((flags) =>
                flags?.emoji
                  ? Queue.offer(peopleChanges, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
            ),
          )
          .pipe(Scope.provide(scope));
        // Best effort: chat works without a profile, others just see a short key.
        yield* publishProfile(connection, credentials.secretKey).pipe(Effect.ignore);
        return created;
      }).pipe(
        Scope.provide(scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      current = opened;
      return opened;
    }),
  );

  const loadConfidential = Effect.fn("TeamRelayChat.loadConfidential")(function* (s: Session) {
    if (s.confidentialLoaded) return;
    const wraps = yield* s.connection.query([
      { kinds: [KIND.giftWrap], "#p": [s.me], limit: CONFIDENTIAL_LOAD_LIMIT },
    ]);
    for (const wrap of wraps) remember(s, wrap);
    s.confidentialLoaded = true;
  });

  const loadSameAs = Effect.fn("TeamRelayChat.loadSameAs")(function* (s: Session) {
    const members = yield* s.connection.query([{ kinds: [KIND.groupMembers] }]);
    s.sameAs = withDirectorySameAs(
      sameAsFrom(newestByD(members).values(), s.me),
      s.directory,
      s.me,
    );
  });

  const countUnread = Effect.fn("TeamRelayChat.countUnread")(function* (
    s: Session,
    groups: Iterable<string>,
    recent: ReadonlyArray<NostrEvent>,
    groupMentions: boolean,
  ) {
    const counts = new Map<string, Counts>();
    const oldest =
      recent.length < RECENT_LIMIT ? -1 : Math.min(...recent.map((event) => event.created_at));
    const missing = [];
    for (const groupId of groups) {
      const after = s.cursors.get(teamRelayConversationKey({ _tag: "group", groupId }))?.at ?? -1;
      const cached = s.counts.get(groupId);
      if (after < oldest && cached?.after === after && cached.groupMentions === groupMentions) {
        counts.set(groupId, cached);
        continue;
      }
      counts.set(groupId, { after, groupMentions, unreadCount: 0, mentionCount: 0 });
      if (after < oldest) missing.push(groupId);
    }
    const tally = (events: ReadonlyArray<NostrEvent>, fromOverview: boolean) => {
      for (const event of events) {
        const groupId = tagValue(event, "h");
        const count = groupId && counts.get(groupId);
        if (
          !count ||
          (fromOverview && count.after < oldest) ||
          event.kind !== KIND.chat ||
          isBookmarkEvent(event) ||
          event.created_at <= count.after ||
          (mainKey(s, event.pubkey) === s.me && !tagValue(event, "webhook"))
        )
          continue;
        count.unreadCount++;
        if (
          tagValues(event, "p").some((p) => mainKey(s, p) === s.me) ||
          // In this person's own shared thread most of it is their agent talking.
          (!s.owned.has(groupId) && s.keywords?.matcher?.matches(event.content)) ||
          (groupMentions && groupMentionReached(s, event.id, groupMentionOf(event)))
        )
          count.mentionCount++;
      }
    };
    tally(recent, true);
    noteNewest(s, recent);
    // A busy room can fill the entire overview window. Recount only incomplete rooms,
    // respecting the relay's per-REQ filter cap and reusing counts until the room changes.
    for (let i = 0; i < missing.length; i += FILTERS_PER_REQUEST) {
      const filters = missing.slice(i, i + FILTERS_PER_REQUEST).map((groupId) => {
        const count = counts.get(groupId)!;
        return {
          kinds: [KIND.chat],
          "#h": [groupId],
          since: Math.max(0, Math.floor(count.after) + 1),
          limit: UNREAD_LIMIT,
        };
      });
      const found = yield* s.connection.query(filters);
      tally(found, false);
      noteNewest(s, found);
    }
    // Everything after the read cursor was looked at, so without news the last one read is the
    // last, unless that one is deleted.
    for (const groupId of counts.keys()) {
      const cursor = s.cursors.get(teamRelayConversationKey({ _tag: "group", groupId }));
      if (cursor && !s.newest.has(groupId) && !s.deleted.has(cursor.eventId))
        s.newest.set(groupId, cursor);
    }
    return counts;
  });

  const overview = Effect.gen(function* () {
    const s = yield* session;
    const revision = s.revision;
    const flags = yield* features;
    if (flags?.emoji && s.watchEmoji) {
      const subscribeEmoji = s.watchEmoji;
      delete s.watchEmoji;
      yield* subscribeEmoji;
    }
    const now = yield* nowSeconds;
    const filesOn = (yield* chatSettings).files;
    const [
      metadata,
      members,
      grants,
      profiles,
      recentChats,
      recentActivity,
      permissions,
      botDirectory,
      directory,
      hostBeats,
      identity,
      pinEvents,
      prefs,
      admins,
      emoji,
    ] = yield* Effect.all(
      [
        s.connection.query([{ kinds: [KIND.groupMetadata] }]),
        s.connection.query([{ kinds: [KIND.groupMembers] }]),
        s.connection.query([{ kinds: [KIND.threadGrant], "#p": [s.me] }]),
        s.connection.query([{ kinds: [KIND.profile] }]),
        // Apart, so shared threads' heartbeats never crowd the messages out of the window.
        s.connection.query([{ kinds: [KIND.chat], limit: RECENT_LIMIT }]),
        s.connection.query([
          { kinds: [KIND.threadActivity], "#t": [ACTIVITY_TOPIC], limit: RECENT_LIMIT },
          // A host that hasn't updated doesn't tag what its threads say.
          { kinds: [KIND.threadActivity], limit: RECENT_LIMIT },
        ]),
        relay.myPermissions,
        relay.bots.pipe(
          // Without the directory every bot is dropped below, so say so rather than show none quietly.
          Effect.tapError((error) => Effect.logWarning("Team Relay bot directory failed", error)),
          Effect.orElseSucceed(() => []),
        ),
        loadDirectory(relay),
        // Shared threads' host liveness and deletion (kind 4011 `host` activity).
        s.connection
          .query([
            {
              kinds: [KIND.threadActivity],
              "#t": [HOST_TOPIC],
              since: now - HOST_LOOKBACK_SECONDS,
            },
            { kinds: [KIND.threadActivity], "#t": [DELETED_TOPIC] },
          ])
          .pipe(Effect.orElseSucceed((): ReadonlyArray<NostrEvent> => [])),
        relay.call("teamrelay.whoami", []).pipe(
          Effect.flatMap(decodeIdentity),
          Effect.orElseSucceed((): TeamRelayIdentity | undefined => undefined),
        ),
        filesOn
          ? s.connection
              .query([{ kinds: [KIND.groupPins] }])
              .pipe(Effect.orElseSucceed((): ReadonlyArray<NostrEvent> => []))
          : Effect.succeed([] as ReadonlyArray<NostrEvent>),
        chatSettings,
        flags?.channelAdmin || flags?.webhooks || flags?.mentions
          ? s.connection.query([{ kinds: [GROUP_ADMINS] }]).pipe(Effect.orElseSucceed(() => []))
          : Effect.succeed([]),
        flags?.emoji
          ? readEmoji(s.connection).pipe(Effect.orElseSucceed(() => []))
          : Effect.succeed([]),
        loadConfidential(s),
      ],
      { concurrency: "unbounded" },
    );
    const myPersonId = identity?.personId;
    const orgAdmin = identity?.orgRole === "admin" || identity?.orgRole === "super_admin";
    const byAdmin = newestByD(admins);
    const allowedBots = messageableBotPubkeys(botDirectory, myPersonId);
    const commands = flags?.slashCommands
      ? yield* readCommands(s.connection, allowedBots).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    const hosts = hostStatus(hostBeats, now);
    // A shared thread's create event (9007) names its local thread on the host, and its bot if any.
    const shared = [...new Set(grants.flatMap((g) => tagValue(g, "h") ?? []))];
    const refs = new Map<string, string>();
    const botThreads = new Set<string>();
    if (shared.length > 0)
      for (const created of yield* s.connection
        .query([{ kinds: [KIND.groupCreate], "#h": shared, limit: shared.length }])
        .pipe(Effect.orElseSucceed((): ReadonlyArray<NostrEvent> => []))) {
        const ref = tagValue(created, "t3_thread_ref");
        const h = tagValue(created, "h");
        if (ref && h) refs.set(h, ref);
        if (h && tagValue(created, "bot") !== undefined) botThreads.add(h);
      }
    const latest = new Map<string, NostrEvent>();
    const lastActivity = new Map<string, number>();
    for (const event of [...recentChats, ...recentActivity]) {
      if (isHostBeat(event) || isBookmarkEvent(event)) continue;
      const h = tagValue(event, "h");
      if (h && event.kind === KIND.chat) {
        const previous = latest.get(h);
        if (
          !previous ||
          event.created_at > previous.created_at ||
          (event.created_at === previous.created_at && event.id > previous.id)
        )
          latest.set(h, event);
      }
      if (h) lastActivity.set(h, Math.max(lastActivity.get(h) ?? 0, event.created_at));
    }
    const membersByGroup = newestByD(members);
    s.directory = directory;
    s.sameAs = withDirectorySameAs(sameAsFrom(membersByGroup.values(), s.me), directory, s.me);
    const sameAs = s.sameAs;
    const grantsByGroup = new Map<string, NostrEvent>();
    for (const grant of grants) {
      const h = tagValue(grant, "h");
      const best = h ? grantsByGroup.get(h) : undefined;
      if (h && (!best || grant.created_at > best.created_at)) grantsByGroup.set(h, grant);
    }
    if (revision === s.revision) {
      // A private channel can disappear without delivering a final members event to its former member.
      const lost =
        s.membership && [...s.membership.members.keys()].some((id) => !membersByGroup.has(id));
      s.membership = { members: membersByGroup, shared: new Set(grantsByGroup.keys()) };
      if (lost) yield* PubSub.publish(live, { connection: s.connection, membershipLost: true });
    }
    const rawPinsByGroup = new Map<string, Array<string>>();
    const allPinIds: Array<string> = [];
    if (filesOn && pinEvents.length > 0) {
      for (const [groupId] of newestByD(metadata)) {
        if (grantsByGroup.has(groupId)) continue;
        const ids = pinIdsFromEvent(newestPinEvent(pinEvents, groupId));
        if (ids.length === 0) continue;
        rawPinsByGroup.set(groupId, ids);
        for (const id of ids) allPinIds.push(id);
      }
    }
    const visiblePinIds = new Set<string>();
    if (allPinIds.length > 0) {
      const uniquePinIds = [...new Set(allPinIds)];
      const pinChats: Array<NostrEvent> = [];
      const pinDeletions: Array<NostrEvent> = [];
      // The relay caps each filter array at 500 values; batch ids and let errors surface.
      const PIN_FILTER_BATCH = 200;
      for (let i = 0; i < uniquePinIds.length; i += PIN_FILTER_BATCH) {
        const batch = uniquePinIds.slice(i, i + PIN_FILTER_BATCH);
        const [chatsBatch, deletionsBatch] = yield* Effect.all(
          [
            s.connection.query([{ kinds: [KIND.chat], ids: batch, limit: batch.length }]),
            s.connection.query([{ kinds: [KIND.deletion], "#e": batch, limit: batch.length * 2 }]),
          ],
          { concurrency: "unbounded" },
        );
        pinChats.push(...chatsBatch);
        pinDeletions.push(...deletionsBatch);
      }
      const deletedByAuthor = new Map<string, Set<string>>();
      for (const del of pinDeletions) {
        for (const id of tagValues(del, "e")) {
          const set = deletedByAuthor.get(id) ?? new Set<string>();
          set.add(del.pubkey);
          deletedByAuthor.set(id, set);
        }
      }
      for (const event of pinChats) {
        if (
          event.kind === KIND.chat &&
          !isBookmarkEvent(event) &&
          !deletedByAuthor.get(event.id)?.has(event.pubkey)
        ) {
          visiblePinIds.add(`${tagValue(event, "h") ?? ""}:${event.id}`);
        }
      }
    }
    const channels: Array<TeamRelayChatChannel> = [];
    const byGroup = newestByD(metadata);
    const preview = (message: TeamRelayChatMessage) => ({
      author: mainKey(s, message.author),
      text: message.content.trim().replace(/\s+/gu, " ").slice(0, 180),
    });
    // Resolve edits in one batch without fetching reactions or replies for the inbox.
    const projected = yield* s.messages.project([...latest.values()], false, true);
    const previews = new Map(projected.map((message) => [message.id, preview(message)]));
    for (const [groupId, leftAt] of s.left)
      if ((grantsByGroup.get(groupId)?.created_at ?? 0) <= leftAt + LEAVE_RENEWAL_SECONDS)
        byGroup.delete(groupId);
      else s.left.delete(groupId);
    s.listed = new Set(byGroup.keys());
    s.owned = new Set(
      [...grantsByGroup].flatMap(([groupId, grant]) =>
        grant.tags.some((t) => t[0] === "owner") ? [groupId] : [],
      ),
    );
    const totals = yield* countUnread(s, byGroup.keys(), recentChats, prefs.mentions);
    // A live message or deletion during the queries invalidates the snapshot for later reads.
    if (revision === s.revision) s.counts = totals;
    // Without its real last message a quiet channel looks as old as itself, and the sidebar
    // would hide one that was busy last week. Counting what is unread already told which it was.
    const activityKnown = (yield* pingFeatures).sidebar;
    if (activityKnown) {
      // Its last message was read and then deleted. Ask once for the one before it.
      const unknown = [...byGroup.keys()].filter((groupId) => {
        const cursor = s.cursors.get(teamRelayConversationKey({ _tag: "group", groupId }));
        return (
          cursor &&
          s.deleted.has(cursor.eventId) &&
          !s.newest.has(groupId) &&
          !lastActivity.has(groupId)
        );
      });
      noteNewest(s, yield* newestMessages(s.connection, unknown));
      for (const groupId of unknown) if (!s.newest.has(groupId)) s.newest.set(groupId, null);
    }
    const userGroups =
      prefs.mentions && orgAdmin
        ? yield* loadUserGroups(relay, directory, (key) => mainKey(s, key))
        : undefined;
    for (const [groupId, meta] of byGroup) {
      const about = tagValue(meta, "about");
      const readCursor = s.cursors.get(teamRelayConversationKey({ _tag: "group", groupId }));
      const counts = totals.get(groupId)!;
      const memberKeys = membersByGroup.get(groupId)
        ? tagValues(membersByGroup.get(groupId)!, "p")
        : [];
      const grant = grantsByGroup.get(groupId);
      const level = grant
        ? (tagValue(grant, "level") as TeamRelayThreadShareLevel | undefined)
        : undefined;
      const kind = grant
        ? "t3_thread"
        : meta.tags.some((t) => t[0] === "dm")
          ? "dm"
          : meta.tags.some((t) => t[0] === "public")
            ? "public"
            : "private";
      if (grant && level === undefined) continue;
      const lastMessage = previews.get(latest.get(groupId)?.id ?? "");
      const groupPins =
        filesOn && kind !== "t3_thread"
          ? (rawPinsByGroup.get(groupId) ?? []).filter((id) =>
              visiblePinIds.has(`${groupId}:${id}`),
            )
          : [];
      const botCommands = commands?.get(groupId)?.filter((entry) => memberKeys.includes(entry.bot));
      const rules =
        (flags?.channelAdmin || flags?.webhooks || flags?.mentions) &&
        (kind === "public" || kind === "private")
          ? channelRules(meta, byAdmin.get(groupId), s.me, orgAdmin, sameAs)
          : undefined;
      channels.push({
        ...(flags?.channelAdmin
          ? rules
          : flags?.mentions && rules?.mentionAll
            ? { mentionAll: rules.mentionAll, admin: rules.admin }
            : {}),
        ...(flags?.webhooks && rules?.archived
          ? { webhookRestriction: "archived" as const }
          : flags?.webhooks && rules?.posting && !rules.admin
            ? { webhookRestriction: "admins" as const }
            : {}),
        ...(botCommands?.length ? { botCommands } : {}),
        ...(lastMessage ? { lastMessage } : {}),
        ...(groupPins.length > 0 ? { pins: groupPins } : {}),
        groupId,
        name: tagValue(meta, "name") ?? groupId,
        ...(about === undefined ? {} : { about }),
        ...(readCursor ? { readCursor } : {}),
        unreadCount: counts.unreadCount,
        mentionCount: counts.mentionCount,
        kind,
        // The relay lists only a shared thread's owner as its member; a grant is everyone else's way in.
        member: level !== undefined || memberKeys.includes(s.me),
        members: [...new Set(memberKeys.map((key) => sameAs.get(key) ?? key))],
        ...(prefs.archive && meta.tags.some((t) => t[0] === "archived") ? { archived: true } : {}),
        ...(level ? { level, owner: grant!.tags.some((t) => t[0] === "owner") } : {}),
        ...(kind === "t3_thread"
          ? {
              hostOnline: hosts.online.has(groupId),
              ...(refs.has(groupId) && grant!.tags.some((t) => t[0] === "owner")
                ? { threadId: ThreadId.make(refs.get(groupId)!) }
                : {}),
              ...(hosts.deleted.has(groupId) ? { threadDeleted: true } : {}),
              ...(botThreads.has(groupId) ? { botThread: true } : {}),
            }
          : {}),
        lastActivityAt:
          lastActivity.get(groupId) ??
          (activityKnown ? s.newest.get(groupId)?.at : undefined) ??
          meta.created_at,
      });
    }
    const peers = new Map<string, TeamRelayChatMessage>();
    for (const entry of s.confidential.values()) {
      const { peer, message } = confidentialView(s, entry);
      const previous = peers.get(peer);
      if (
        !previous ||
        message.createdAt > previous.createdAt ||
        (message.createdAt === previous.createdAt && message.id > previous.id)
      )
        peers.set(peer, message);
    }
    const people = new Map<string, string>();
    const pictures = new Map<string, string>();
    const bots = new Set<string>();
    for (const profile of [...profiles].sort((a, b) => a.created_at - b.created_at)) {
      const name = profileName(profile.content);
      if (name) people.set(profile.pubkey, name);
      const picture = profilePicture(profile.content);
      if (picture) pictures.set(profile.pubkey, picture);
      else pictures.delete(profile.pubkey);
      if (profileIsBot(profile.content)) bots.add(profile.pubkey);
      else bots.delete(profile.pubkey);
    }
    // Approval can precede the first profile. The directory also includes pending, disabled
    // and personal bots visible to the owner or an admin, never channel invite targets.
    const teamBots = new Set<string>();
    // An Admin's bot list and profile list hold everyone's bots. A bot this person cannot message
    // is left out of the people list entirely: its name, key and photo go to no client.
    for (const pubkey of bots) {
      if (allowedBots.has(pubkey)) continue;
      bots.delete(pubkey);
      people.delete(pubkey);
      pictures.delete(pubkey);
    }
    for (const bot of botDirectory) {
      if (!allowedBots.has(bot.pubkey)) continue;
      bots.add(bot.pubkey);
      if (bot.kind !== "team" || teamRelayBotState(bot) !== "live") continue;
      teamBots.add(bot.pubkey);
      if (!people.has(bot.pubkey)) people.set(bot.pubkey, bot.name);
    }
    // Everyone in the org, including people who never opened Messaging; a profile's name wins.
    for (const person of directory)
      for (const pubkey of person.pubkeys)
        if (!people.has(pubkey)) people.set(pubkey, person.displayName);
    for (const key of people.keys()) s.knownKeys.add(key);
    return {
      me: s.me,
      confidentialMode: permissions.confidentialMode,
      ...(activityKnown ? { activityKnown } : {}),
      ...(flags?.emoji ? { emoji } : {}),
      ...(flags?.messageActions ? { messageActions: true } : {}),
      channels: channels.sort((a, b) => b.lastActivityAt - a.lastActivityAt),
      confidentialPeers: [...peers]
        .map(([peer, message]) => ({
          peer,
          lastActivityAt: message.createdAt,
          lastMessage: preview(message),
        }))
        .sort((a, b) => b.lastActivityAt - a.lastActivityAt),
      people: [...people].map(([pubkey, displayName]) => {
        const main = sameAs.get(pubkey);
        const picture = pictures.get(pubkey);
        return {
          pubkey,
          displayName,
          ...(main ? { sameAs: main } : {}),
          ...(picture ? { picture } : {}),
          ...(bots.has(pubkey)
            ? { bot: true as const, botCanJoinChannels: teamBots.has(pubkey) }
            : {}),
        };
      }),
      ...(userGroups?.length ? { userGroups } : {}),
    } satisfies TeamRelayChatOverview;
  }).pipe(Effect.withSpan("TeamRelayChat.overview"));

  const history = Effect.fn("TeamRelayChat.history")(function* (input: TeamRelayChatHistoryInput) {
    const s = yield* session;
    const until = input.before === undefined ? {} : { until: input.before - 1 };
    if (input.conversation._tag === "confidential") {
      yield* Effect.all([loadConfidential(s), loadSameAs(s)], { concurrency: "unbounded" });
      const peer = mainKey(s, input.conversation.peer);
      const older = [...s.confidential.values()]
        .map((entry) => confidentialView(s, entry))
        .filter(
          (e) =>
            e.peer === peer && (input.before === undefined || e.message.createdAt < input.before),
        )
        .map((e) => e.message)
        .sort((a, b) => b.createdAt - a.createdAt);
      return {
        messages: older.slice(0, PAGE).reverse(),
        activity: [],
        hasMore: older.length > PAGE,
      } satisfies TeamRelayChatHistory;
    }
    const groupId = input.conversation.groupId;
    if (input.threadRootId !== undefined) {
      const inGroup = { kinds: [KIND.chat], "#h": [groupId] };
      const [root, replies] = yield* Effect.all(
        [
          s.connection.query([{ ...inGroup, ids: [input.threadRootId], limit: 1 }]),
          s.connection.query([{ ...inGroup, "#e": [input.threadRootId], limit: PAGE, ...until }]),
        ],
        { concurrency: "unbounded" },
      );
      return {
        messages: yield* s.messages.project(
          [...root, ...[...replies].sort((a, b) => a.created_at - b.created_at)].filter(
            (event) => !isBookmarkEvent(event),
          ),
          true,
        ),
        activity: [],
        hasMore: replies.length >= PAGE,
      } satisfies TeamRelayChatHistory;
    }
    const currentSettings = yield* chatSettings;
    // Receipts only matter beside the newest messages, and only while this person shares theirs.
    const withReceipts =
      input.before === undefined && input.cursor === undefined && currentSettings.receipts;
    const [chat, activity, receiptEvents, pinEvents] = yield* Effect.all(
      [
        s.connection.query([{ kinds: [KIND.chat], "#h": [groupId], limit: PAGE, ...until }]),
        // Heartbeats share the kind and outnumber a quiet thread's messages, so ask for the rest by
        // topic. Hosts from before the topic need the second filter.
        s.connection.query([
          {
            kinds: [KIND.threadActivity],
            "#h": [groupId],
            "#t": [ACTIVITY_TOPIC],
            limit: PAGE,
            ...until,
          },
          { kinds: [KIND.threadActivity], "#h": [groupId], limit: PAGE * 3, ...until },
        ]),
        withReceipts
          ? s.connection
              .query([{ kinds: [KIND.readReceipt], "#h": [groupId] }])
              .pipe(Effect.orElseSucceed(() => []))
          : Effect.succeed([]),
        currentSettings.files
          ? s.connection
              .query([{ kinds: [KIND.groupPins], "#h": [groupId], "#d": [groupId] }])
              .pipe(Effect.orElseSucceed((): ReadonlyArray<NostrEvent> => []))
          : Effect.succeed([] as ReadonlyArray<NostrEvent>),
      ],
      { concurrency: "unbounded" },
    );
    const pinnedSet = new Set(pinIdsFromEvent(newestPinEvent(pinEvents, groupId)));
    const projectedMessages = yield* s.messages.project(
      [...chat]
        .filter((event) => !isBookmarkEvent(event))
        .sort((a, b) => a.created_at - b.created_at),
      true,
    );
    const messages =
      pinnedSet.size === 0
        ? projectedMessages
        : projectedMessages.map((message) =>
            pinnedSet.has(message.id) ? { ...message, pinned: true } : message,
          );
    const shown = [...new Map(activity.map((event) => [event.id, event])).values()]
      .filter((event) => !isHostBeat(event))
      .sort((a, b) => a.created_at - b.created_at)
      .slice(-PAGE);
    const untagged = shown.some((event) => !tagValues(event, "t").includes(ACTIVITY_TOPIC));
    const moreChat = chat.length >= PAGE;
    const moreActivity = shown.length >= PAGE || (untagged && activity.length >= PAGE * 3);
    // Both run back to the same moment, so the next page starts where this one ends for each.
    const from = Math.max(
      moreChat ? Math.min(...chat.map((event) => event.created_at)) : 0,
      moreActivity ? shown[0]!.created_at : 0,
    );
    return {
      messages: messages.filter((message) => message.createdAt >= from),
      activity: shown.flatMap((event) =>
        event.created_at >= from ? (activityOf(event) ?? []) : [],
      ),
      hasMore: moreChat || moreActivity,
      ...(withReceipts
        ? {
            receipts: newestReceipts(receiptEvents).filter(
              (receipt) => mainKey(s, receipt.pubkey) !== s.me,
            ),
          }
        : {}),
    } satisfies TeamRelayChatHistory;
  });

  const toEvents = (
    input: TeamRelayChatSubscribeInput,
    s: Session,
    {
      event,
      ping,
      messages,
      confidential,
      presence,
      status,
      receivedAt,
      peopleChanged,
    }: LiveUpdate,
    now: number,
    receiptsOn: boolean,
    filesOn: boolean,
  ): ReadonlyArray<TeamRelayChatEvent> => {
    if (peopleChanged)
      return input.conversation === null && !input.incoming
        ? [{ _tag: "overviewChanged", people: true }]
        : [];
    if (!event) return [{ _tag: "overviewChanged" }];
    if (status) return [{ _tag: "status", ...status }];
    if (presence)
      return [
        {
          _tag: "presence",
          pubkey: presence.pubkey,
          status: presence.status,
          expiresIn: Math.max(0, presence.expiresAt - now),
        },
      ];
    const onScreen =
      input.conversation === null ? null : teamRelayConversationKey(input.conversation);
    if (event.kind === KIND.typing || event.kind === KIND.readReceipt) {
      const groupId = tagValue(event, "h");
      const key = groupId ? teamRelayConversationKey({ _tag: "group", groupId }) : null;
      if (key === null || key !== onScreen || mainKey(s, event.pubkey) === s.me) return [];
      if (event.kind === KIND.typing) {
        const typing = parseTyping(event, receivedAt ?? now);
        return typing
          ? [
              {
                _tag: "typing",
                key,
                pubkey: event.pubkey,
                expiresIn: typing.expiresAt - (receivedAt ?? now),
              },
            ]
          : [];
      }
      const receipt = receiptsOn ? parseReceipt(event) : null;
      return receipt ? [{ _tag: "receipt", key, receipt }] : [];
    }
    if (event.kind === KIND.giftWrap) {
      const remembered = confidential ?? null;
      if (!remembered) return [];
      const { peer, message } = confidentialView(s, remembered.entry);
      const key = teamRelayConversationKey({ _tag: "confidential", peer });
      // Every subscription sees the same wrap; the conversation on screen shows it either way.
      if (key === onScreen) return [{ _tag: "message", key, message }];
      if (!remembered.isNew) return [];
      const ping: TeamRelayChatEvent = { _tag: "ping", key, at: message.createdAt };
      return input.incoming === true && message.author !== s.me
        ? [ping, { _tag: "incoming", key, message, inThread: false }]
        : [ping];
    }
    if (event.kind === KIND.groupPins) {
      if (!filesOn) return [];
      const pinGroupId = tagValue(event, "h");
      const pinKey = pinGroupId
        ? teamRelayConversationKey({ _tag: "group", groupId: pinGroupId })
        : null;
      return [
        { _tag: "overviewChanged" },
        ...(pinKey !== null && pinKey === onScreen
          ? [{ _tag: "pingFilesChanged" as const, key: pinKey, kind: "pins" as const }]
          : []),
      ];
    }
    if (
      event.kind === KIND.groupMetadata ||
      event.kind === KIND.groupMembers ||
      event.kind === KIND.threadGrant
    )
      return [{ _tag: "overviewChanged" }];
    if (isBookmarkEvent(event) || isBookmarkReaction(event)) {
      if (!filesOn) return [];
      const bookmarkGroupId = tagValue(event, "h");
      const bookmarkKey = bookmarkGroupId
        ? teamRelayConversationKey({ _tag: "group", groupId: bookmarkGroupId })
        : null;
      return bookmarkKey !== null && bookmarkKey === onScreen
        ? [{ _tag: "pingFilesChanged", key: bookmarkKey, kind: "bookmarks" }]
        : [];
    }
    const groupId = tagValue(event, "h");
    if (!groupId) return [];
    const key = teamRelayConversationKey({ _tag: "group", groupId });
    if (key !== onScreen) {
      const hasAttachment =
        filesOn &&
        onScreen === null &&
        event.kind === KIND.chat &&
        event.tags.some((tag) => tag[0] === "imeta");
      return [
        ...(ping ? [{ _tag: "ping" as const, key, at: event.created_at }] : []),
        ...(hasAttachment
          ? [{ _tag: "pingFilesChanged" as const, key, kind: "files" as const }]
          : []),
      ];
    }
    if (event.kind === KIND.threadActivity) {
      const entry = activityOf(event);
      return entry ? [{ _tag: "activity", key, entry }] : [];
    }
    const updates: TeamRelayChatEvent[] = (messages ?? []).map((message) => ({
      _tag: "message",
      key,
      message,
    }));
    if (filesOn && event.kind === KIND.chat && event.tags.some((tag) => tag[0] === "imeta")) {
      updates.push({ _tag: "pingFilesChanged", key, kind: "files" });
    }
    if (
      filesOn &&
      (event.kind === KIND.chat || event.kind === KIND.messageEdit) &&
      extractPingLinks(event.content).length > 0
    ) {
      updates.push({ _tag: "pingFilesChanged", key, kind: "links" });
    }
    if (event.kind === KIND.deletion)
      updates.push({ _tag: "deleted", key, ids: tagValues(event, "e") });
    return updates;
  };

  /** Whether this person wrote a thread's first message or replied in it. */
  const inThread = (s: Session, groupId: string, rootId: string) => {
    const mine = new Set(keysOf(s, s.me));
    const cached = s.messages.threadAuthors(rootId);
    if (cached !== undefined) return Effect.succeed([...cached].some((key) => mine.has(key)));
    return s.connection
      .query([
        { ids: [rootId], authors: [...mine], limit: 1 },
        { kinds: [KIND.chat], "#h": [groupId], "#e": [rootId], authors: [...mine], limit: 1 },
      ])
      .pipe(
        Effect.map((events) => events.length > 0),
        Effect.orElseSucceed(() => false),
      );
  };

  /**
   * A new message from someone else in a conversation not on screen, for notifications. Edits,
   * reactions and deletions are other kinds, so they never arrive here.
   */
  const incomingOf = (
    input: TeamRelayChatSubscribeInput,
    s: Session,
    { event, messages }: LiveUpdate,
  ): Effect.Effect<ReadonlyArray<TeamRelayChatEvent>> => {
    if (input.incoming !== true || !event || event.kind !== KIND.chat || isBookmarkEvent(event))
      return Effect.succeed([]);
    const groupId = tagValue(event, "h");
    const message = messages?.find((candidate) => candidate.id === event.id);
    if (!groupId || !message || mainKey(s, message.author) === s.me) return Effect.succeed([]);
    const key = teamRelayConversationKey({ _tag: "group", groupId });
    if (input.conversation !== null && key === teamRelayConversationKey(input.conversation))
      return Effect.succeed([]);
    return Effect.all([
      message.rootId === undefined ? Effect.succeed(false) : inThread(s, groupId, message.rootId),
      chatSettings,
    ]).pipe(
      Effect.map(([participating, { mentions }]) => [
        {
          _tag: "incoming" as const,
          key,
          message,
          inThread: participating,
          ...(mentions && groupMentionReached(s, message.id, message.groupMention)
            ? { groupMentioned: true as const }
            : {}),
        },
      ]),
    );
  };

  /** The statuses that haven't lapsed, so a new subscription knows who is around. */
  const presenceSnapshot = (s: Session) =>
    Stream.fromEffect(nowSeconds).pipe(
      Stream.flatMap((now) =>
        Stream.fromIterable(
          [...s.presence].flatMap(([pubkey, entry]): ReadonlyArray<TeamRelayChatEvent> =>
            entry.expiresAt > now
              ? [
                  {
                    _tag: "presence",
                    pubkey,
                    status: entry.status,
                    expiresIn: entry.expiresAt - now,
                  },
                ]
              : [],
          ),
        ),
      ),
    );

  /** Current custom statuses; lapsed ones are left out (the relay may still hold them). */
  const statusSnapshot = (s: Session) =>
    Stream.fromEffect(nowSeconds).pipe(
      Stream.flatMap((now) =>
        Stream.fromIterable(
          [...s.statuses].flatMap(([pubkey, entry]): ReadonlyArray<TeamRelayChatEvent> => {
            const expires = entry.status?.expiresAt ? Date.parse(entry.status.expiresAt) : null;
            if (entry.status === null || (expires !== null && expires <= now * 1000)) return [];
            return [{ _tag: "status", pubkey, status: entry.status, at: entry.at }];
          }),
        ),
      ),
    );

  const clientJoined = Effect.fn("TeamRelayChat.clientJoined")(function* (
    s: Session,
    reconnecting: boolean,
  ) {
    present++;
    if (!reconnecting || lastActiveAt === null) lastActiveAt = yield* nowSeconds;
    yield* sendPresence(s, false).pipe(Effect.forkIn(layerScope));
  });

  const clientLeft = Effect.fn("TeamRelayChat.clientLeft")(function* (s: Session) {
    present = Math.max(0, present - 1);
    if (present > 0 || lastStatus === null) return;
    lastStatus = null;
    yield* sendQuietly(s, presenceDraft("offline", yield* nowSeconds)).pipe(
      Effect.forkIn(layerScope),
    );
  });

  const subscribeOnce = (input: ChatSubscription, mode: "agent" | "join" | "reconnect") =>
    Stream.unwrap(
      session.pipe(
        Effect.map((s) =>
          Stream.concat(
            Stream.concat(
              mode === "reconnect" && input.conversation === null && !input.incoming
                ? Stream.succeed<TeamRelayChatEvent>({ _tag: "overviewChanged", people: true })
                : Stream.empty,
              Stream.concat(presenceSnapshot(s), statusSnapshot(s)),
            ),
            Stream.fromPubSub(live).pipe(
              Stream.filter((item) => item.connection === s.connection),
              Stream.mapEffect((item) => {
                const overviewChanged: TeamRelayChatEvent[] = [{ _tag: "overviewChanged" }];
                if (item.membershipLost) return Effect.succeed(input.inbox ? overviewChanged : []);
                if (input.inbox) {
                  if (!item.event && !item.cursorsChanged) return Effect.succeed([]);
                  return input
                    .inbox(item.event)
                    .pipe(Effect.map((refresh) => (refresh ? overviewChanged : [])));
                }
                return Effect.all([incomingOf(input, s, item), nowSeconds, chatSettings]).pipe(
                  Effect.map(([incoming, now, current]) => [
                    ...toEvents(input, s, item, now, current.receipts, current.files),
                    ...incoming,
                  ]),
                );
              }),
              Stream.flattenIterable,
            ),
          ).pipe(
            mode !== "agent"
              ? (stream) =>
                  stream.pipe(
                    Stream.onStart(clientJoined(s, mode === "reconnect")),
                    Stream.ensuring(clientLeft(s)),
                  )
              : (stream) => stream,
            Stream.interruptWhen(s.connection.closed),
            Stream.concat(
              Stream.fail(
                new TeamRelayError({
                  reason: "unreachable",
                  detail: "The relay connection closed.",
                }),
              ),
            ),
          ),
        ),
      ),
    );

  // A dropped relay socket leaves the client RPC session healthy. Only retry the live
  // subscription, and refresh the directory once to cover events missed during the gap.
  const subscribe = (input: ChatSubscription, options?: { readonly present?: boolean }) => {
    if (!options?.present) return subscribeOnce(input, "agent");
    return Stream.suspend(() => {
      let reconnecting = false;
      return Stream.suspend(() => {
        const attempt = subscribeOnce(input, reconnecting ? "reconnect" : "join");
        reconnecting = true;
        return attempt;
      }).pipe(
        Stream.retry(($) =>
          $(Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")])).pipe(
            Schedule.while(({ input }) => input.reason === "unreachable"),
          ),
        ),
      );
    });
  };

  const publishAs = Effect.fn("TeamRelayChat.publish")(function* (
    s: Session,
    draft: {
      readonly kind: number;
      readonly tags: ReadonlyArray<ReadonlyArray<string>>;
      readonly content: string;
    },
  ) {
    const event = signEvent(s.secretKey, { ...draft, created_at: yield* nowSeconds });
    yield* s.connection.publish(event);
    return event;
  });

  /**
   * Presence, typing and receipts never fail what triggered them. A relay that doesn't know the
   * kind yet refuses it as "not accepted"; this session then stops sending it.
   */
  const sendQuietly = (s: Session, draft: Parameters<typeof publishAs>[1]) =>
    s.unsupported.has(draft.kind)
      ? Effect.void
      : publishAs(s, draft).pipe(
          Effect.asVoid,
          Effect.catch((error) =>
            Effect.sync(() => {
              if (error.reason === "refused" && /not accepted/.test(error.detail))
                s.unsupported.add(draft.kind);
            }),
          ),
        );

  /** Tells a channel how far this person read, unless they turned receipts off. */
  const sendReceipt = Effect.fn("TeamRelayChat.sendReceipt")(function* (
    s: Session,
    groupId: string,
    cursor: TeamRelayReadCursor,
  ) {
    if (s.receiptsSent.get(groupId) === cursor.eventId || !(yield* chatSettings).receipts) return;
    s.receiptsSent.set(groupId, cursor.eventId);
    yield* sendQuietly(s, receiptDraft(groupId, cursor));
  });

  /** Sends this person's status: on a change, or on every heartbeat with `renew`. */
  const sendPresence = Effect.fn("TeamRelayChat.sendPresence")(function* (
    s: Session,
    renew: boolean,
  ) {
    if (present === 0) return;
    const now = yield* nowSeconds;
    const status = presenceStatus({ ...(yield* chatSettings), lastActiveAt, now });
    if (!renew && status === lastStatus) return;
    lastStatus = status;
    yield* sendQuietly(s, presenceDraft(status, now));
  });

  yield* Effect.suspend(() => (current?.open ? sendPresence(current, true) : Effect.void)).pipe(
    Effect.delay(`${PRESENCE_HEARTBEAT_SECONDS} seconds`),
    Effect.forever,
    Effect.forkIn(layerScope),
  );

  // Do Not Disturb and away also change in Settings, and `/dnd` runs out: others see it at once.
  yield* settings.streamChanges.pipe(
    Stream.runForEach(({ pingFeatures }) =>
      Effect.suspend(() => {
        const s = current;
        if (!s?.open) return Effect.void;
        const recount = [...s.counts.values()].some(
          (count) => count.groupMentions !== pingFeatures.mentions,
        );
        return sendPresence(s, false).pipe(
          Effect.andThen(
            recount ? PubSub.publish(live, { connection: s.connection }) : Effect.void,
          ),
        );
      }),
    ),
    Effect.forkIn(layerScope),
  );

  /** The tags of a message's group mentions, with a `p` tag for each group member in the channel. */
  const postGroupMentions = Effect.fn("TeamRelayChat.postGroupMentions")(function* (
    s: Session,
    action: Extract<TeamRelayChatAction, { _tag: "post" }>,
  ) {
    const wanted = [...new Set(action.userGroups)];
    if (action.groupMention === undefined && wanted.length === 0)
      return mentionTags(action.mentions ?? []);
    if (!(yield* chatSettings).mentions)
      return yield* refused("Group mentions are turned off on this computer.");
    // Who may use them in a channel is the relay's rule; that they are only for channels is ours.
    const about = yield* s.connection.query([
      { kinds: [KIND.groupMetadata], "#d": [action.groupId] },
      { kinds: [KIND.threadGrant], "#h": [action.groupId], "#p": [s.me] },
    ]);
    if (
      about.some(
        ({ kind, tags }) => kind === KIND.threadGrant || tags.some(([name]) => name === "dm"),
      )
    )
      return yield* refused("You can mention everyone or a group only in a channel.");
    const groups: Array<UserGroup> = [];
    let members: ReadonlyArray<string> = [];
    if (wanted.length > 0) {
      const directory = yield* loadDirectory(relay);
      if (directory.length > 0) s.directory = directory;
      yield* loadSameAs(s);
      const known = yield* loadUserGroups(relay, s.directory, (key) => mainKey(s, key));
      for (const id of wanted) {
        const group = known.find((candidate) => candidate.id === id);
        if (!group) return yield* refused("You can't mention that user group.");
        groups.push(group);
      }
      const reached = new Set(groups.flatMap((group) => group.members));
      const lists = yield* s.connection.query([
        { kinds: [KIND.groupMembers], "#d": [action.groupId] },
      ]);
      const list = newestByD(lists).get(action.groupId);
      // The relay refuses a `p` tag for anyone outside the channel.
      members = list
        ? tagValues(list, "p").filter((key) => {
            const main = mainKey(s, key);
            return main !== s.me && reached.has(main);
          })
        : [];
    }
    return [
      ...mentionTags([...(action.mentions ?? []), ...members]),
      ...groupMentionTags(action.groupMention, groups),
    ];
  });

  const setPresence = Effect.fn("TeamRelayChat.setPresence")(function* (
    s: Session,
    action: Extract<TeamRelayChatAction, { _tag: "setPresence" }>,
  ) {
    if (!(yield* chatSettings).commands)
      return yield* refused("Slash commands are turned off on this computer.");
    const until = action.doNotDisturbUntil;
    const end = typeof until === "number" ? DateTime.make(until) : Option.none();
    if (
      typeof until === "number" &&
      (Option.isNone(end) || until <= (yield* Clock.currentTimeMillis))
    )
      return yield* refused("Choose a time that hasn't passed.");
    // Before saving: the change itself sends presence too.
    lastActiveAt = yield* nowSeconds;
    yield* settings
      .updateSettings({
        ...(action.away === undefined ? {} : { messagingAway: action.away }),
        ...(until === undefined
          ? {}
          : {
              messagingDoNotDisturb: until !== null,
              messagingDoNotDisturbFromStatus: Option.match(end, {
                onNone: () => null,
                onSome: (at) => ({ until: DateTime.formatIso(at), timed: true as const }),
              }),
            }),
      })
      .pipe(
        Effect.tapError((cause) => Effect.logWarning("Could not save Ping presence", cause)),
        Effect.mapError(
          () =>
            new TeamRelayError({ reason: "failed", detail: "The Hub couldn't save your status." }),
        ),
      );
    yield* sendPresence(s, false);
  });

  const act = Effect.fn("TeamRelayChat.act")(function* (action: TeamRelayChatAction) {
    const s = yield* session;
    switch (action._tag) {
      case "setEmoji":
        if (!(yield* features)?.emoji) return yield* pingDisabled();
        return yield* setEmoji(relay, s, action);
      case "botCommand":
      case "botAction":
        if (!(yield* features)?.[action._tag === "botAction" ? "messageActions" : "slashCommands"])
          return yield* pingDisabled();
        return yield* sendToBot(s, yield* overview, action);
      case "post": {
        if (action.content.trim() === "" && (action.attachments ?? []).length === 0)
          return yield* refused("Write a message or attach a file.");
        if (!action.rootId && (action.replyTo || action.alsoToChannel))
          return yield* refused("Choose a thread before replying.");
        const event = yield* publishAs(s, {
          kind: KIND.chat,
          tags: [
            ["h", action.groupId],
            ...(action.rootId ? threadReplyTags({ ...action, rootId: action.rootId }) : []),
            ...(yield* postGroupMentions(s, action)),
            ...(yield* customTags(s, action.content)),
            ...(action.attachments ?? []).map(attachmentTag),
          ],
          content: action.content,
        });
        return { eventId: event.id };
      }
      case "forward": {
        const view = yield* overview;
        const destination = view.channels.find((c) => c.groupId === action.groupId);
        if (
          !destination?.member ||
          destination.archived === true ||
          destination.kind === "t3_thread"
        )
          return yield* refused("You can't post in that conversation.");
        const source = view.channels.find((c) => c.groupId === action.sourceGroupId);
        const [original] = source
          ? yield* s.connection.query([
              { kinds: [KIND.chat], ids: [action.eventId], "#h": [source.groupId], limit: 1 },
            ])
          : [];
        if (!source || !original || isBookmarkEvent(original))
          return yield* refused("You can't see that message.");
        const [message] = yield* s.messages.project([original], false);
        // Forwarding a forward passes on the original, not the middle copy or its comment.
        const earlier = message!.forwarded;
        const originGroup = earlier
          ? view.channels.find((c) => forwardOrigin(c.groupId, earlier.id) === earlier.origin)
          : source;
        const where = originGroup
          ? forwardSourceOf(originGroup, destination)
          : earlier?.source._tag === "dm"
            ? earlier.source
            : ({ _tag: "other" } as const);
        // Files live in group-scoped storage: with `files` on, a copy failure aborts the forward
        // so files are never dropped silently; with `files` off, preserve the legacy omission path.
        const filesOn = (yield* chatSettings).files;
        const { fs, path, http, serverConfig } = streamDeps;
        const forwardTempDir =
          Option.isSome(serverConfig) && Option.isSome(path)
            ? path.value.join(serverConfig.value.stateDir, PING_FILES_TEMP_SUBDIR)
            : undefined;
        const attachments: Array<TeamRelayAttachment> = [];
        let omitted = earlier?.omittedAttachments ?? 0;
        for (const attachment of message!.attachments) {
          if (source.groupId === destination.groupId) {
            attachments.push(attachment);
            continue;
          }
          if (filesOn) {
            const copyResult =
              Option.isSome(fs) && Option.isSome(path) && Option.isSome(http)
                ? yield* relay.credentials.pipe(
                    Effect.flatMap((credentials) =>
                      streamCopyBlossomBlob({
                        relayUrl: credentials.url,
                        secretKey: credentials.secretKey,
                        sha256: attachment.sha256,
                        destinationGroupId: destination.groupId,
                        mime: attachment.mime,
                        tempDir: forwardTempDir,
                      }).pipe(
                        Effect.provideService(FileSystem.FileSystem, fs.value),
                        Effect.provideService(Path.Path, path.value),
                        Effect.provideService(HttpClient.HttpClient, http.value),
                      ),
                    ),
                  )
                : yield* relay.blossomDownload(attachment.sha256).pipe(
                    Effect.flatMap((file) =>
                      file.bytes.length > PING_FILES_MAX_UPLOAD_BYTES
                        ? Effect.fail(
                            new TeamRelayError({
                              reason: "too-large",
                              detail: `Files are at most ${Math.floor(PING_FILES_MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`,
                            }),
                          )
                        : relay.blossomUpload({
                            groupId: destination.groupId,
                            bytes: file.bytes,
                            mime: attachment.mime,
                          }),
                    ),
                  );
            if (copyResult.sha256 !== attachment.sha256) {
              return yield* new TeamRelayError({
                reason: "failed",
                detail: `Could not copy ${attachment.name}: the file did not match its hash.`,
              });
            }
            attachments.push(attachment);
            continue;
          }
          const copied = yield* relay.blossomDownload(attachment.sha256).pipe(
            Effect.flatMap((file) =>
              file.bytes.length > TEAM_RELAY_MAX_UPLOAD_BYTES
                ? Effect.succeed(false)
                : relay
                    .blossomUpload({
                      groupId: destination.groupId,
                      bytes: file.bytes,
                      mime: attachment.mime,
                    })
                    .pipe(Effect.map((uploaded) => uploaded.sha256 === attachment.sha256)),
            ),
            Effect.orElseSucceed(() => false),
          );
          if (copied) attachments.push(attachment);
          else omitted += 1;
        }
        const forward: TeamRelayForward = {
          id: earlier?.id ?? message!.id,
          author: earlier?.author ?? message!.author,
          createdAt: earlier?.createdAt ?? message!.createdAt,
          content: earlier?.content ?? message!.content,
          source: where,
          origin: earlier?.origin ?? forwardOrigin(source.groupId, message!.id),
          ...(omitted > 0 ? { omittedAttachments: omitted } : {}),
        };
        const authorName =
          view.people.find((person) => person.pubkey === forward.author)?.displayName ??
          forward.author.slice(0, 8);
        // No mention tags: a forward never wakes a bot or pings the people it quotes.
        const event = yield* publishAs(s, {
          kind: KIND.chat,
          tags: [
            ["h", destination.groupId],
            [TEAM_RELAY_FORWARD_TAG, encodeForward(forward)],
            ...attachments.map(attachmentTag),
          ],
          content: forwardText({
            comment: action.comment ?? "",
            authorName,
            forward,
            attached: attachments.length,
          }),
        });
        return { groupId: destination.groupId, eventId: event.id };
      }
      case "edit": {
        if ((yield* features)?.linkPreviews) {
          const { id } = yield* publishMessageEdit(s, action, (latest) =>
            Effect.map(customTags(s, action.content), (emoji) => ({
              tags: [
                ...emoji,
                ...(latest?.tags.filter(
                  ([name, value]) => name === LINK_PREVIEWS_TAG && value === "off",
                ) ?? []),
              ],
              content: action.content,
            })),
          );
          return { eventId: id };
        }
        const event = yield* publishAs(s, {
          kind: KIND.messageEdit,
          tags: [
            ["h", action.groupId],
            ["d", action.eventId],
            ...(yield* customTags(s, action.content)),
            ["e", action.eventId],
          ],
          content: action.content,
        });
        return { eventId: event.id };
      }
      case "delete": {
        const event = yield* publishAs(s, {
          kind: KIND.deletion,
          tags: [
            ["h", action.groupId],
            ["e", action.eventId],
          ],
          content: "",
        });
        return { eventId: event.id };
      }
      case "join":
      case "leave": {
        yield* publishAs(s, {
          kind: action._tag === "join" ? KIND.groupJoin : KIND.groupLeave,
          tags: [["h", action.groupId]],
          content: "",
        });
        return { groupId: action.groupId };
      }
      case "createChannel": {
        const groupId = `${slug(action.name)}-${randomId(3)}`;
        yield* publishAs(s, {
          kind: KIND.groupCreate,
          tags: [["h", groupId], ["name", action.name], ...(action.private ? [["private"]] : [])],
          content: "",
        });
        return { groupId };
      }
      case "startDm": {
        const view = yield* overview;
        const mainKey = (key: string) =>
          view.people.find((person) => person.pubkey === key)?.sameAs ?? key;
        const people = [...new Set(action.people.map(mainKey).filter((p) => p !== s.me))];
        if (people.length === 0) return yield* refused("Pick at least one person.");
        const wanted = [s.me, ...people].sort().join(",");
        const existing = view.channels.find(
          (c) => c.kind === "dm" && c.member && [...c.members].sort().join(",") === wanted,
        );
        if (existing) return { groupId: existing.groupId };
        const groupId = `dm-${randomId(12)}`;
        yield* publishAs(s, {
          kind: KIND.groupCreate,
          tags: [["h", groupId], ["dm"], ...people.map((p) => ["p", p])],
          content: "",
        });
        return { groupId };
      }
      case "sendConfidential": {
        // The relay refuses wraps without confidential mode too; checking first sends nothing at all.
        const permissions = yield* relay.myPermissions;
        if (!permissions.confidentialMode)
          return yield* refused("Confidential mode is off for you. Ask an Admin for it.");
        yield* loadSameAs(s);
        const peer = mainKey(s, action.peer);
        // Every device of both people holds its own key, so each key gets its own wrap.
        const { rumor, wraps } = giftWrapDm({
          senderKey: s.secretKey,
          recipient: peer,
          alsoTo: [...keysOf(s, peer), ...keysOf(s, s.me)],
          content: action.content,
          now: yield* nowSeconds,
        });
        for (const wrap of wraps) yield* s.connection.publish(wrap);
        s.confidential.set(rumor.id, {
          author: s.me,
          to: peer,
          message: {
            id: rumor.id,
            author: s.me,
            createdAt: rumor.created_at,
            content: rumor.content,
            edited: false,
            attachments: [],
          },
        });
        return { eventId: rumor.id };
      }
      case "upload": {
        const bytes = new Uint8Array(Buffer.from(action.dataBase64, "base64"));
        if (bytes.length === 0) return yield* refused("The file is empty.");
        if (bytes.length > TEAM_RELAY_MAX_UPLOAD_BYTES)
          return yield* refused("Files sent from here are at most 8 MB.");
        const uploaded = yield* relay.blossomUpload({
          groupId: action.groupId,
          bytes,
          mime: action.mime,
        });
        return {
          attachment: {
            sha256: uploaded.sha256,
            name: action.name,
            mime: action.mime || "application/octet-stream",
            size: uploaded.size,
          },
        };
      }
      case "download": {
        const file = yield* relay.blossomDownload(action.sha256);
        if (file.bytes.length > TEAM_RELAY_MAX_UPLOAD_BYTES)
          return yield* refused("This file is too large to open here.");
        return {
          file: { mime: file.mime, dataBase64: Buffer.from(file.bytes).toString("base64") },
        };
      }
      case "threadAction": {
        const payload = {
          ...(action.text === undefined ? {} : { text: action.text }),
          ...(action.requestId === undefined ? {} : { requestId: action.requestId }),
          ...(action.decision === undefined ? {} : { decision: action.decision }),
          ...(action.writeWindow === undefined ? {} : { writeWindow: action.writeWindow }),
          ...(action.endWriteWindow === undefined ? {} : { endWriteWindow: action.endWriteWindow }),
        };
        const event = yield* publishAs(s, {
          kind: KIND.threadAction,
          tags: [
            ["h", action.groupId],
            ["action", action.action],
          ],
          content: encodePayload(payload),
        });
        return { eventId: event.id };
      }
      case "react": {
        const event = yield* publishAs(s, {
          kind: KIND.reaction,
          tags: [...reactionTags(action), ...(yield* customTags(s, action.emoji))],
          content: action.emoji,
        });
        return { eventId: event.id };
      }
      case "putUser":
      case "removeUser":
      case "editMetadata": {
        const draft =
          action._tag === "putUser"
            ? { kind: KIND.groupPutUser, tags: putUserTags(action) }
            : action._tag === "removeUser"
              ? { kind: KIND.groupRemoveUser, tags: removeUserTags(action) }
              : { kind: KIND.groupEditMetadata, tags: editMetadataTags(action) };
        yield* publishAs(s, { ...draft, content: "" });
        return { groupId: action.groupId };
      }
      case "setReadCursor": {
        const key = teamRelayConversationKey(action.conversation);
        const previous = s.cursors.get(key);
        yield* s.cursors.update(new Map([[key, action.cursor]]));
        const cursor = action.cursor;
        const forward =
          cursor !== null &&
          (!previous ||
            cursor.at > previous.at ||
            (cursor.at === previous.at && cursor.eventId !== previous.eventId));
        if (forward && action.conversation._tag === "group")
          yield* sendReceipt(s, action.conversation.groupId, cursor);
        return {};
      }
      case "markAllRead": {
        // Read up to the newest message known here when this was asked for. What this fetches or
        // what arrives meanwhile was never seen, so it stays unread.
        const known = new Map(s.newest);
        if (!(yield* pingFeatures).shortcuts) return yield* turnedOff;
        const unread = (yield* overview).channels
          .filter(
            (channel) =>
              channel.member && channel.kind !== "t3_thread" && (channel.unreadCount ?? 0) > 0,
          )
          .map(({ groupId }) => groupId);
        const read = unread.flatMap((groupId) => {
          const cursor = known.get(groupId);
          const key = teamRelayConversationKey({ _tag: "group", groupId });
          return cursor && cursor.at > (s.cursors.get(key)?.at ?? -1)
            ? [[groupId, cursor] as const]
            : [];
        });
        yield* s.cursors.update(
          new Map(
            read.map(([groupId, cursor]) => [
              teamRelayConversationKey({ _tag: "group", groupId }),
              cursor,
            ]),
          ),
        );
        for (const [groupId, cursor] of read) yield* sendReceipt(s, groupId, cursor);
        return {};
      }
      case "reportActivity":
        lastActiveAt = yield* nowSeconds;
        yield* sendPresence(s, false);
        return {};
      case "setPresence":
        yield* setPresence(s, action);
        return {};
      case "typing":
        if (allowTyping(action.groupId, yield* nowSeconds))
          yield* sendQuietly(s, typingDraft(action.groupId, yield* nowSeconds));
        return {};
      case "search": {
        const input = action.search;
        const advanced =
          input.advanced || input.has !== undefined || input.thread !== undefined || !input.query;
        if (advanced && !(yield* features)?.search) return yield* pingDisabled();
        if (input.query.length > 256) return yield* refused("Search for up to 256 characters.");
        const { search, limit, ...scope } = searchFilter(input);
        const postFilter = input.has?.length || input.thread;
        const scan = postFilter ? 200 : limit;
        const authors =
          advanced && input.authors
            ? [...new Set(input.authors.flatMap((key) => keysOf(s, mainKey(s, key))))]
            : scope.authors;
        const events = yield* s.connection.query([
          {
            ...scope,
            ...(authors ? { authors } : {}),
            ...(search ? { search } : {}),
            limit: scan,
          },
        ]);
        const page = (reactionsLimited = false, truncatedAt?: number) => {
          if (!advanced) return {};
          const full = events.length >= scan;
          const oldest =
            truncatedAt ?? (full ? Math.min(...events.map((e) => e.created_at)) : undefined);
          // A whole page in the same second would otherwise repeat forever.
          const next = oldest !== undefined && oldest === input.until ? oldest - 1 : oldest;
          return {
            searchScanned: events.length,
            searchPartial:
              full ||
              truncatedAt !== undefined ||
              (reactionsLimited && input.has?.includes("reaction") === true),
            ...(next !== undefined && next >= (input.since ?? 0) ? { searchNextUntil: next } : {}),
          };
        };
        const hits = events.filter(
          (event) =>
            event.kind === KIND.chat &&
            !isBookmarkEvent(event) &&
            tagValues(event, "h").length === 1 &&
            (!input.groupIds || input.groupIds.includes(tagValue(event, "h")!)),
        );
        if (!hits.length) return { found: [], ...page() };
        // Recheck visibility through the authenticated metadata path, even for an unscoped search.
        const groups = [...new Set(hits.map((event) => tagValue(event, "h")!))];
        const metadata = yield* s.connection.query([
          { kinds: [KIND.groupMetadata], "#d": groups, limit: groups.length },
        ]);
        const readable = newestByD(metadata);
        const visible = hits
          .filter((event) => readable.has(tagValue(event, "h")!))
          .sort((a, b) => b.created_at - a.created_at)
          .slice(0, scan);
        const { messages, reactionsLimited } = yield* s.messages.projectPage(visible, false);
        const found = messages.flatMap((message, index) => {
          if (input.thread && !message.rootId) return [];
          if (input.has?.includes("file") && !message.attachments.length) return [];
          if (input.has?.includes("link") && !extractPingLinks(message.content).length) return [];
          if (input.has?.includes("reaction") && !message.reactions?.length) return [];
          return [{ groupId: tagValue(visible[index]!, "h")!, message }];
        });
        return {
          found: found.slice(0, limit),
          ...page(
            reactionsLimited,
            found.length > limit ? found[limit - 1]?.message.createdAt : undefined,
          ),
        };
      }
      case "redeemThreadInvite": {
        const [found] = yield* s.connection.query([{ ids: [action.eventId], limit: 1 }]);
        const invite = found && found.kind === KIND.chat ? parseInvite(found) : null;
        if (!invite || invite.conversation !== action.groupId)
          return yield* refused("That invite isn't here anymore.");
        if (invite.author === s.me) return yield* refused("This is your own thread.");
        const event = yield* publishAs(s, {
          kind: KIND.reaction,
          tags: [
            ...redeemTags(invite),
            ...(action.clientOperationId ? [["op", action.clientOperationId]] : []),
          ],
          content: "+",
        });
        return { eventId: event.id, groupId: invite.groupId };
      }
      case "leaveThread": {
        // The host ends the share: only the owner may change shares, and it acts for them.
        const event = yield* publishAs(s, {
          kind: KIND.threadAction,
          tags: [
            ["h", action.groupId],
            ["action", "view"],
          ],
          content: encodePayload({ leave: true }),
        });
        // The owner's server ends the share when it next runs; the list doesn't wait for it.
        s.left.set(action.groupId, event.created_at);
        yield* PubSub.publish(live, { connection: s.connection });
        return { eventId: event.id, groupId: action.groupId };
      }
      case "pin": {
        if (!(yield* chatSettings).files) {
          return yield* refused("This server can't do that yet. Update The Hub and try again.");
        }
        const view = yield* overview;
        const channel = view.channels.find((candidate) => candidate.groupId === action.groupId);
        if (!channel || !channel.member || channel.archived === true) {
          return yield* refused("You can't pin messages in that conversation.");
        }
        if (channel.kind === "t3_thread") {
          return yield* refused("Shared threads don't support pinned messages.");
        }
        const published = yield* publishChannelPin({
          connection: s.connection,
          secretKey: s.secretKey,
          groupId: action.groupId,
          eventId: action.eventId,
          pinned: action.pinned,
          nowSeconds,
        });
        return { groupId: action.groupId, eventId: published.eventId };
      }
      case "archiveChannel":
      case "restoreChannel":
        // `/archive` and undoing it come with the commands too.
        if (!(yield* chatSettings).archive) return yield* pingDisabled();
        return yield* changeChannel(relay, s, action);
      case "channelRules":
        if (!(yield* features)?.channelAdmin) return yield* pingDisabled();
        return yield* changeChannel(relay, s, action);
      case "fetchAround":
        return yield* refused("This server can't do that yet. Update The Hub and try again.");
    }
  });

  const postAsAgent = Effect.fn("TeamRelayChat.postAsAgent")(function* (post: AgentPost) {
    if (post.content.trim() === "") return yield* refused("Write a message.");
    const s = yield* session;
    const event = yield* publishAs(s, {
      kind: KIND.chat,
      tags: [["h", post.groupId], agentTag(post.agent)],
      content: post.content,
    });
    return { eventId: event.id, createdAt: event.created_at };
  });

  const publishStatus = Effect.fn("TeamRelayChat.publishStatus")(
    function* (status: TeamRelayPersonStatus | null) {
      const s = yield* session;
      const draft = statusDraft(status);
      if (s.unsupported.has(draft.kind)) return false;
      const published = yield* publishAs(s, draft).pipe(
        Effect.map((event) => ({ event })),
        Effect.catch((error) =>
          Effect.sync(() => {
            if (error.reason === "refused" && /not accepted/.test(error.detail))
              s.unsupported.add(draft.kind);
            return null;
          }),
        ),
      );
      if (published === null) return false;
      // The relay may have echoed it back already.
      if (s.statuses.get(s.me)?.eventId === published.event.id) return true;
      const update = { pubkey: s.me, status, at: published.event.created_at };
      s.statuses.set(s.me, { ...update, eventId: published.event.id });
      yield* PubSub.publish(live, {
        connection: s.connection,
        event: published.event,
        status: update,
      });
      return true;
    },
    Effect.orElseSucceed(() => false),
  );

  const personSession = session.pipe(
    Effect.map((s): PersonSession => ({
      me: s.me,
      account: s.key,
      secretKey: s.secretKey,
      connection: s.connection,
      editing: s.editing,
      channelReadAt: (id) => (s.cursors.get("g:" + id)?.at ?? 0) * 1000,
      countKeywords: (keywords) =>
        Effect.suspend(() => {
          const key = keywords.join("\n");
          if (key === (s.keywords?.key ?? "")) return Effect.void;
          s.keywords = { key, matcher: pingKeywordMatcher(keywords) };
          s.counts = new Map();
          s.revision++;
          return PubSub.publish(live, { connection: s.connection });
        }),
      membership: Effect.gen(function* () {
        if (s.membership) return s.membership;
        const revision = s.revision;
        const events = yield* s.connection.query([
          { kinds: [KIND.groupMembers], limit: 5000 },
          { kinds: [KIND.threadGrant], "#p": [s.me], limit: 5000 },
        ]);
        const membership = {
          members: newestByD(events.filter((e) => e.kind === KIND.groupMembers)),
          shared: new Set(
            events.flatMap((e) => (e.kind === KIND.threadGrant ? [tagValue(e, "h") ?? ""] : [])),
          ),
        };
        if (revision === s.revision) s.membership = membership;
        return membership;
      }),
      keys: Effect.gen(function* () {
        const { pubkeys } = yield* relay
          .call("teamrelay.whoami", [])
          .pipe(
            Effect.flatMap(decodeOwnKeys),
            Effect.catchTags({ SchemaError: () => Effect.succeed({ pubkeys: undefined }) }),
          );
        if (pubkeys) return [s.me, ...pubkeys.filter((key) => key !== s.me)];
        // A relay that doesn't say yet.
        const directory = yield* loadDirectory(relay);
        if (directory.length > 0) s.directory = directory;
        yield* loadSameAs(s);
        return keysOf(s, s.me);
      }),
    })),
  );

  return TeamRelayChat.of({
    overview,
    history,
    subscribe,
    act,
    postAsAgent,
    publishStatus,
    personSession,
  });
});

export const layer = Layer.effect(TeamRelayChat, make);
