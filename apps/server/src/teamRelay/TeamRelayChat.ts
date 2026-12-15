/**
 * Team Relay chat (Messaging) as this server's person: channels and standard DMs (NIP-29), confidential
 * DMs (NIP-17 gift wraps, only with confidential mode), files (Blossom) and actions in threads
 * shared with this person. One relay session per key, opened on first use; clients get decoded
 * messages and never the key. The relay decides every read and write.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import {
  TEAM_RELAY_MAX_UPLOAD_BYTES,
  TeamRelayError,
  TeamRelayIdentity,
  TeamRelayThreadActivity,
  ThreadId,
  teamRelayBotState,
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
  type TeamRelayThreadActivityEntry,
  type TeamRelayThreadShareLevel,
} from "@t3tools/contracts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { agentTag, makeChatMessages } from "./chatMessages.ts";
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
import { openReadCursors } from "./readCursors.ts";
import { DELETED_TOPIC, HOST_TOPIC, parseInvite, redeemTags } from "./threadInvites.ts";
import { openRelayConnection, type RelayConnection } from "./relayConnection.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelaySocket from "./TeamRelaySocket.ts";

export class TeamRelayChat extends Context.Service<
  TeamRelayChat,
  {
    readonly overview: Effect.Effect<TeamRelayChatOverview, TeamRelayError>;
    readonly history: (
      input: TeamRelayChatHistoryInput,
    ) => Effect.Effect<TeamRelayChatHistory, TeamRelayError>;
    readonly subscribe: (
      input: TeamRelayChatSubscribeInput,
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
     * This person's relay session, for server-side work done as them (thread invites). Never
     * hand it to a client: it signs as this person.
     */
    readonly personSession: Effect.Effect<PersonSession, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelayChat") {}

export interface PersonSession {
  readonly me: string;
  readonly secretKey: Uint8Array;
  readonly connection: RelayConnection;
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
const LIVE_KINDS = [
  KIND.chat,
  KIND.reaction,
  KIND.messageEdit,
  KIND.deletion,
  KIND.threadActivity,
  KIND.groupMetadata,
  KIND.groupMembers,
  KIND.threadGrant,
];

const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodeActivity = Schema.decodeOption(Schema.fromJsonString(TeamRelayThreadActivity));
const encodeProfile = Schema.encodeSync(ProfileContent);
const encodePayload = Schema.encodeSync(ThreadActionPayload);

const refused = (detail: string) => new TeamRelayError({ reason: "refused", detail });

/** NIP-92 `imeta` tags carry each attachment; the message text stays plain. */
const attachmentTag = (a: TeamRelayAttachment) => [
  "imeta",
  `x ${a.sha256}`,
  `m ${a.mime}`,
  `size ${a.size}`,
  `name ${a.name}`,
];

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
  unreadCount: number;
  mentionCount: number;
}

interface Session {
  counts: Map<string, Counts>;
  revision: number;
  readonly key: string;
  readonly me: string;
  readonly secretKey: Uint8Array;
  readonly connection: RelayConnection;
  readonly scope: Scope.Closeable;
  readonly messages: ReturnType<typeof makeChatMessages>;
  readonly cursors: Effect.Success<ReturnType<typeof openReadCursors>>;
  open: boolean;
  /** Decrypted confidential DMs by rumor id; loaded once per session, then kept live. */
  readonly confidential: Map<string, ConfidentialEntry>;
  confidentialLoaded: boolean;
  /** Each other key of a person with several, to the one key that stands for them (`me` for mine). */
  sameAs: ReadonlyMap<string, string>;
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
  readonly messages?: ReadonlyArray<TeamRelayChatMessage>;
  readonly ping?: boolean;
  /** A confidential DM opened once on arrival, so every subscription agrees it is new. */
  readonly confidential?: { readonly entry: ConfidentialEntry; readonly isNew: boolean } | null;
}

const make = Effect.gen(function* () {
  const relay = yield* TeamRelay.TeamRelay;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const sockets = yield* TeamRelaySocket.TeamRelaySocket;
  const layerScope = yield* Effect.scope;
  const live = yield* PubSub.sliding<LiveUpdate>(1024);
  const lock = yield* Semaphore.make(1);
  let current: Session | null = null;

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));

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
      const credentials = yield* relay.credentials;
      const key = `${credentials.url}|${credentials.pubkey}`;
      if (current && current.open && current.key === key) return current;
      if (current) yield* Scope.close(current.scope, Exit.void);
      current = null;
      const scope = yield* Scope.fork(layerScope);
      const opened = yield* Effect.gen(function* () {
        const wire = yield* sockets.open(credentials.url);
        const connection = yield* openRelayConnection(wire, credentials.url, credentials.secretKey);
        const messages = makeChatMessages(connection, credentials.secretKey);
        const cursorChanges = yield* Queue.sliding<void>(1);
        yield* Stream.fromQueue(cursorChanges).pipe(
          Stream.debounce("500 millis"),
          Stream.runForEach(() => PubSub.publish(live, { connection })),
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
          revision: 0,
          messages,
          cursors,
          key,
          me: connection.pubkey,
          secretKey: credentials.secretKey,
          connection,
          scope,
          open: true,
          confidential: new Map(),
          confidentialLoaded: false,
          sameAs: new Map(),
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
          ],
          (event) => {
            const groupId = tagValue(event, "h");
            if (groupId && (event.kind === KIND.chat || event.kind === KIND.deletion)) {
              created.counts.delete(groupId);
              created.revision++;
            }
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
            return PubSub.publish(live, {
              connection,
              event,
              ping,
              messages: messages.update(event),
              ...(event.kind === KIND.giftWrap ? { confidential: remember(created, event) } : {}),
            }).pipe(Effect.asVoid);
          },
        );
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
    s.sameAs = sameAsFrom(newestByD(members).values(), s.me);
  });

  const countUnread = Effect.fn("TeamRelayChat.countUnread")(function* (
    s: Session,
    groups: Iterable<string>,
    recent: ReadonlyArray<NostrEvent>,
  ) {
    const counts = new Map<string, Counts>();
    const oldest =
      recent.length < RECENT_LIMIT ? -1 : Math.min(...recent.map((event) => event.created_at));
    const missing = [];
    for (const groupId of groups) {
      const after = s.cursors.get(teamRelayConversationKey({ _tag: "group", groupId }))?.at ?? -1;
      const cached = s.counts.get(groupId);
      if (after < oldest && cached?.after === after) {
        counts.set(groupId, cached);
        continue;
      }
      counts.set(groupId, { after, unreadCount: 0, mentionCount: 0 });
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
          event.created_at <= count.after ||
          mainKey(s, event.pubkey) === s.me
        )
          continue;
        count.unreadCount++;
        if (tagValues(event, "p").some((p) => mainKey(s, p) === s.me)) count.mentionCount++;
      }
    };
    tally(recent, true);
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
      tally(yield* s.connection.query(filters), false);
    }
    return counts;
  });

  const overview = Effect.gen(function* () {
    const s = yield* session;
    const revision = s.revision;
    const now = yield* nowSeconds;
    const [metadata, members, grants, profiles, recent, permissions, directory, hostBeats] =
      yield* Effect.all(
        [
          s.connection.query([{ kinds: [KIND.groupMetadata] }]),
          s.connection.query([{ kinds: [KIND.groupMembers] }]),
          s.connection.query([{ kinds: [KIND.threadGrant], "#p": [s.me] }]),
          s.connection.query([{ kinds: [KIND.profile] }]),
          s.connection.query([{ kinds: [KIND.chat, KIND.threadActivity], limit: RECENT_LIMIT }]),
          relay.myPermissions,
          relay.bots.pipe(Effect.orElseSucceed(() => [])),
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
          loadConfidential(s),
        ],
        { concurrency: "unbounded" },
      );
    const hosts = hostStatus(hostBeats, now);
    // Owned shared threads name their local thread in the host's create event (9007).
    const owned = [
      ...new Set(
        grants
          .filter((g) => g.tags.some((t) => t[0] === "owner"))
          .flatMap((g) => tagValue(g, "h") ?? []),
      ),
    ];
    const refs = new Map<string, string>();
    if (owned.length > 0)
      for (const created of yield* s.connection
        .query([{ kinds: [KIND.groupCreate], "#h": owned, limit: owned.length }])
        .pipe(Effect.orElseSucceed((): ReadonlyArray<NostrEvent> => []))) {
        const ref = tagValue(created, "t3_thread_ref");
        const h = tagValue(created, "h");
        if (ref && h) refs.set(h, ref);
      }
    const lastActivity = new Map<string, number>();
    for (const event of recent) {
      if (isHostBeat(event)) continue;
      const h = tagValue(event, "h");
      if (h) lastActivity.set(h, Math.max(lastActivity.get(h) ?? 0, event.created_at));
    }
    const membersByGroup = newestByD(members);
    s.sameAs = sameAsFrom(membersByGroup.values(), s.me);
    const sameAs = s.sameAs;
    const grantsByGroup = new Map<string, NostrEvent>();
    for (const grant of grants) {
      const h = tagValue(grant, "h");
      const best = h ? grantsByGroup.get(h) : undefined;
      if (h && (!best || grant.created_at > best.created_at)) grantsByGroup.set(h, grant);
    }
    const channels: Array<TeamRelayChatChannel> = [];
    const byGroup = newestByD(metadata);
    const totals = yield* countUnread(s, byGroup.keys(), recent);
    // A live message or deletion during the queries invalidates the snapshot for later reads.
    if (revision === s.revision) s.counts = totals;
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
      channels.push({
        groupId,
        name: tagValue(meta, "name") ?? groupId,
        ...(about === undefined ? {} : { about }),
        ...(readCursor ? { readCursor } : {}),
        unreadCount: counts.unreadCount,
        mentionCount: counts.mentionCount,
        kind,
        member: memberKeys.includes(s.me),
        members: [...new Set(memberKeys.map((key) => sameAs.get(key) ?? key))],
        ...(level ? { level, owner: grant!.tags.some((t) => t[0] === "owner") } : {}),
        ...(kind === "t3_thread"
          ? {
              hostOnline: hosts.online.has(groupId),
              ...(refs.has(groupId) && grant!.tags.some((t) => t[0] === "owner")
                ? { threadId: ThreadId.make(refs.get(groupId)!) }
                : {}),
              ...(hosts.deleted.has(groupId) ? { threadDeleted: true } : {}),
            }
          : {}),
        lastActivityAt: lastActivity.get(groupId) ?? meta.created_at,
      });
    }
    const peers = new Map<string, number>();
    for (const entry of s.confidential.values()) {
      const { peer, message } = confidentialView(s, entry);
      peers.set(peer, Math.max(peers.get(peer) ?? 0, message.createdAt));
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
    for (const bot of directory) {
      bots.add(bot.pubkey);
      if (bot.kind !== "team" || teamRelayBotState(bot) !== "live") continue;
      teamBots.add(bot.pubkey);
      if (!people.has(bot.pubkey)) people.set(bot.pubkey, bot.name);
    }
    return {
      me: s.me,
      confidentialMode: permissions.confidentialMode,
      channels: channels.sort((a, b) => b.lastActivityAt - a.lastActivityAt),
      confidentialPeers: [...peers]
        .map(([peer, lastActivityAt]) => ({ peer, lastActivityAt }))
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
    const [chat, activity] = yield* Effect.all(
      [
        s.connection.query([{ kinds: [KIND.chat], "#h": [groupId], limit: PAGE, ...until }]),
        // Heartbeats share the kind; over-fetch so a quiet thread's page still has activity.
        s.connection.query([
          { kinds: [KIND.threadActivity], "#h": [groupId], limit: PAGE * 3, ...until },
        ]),
      ],
      { concurrency: "unbounded" },
    );
    const messages = yield* s.messages.project(
      [...chat].sort((a, b) => a.created_at - b.created_at),
      true,
    );
    const shown = [...activity]
      .filter((event) => !isHostBeat(event))
      .sort((a, b) => a.created_at - b.created_at)
      .slice(-PAGE);
    return {
      messages,
      activity: shown.flatMap((event) => activityOf(event) ?? []),
      hasMore: chat.length >= PAGE || activity.length >= PAGE * 3 || shown.length >= PAGE,
    } satisfies TeamRelayChatHistory;
  });

  const toEvents = (
    input: TeamRelayChatSubscribeInput,
    s: Session,
    { event, ping, messages, confidential }: LiveUpdate,
  ): ReadonlyArray<TeamRelayChatEvent> => {
    if (!event) return [{ _tag: "overviewChanged" }];
    const onScreen =
      input.conversation === null ? null : teamRelayConversationKey(input.conversation);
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
    if (
      event.kind === KIND.groupMetadata ||
      event.kind === KIND.groupMembers ||
      event.kind === KIND.threadGrant
    )
      return [{ _tag: "overviewChanged" }];
    const groupId = tagValue(event, "h");
    if (!groupId) return [];
    const key = teamRelayConversationKey({ _tag: "group", groupId });
    if (key !== onScreen) {
      return ping ? [{ _tag: "ping", key, at: event.created_at }] : [];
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
    if (input.incoming !== true || !event || event.kind !== KIND.chat) return Effect.succeed([]);
    const groupId = tagValue(event, "h");
    const message = messages?.find((candidate) => candidate.id === event.id);
    if (!groupId || !message || mainKey(s, message.author) === s.me) return Effect.succeed([]);
    const key = teamRelayConversationKey({ _tag: "group", groupId });
    if (input.conversation !== null && key === teamRelayConversationKey(input.conversation))
      return Effect.succeed([]);
    return (
      message.rootId === undefined ? Effect.succeed(false) : inThread(s, groupId, message.rootId)
    ).pipe(
      Effect.map((participating) => [
        { _tag: "incoming" as const, key, message, inThread: participating },
      ]),
    );
  };

  const subscribe = (input: TeamRelayChatSubscribeInput) =>
    Stream.unwrap(
      session.pipe(
        Effect.map((s) =>
          Stream.fromPubSub(live).pipe(
            Stream.filter((item) => item.connection === s.connection),
            Stream.mapEffect((item) =>
              incomingOf(input, s, item).pipe(
                Effect.map((incoming) => [...toEvents(input, s, item), ...incoming]),
              ),
            ),
            Stream.flattenIterable,
            // The relay connection closing ends the stream; the client resubscribes.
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

  const act = Effect.fn("TeamRelayChat.act")(function* (action: TeamRelayChatAction) {
    const s = yield* session;
    switch (action._tag) {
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
            ...mentionTags(action.mentions ?? []),
            ...(action.attachments ?? []).map(attachmentTag),
          ],
          content: action.content,
        });
        return { eventId: event.id };
      }
      case "edit": {
        const event = yield* publishAs(s, {
          kind: KIND.messageEdit,
          tags: [
            ["h", action.groupId],
            ["d", action.eventId],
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
          tags: reactionTags(action),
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
      case "setReadCursor":
        yield* s.cursors.update(teamRelayConversationKey(action.conversation), action.cursor);
        return {};
      case "search": {
        if (action.search.query.length > 256)
          return yield* refused("Search for up to 256 characters.");
        const filter = searchFilter(action.search);
        const hits = (yield* s.connection.query([filter])).filter(
          (event) =>
            event.kind === KIND.chat &&
            tagValues(event, "h").length === 1 &&
            (!action.search.groupIds || action.search.groupIds.includes(tagValue(event, "h")!)),
        );
        if (!hits.length) return { found: [] };
        // Recheck visibility through the authenticated metadata path, even for an unscoped search.
        const groups = [...new Set(hits.map((event) => tagValue(event, "h")!))];
        const metadata = yield* s.connection.query([
          { kinds: [KIND.groupMetadata], "#d": groups, limit: groups.length },
        ]);
        const readable = newestByD(metadata);
        const visible = hits
          .filter((event) => readable.has(tagValue(event, "h")!))
          .sort((a, b) => b.created_at - a.created_at)
          .slice(0, filter.limit);
        const messages = yield* s.messages.project(visible, false);
        return {
          found: messages.map((message, index) => ({
            groupId: tagValue(visible[index]!, "h")!,
            message,
          })),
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
        return { eventId: event.id, groupId: action.groupId };
      }
      case "archiveChannel":
      case "restoreChannel":
      case "pin":
      case "fetchAround":
        return yield* refused("This server can't do that yet. Update TruCode and try again.");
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

  const personSession = session.pipe(
    Effect.map((s): PersonSession => ({
      me: s.me,
      secretKey: s.secretKey,
      connection: s.connection,
    })),
  );

  return TeamRelayChat.of({ overview, history, subscribe, act, postAsAgent, personSession });
});

export const layer = Layer.effect(TeamRelayChat, make);
