/**
 * Team Relay as a bot channel (team-relay docs/bots.md): each bot enabled here has its own key and
 * relay session on this host, wakes through BotService for the person who wrote, and answers as
 * itself. Only a turn's asker may answer its Yes/No, from the bot thread shared with them.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { RuntimeRequestId, type BotId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { TeamRelayError, TeamRelayIdentity } from "@t3tools/contracts/teamRelay";
import { teamRelayConversationKey } from "@t3tools/contracts/teamRelayChat";
import { botPostCard } from "./ping/PingBotCommands.ts";
import { type Bot, type BotAsker } from "@t3tools/contracts/bots";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { BOT_NOT_LISTED_REFUSAL, decideBotAccess } from "../bots/BotAccess.ts";
import { BotChannelError, type BotChannel } from "../bots/BotChannel.ts";
import type { OpenWriteGrant } from "../bots/BotWriteWindows.ts";
import type { BotService } from "../bots/BotService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  hasValidSignature,
  KIND,
  ProfileContent,
  profileIsBot,
  profileName,
  publicKeyOf,
  signEvent,
  tagValue,
  tagValues,
  threadReplyTags,
  type NostrEvent,
} from "./nostr.ts";
import { WRITE_WINDOW_TAG, WRITE_WINDOWS_TAG } from "./chatMessages.ts";
import { isBookmarkEvent } from "./ping/PingFilesBookmarks.ts";
import { openRelayConnection, type RelayConnection } from "./relayConnection.ts";
import * as TeamRelay from "./TeamRelay.ts";
import { isPersonalSlackThreadOrAncestor } from "./personalSlackTaint.ts";
import * as TeamRelayHost from "./TeamRelayHost.ts";
import * as TeamRelaySocket from "./TeamRelaySocket.ts";
import {
  encodeWakeProof,
  isBroadcast,
  TEAM_RELAY_BOT_CHANNEL,
  wakeFreshness,
} from "./wakeProof.ts";

/** What the adapter needs from BotService, handed over at start so the layers don't cycle. */
export type BotWaker = Pick<
  BotService["Service"],
  "wake" | "answerApproval" | "endWriteGrant" | "list"
>;

export class TeamRelayBots extends Context.Service<
  TeamRelayBots,
  {
    readonly channel: BotChannel;
    /** Hears bots' conversations and answers in their threads; keeps their sessions open. */
    readonly start: (bots: BotWaker) => Effect.Effect<void>;
    /** A routine's output: the bot posts in a relay group it is in, as itself. */
    readonly postToGroup: (input: {
      readonly botId: string;
      readonly groupId: string;
      readonly text: string;
      readonly hops: number;
    }) => Effect.Effect<void, TeamRelayError>;
    /** One pass of what `start` repeats: brings every bot's key and session in line with BotService. */
    readonly reconcile: Effect.Effect<void>;
  }
>()("t3/teamRelay/TeamRelayBots") {}

const RECONCILE_EVERY = "2 minutes";

const encoder = new TextEncoder();
const encodeProfile = Schema.encodeSync(ProfileContent);
const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodeRegistered = Schema.decodeUnknownEffect(Schema.Struct({ pending: Schema.Boolean }));
const ResolvedKey = Schema.Struct({
  personId: Schema.String,
  displayName: Schema.String,
  email: Schema.optionalKey(Schema.String),
  orgRole: Schema.optionalKey(Schema.String),
  pubkeys: Schema.Array(Schema.String),
});
type ResolvedKey = typeof ResolvedKey.Type;
const decodeResolved = Schema.decodeUnknownEffect(ResolvedKey);
const decodeShareTargets = Schema.decodeUnknownEffect(
  Schema.Struct({
    people: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        email: Schema.String,
        orgRole: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
);

const guestStatusFromOrgRole = (orgRole: string | undefined): boolean | undefined => {
  if (orgRole === "multi_channel_guest" || orgRole === "single_channel_guest") return true;
  if (orgRole === "super_admin" || orgRole === "admin" || orgRole === "member") return false;
  return undefined;
};
const PubkeysJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodePubkeys = Schema.decodeUnknownOption(PubkeysJson);
const encodePubkeys = Schema.encodeSync(PubkeysJson);
const isTeamRelayError = Schema.is(TeamRelayError);

/** A file name safe on every OS: bot ids hold a colon. */
const keySecretName = (botId: BotId) =>
  `team-relay-bot-key-${bytesToHex(sha256(encoder.encode(botId))).slice(0, 32)}`;

type RelayBotState = "live" | "pending" | "disabled" | "deleted";

interface RelayBotRow {
  readonly bot_id: string;
  readonly pubkey: string;
  readonly relay_url: string;
  readonly state: RelayBotState;
}

interface BotThreadRow {
  readonly thread_id: string;
  readonly bot_id: string;
  readonly conversation_group_id: string;
  readonly root_id: string | null;
  readonly bot_thread_group_id: string | null;
}

interface BotSession {
  readonly botId: BotId;
  readonly key: string;
  readonly pubkey: string;
  readonly secretKey: Uint8Array;
  readonly connection: RelayConnection;
  readonly scope: Scope.Closeable;
  open: boolean;
  readonly dms: Map<string, boolean>;
}

const make = Effect.gen(function* () {
  const relay = yield* TeamRelay.TeamRelay;
  const host = yield* TeamRelayHost.TeamRelayHost;
  const sockets = yield* TeamRelaySocket.TeamRelaySocket;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettingsService;
  const sql = yield* SqlClient.SqlClient;
  const layerScope = yield* Effect.scope;
  const sessionLock = yield* Semaphore.make(1);
  const reconcileLock = yield* Semaphore.make(1);
  const bots = new Map<BotId, Bot>();
  const sessions = new Map<BotId, BotSession>();
  let waker: BotWaker | null = null;
  let hostPubkey: string | null = null;

  const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((ms) => Math.floor(ms / 1000)));
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const relayOn = settings.getSettings.pipe(
    Effect.map((s) => s.teamRelayUrl.trim() !== ""),
    Effect.orElseSucceed(() => false),
  );

  const botKey = (botId: BotId) =>
    secrets.getOrCreateRandom(keySecretName(botId), 32).pipe(
      Effect.tapError((cause) => Effect.logWarning("Could not read a bot's relay key", cause)),
      Effect.mapError(
        () => new TeamRelayError({ reason: "failed", detail: "The bot's key could not be read." }),
      ),
    );

  /** Adapter-side refusals; BotService records wakes, questions and answers itself. */
  const audit = Effect.fn("TeamRelayBots.audit")(
    function* (row: {
      readonly botId: BotId | string;
      readonly kind: "wake" | "approval" | "admin";
      readonly subject: string;
      readonly outcome: string;
      readonly askerId?: string;
      readonly ref?: string;
    }) {
      const at = yield* nowIso;
      yield* sql`
        INSERT OR IGNORE INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
        VALUES (${at}, ${row.botId},
          ${row.askerId === undefined ? null : `${TEAM_RELAY_BOT_CHANNEL}:${row.askerId}`},
          ${TEAM_RELAY_BOT_CHANNEL}, ${row.kind}, ${row.subject}, ${row.outcome}, ${row.ref ?? null})
      `;
    },
    (effect) => Effect.ignore(effect),
  );

  const fetchOwnerIdentity = relay
    .call("teamrelay.whoami", [])
    .pipe(Effect.flatMap(decodeIdentity), Effect.timeout("2 seconds"));

  const owner = fetchOwnerIdentity.pipe(Effect.map((identity) => identity.personId));

  /** The active person holding `pubkey`, or undefined for a bot, a host or a stranger. */
  const resolveKey = Effect.fn("TeamRelayBots.resolveKey")(function* (pubkey: string) {
    const resolved = yield* host.callAsHost("teamrelay.resolvekey", [pubkey]).pipe(
      Effect.flatMap(decodeResolved),
      Effect.map((person): ResolvedKey | undefined => person),
      Effect.catchIf(
        (error) => isTeamRelayError(error) && error.status === 404,
        () => Effect.undefined,
      ),
    );
    if (resolved !== undefined) {
      const at = yield* nowIso;
      yield* sql`
        INSERT INTO team_relay_bot_asker (person_id, pubkeys_json, updated_at)
        VALUES (${resolved.personId}, ${encodePubkeys(resolved.pubkeys)}, ${at})
        ON CONFLICT (person_id) DO UPDATE SET pubkeys_json = excluded.pubkeys_json,
          updated_at = excluded.updated_at
      `;
    }
    return resolved;
  });

  // Some relays omit email (and orgRole) from resolvekey. Share targets exclude the owner and,
  // unlike listpeople, are available to members. Only the relay-verified person id identifies the asker.
  const askerDetails = Effect.fn("TeamRelayBots.askerDetails")(function* (
    person: ResolvedKey,
    knownOwner: TeamRelayIdentity | undefined,
  ) {
    const email = person.email?.trim();
    const knownGuest =
      guestStatusFromOrgRole(person.orgRole) ??
      (knownOwner !== undefined && knownOwner.personId === person.personId
        ? guestStatusFromOrgRole(knownOwner.orgRole)
        : undefined);
    if (email && knownGuest !== undefined) return { email, guest: knownGuest };
    const identity = knownOwner ?? (yield* fetchOwnerIdentity);
    if (identity.personId === person.personId) {
      return {
        email: email || identity.email.trim() || undefined,
        guest: knownGuest ?? guestStatusFromOrgRole(identity.orgRole),
      };
    }
    const targets = yield* relay
      .call("teamrelay.sharetargets", [])
      .pipe(Effect.flatMap(decodeShareTargets));
    const target = targets.people.find((candidate) => candidate.id === person.personId);
    return {
      email: email || target?.email.trim() || undefined,
      guest: knownGuest ?? guestStatusFromOrgRole(target?.orgRole),
    };
  });

  const relayRow = (botId: BotId) =>
    sql<RelayBotRow>`SELECT * FROM team_relay_bot WHERE bot_id = ${botId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  const setState = Effect.fn("TeamRelayBots.setState")(function* (
    botId: BotId,
    state: RelayBotState,
  ) {
    const at = yield* nowIso;
    yield* sql`UPDATE team_relay_bot SET state = ${state}, updated_at = ${at}
      WHERE bot_id = ${botId}`;
  });

  const threadRow = (threadId: ThreadId) =>
    sql<BotThreadRow>`SELECT * FROM team_relay_bot_thread WHERE thread_id = ${threadId}`.pipe(
      Effect.map((rows) => rows[0]),
    );

  /** NIP-24: the relay refuses a bot key's profile without `"bot": true`. */
  const publishProfile = Effect.fn("TeamRelayBots.publishProfile")(function* (
    session: BotSession,
    bot: Bot,
  ) {
    const existing = yield* session.connection.query([
      { kinds: [KIND.profile], authors: [session.pubkey], limit: 1 },
    ]);
    const current = existing[0];
    if (current && profileIsBot(current.content) && profileName(current.content) === bot.name)
      return;
    yield* session.connection.publish(
      signEvent(session.secretKey, {
        kind: KIND.profile,
        created_at: yield* nowSeconds,
        tags: [],
        content: encodeProfile({ name: bot.name, bot: true }),
      }),
    );
  });

  const disconnect = (botId: BotId) =>
    sessionLock.withPermits(1)(
      Effect.gen(function* () {
        const session = sessions.get(botId);
        if (!session) return;
        sessions.delete(botId);
        yield* Scope.close(session.scope, Exit.void);
      }),
    );

  const isDm = Effect.fn("TeamRelayBots.isDm")(function* (session: BotSession, groupId: string) {
    const known = session.dms.get(groupId);
    if (known !== undefined) return known;
    const metadata = yield* session.connection.query([
      { kinds: [KIND.groupMetadata], "#d": [groupId] },
    ]);
    const newest = [...metadata].sort((a, b) => b.created_at - a.created_at)[0];
    const dm = newest?.tags.some((tag) => tag[0] === "dm") === true;
    session.dms.set(groupId, dm);
    return dm;
  });

  /** A message the bot can read: wakes it when it's addressed to it by someone it may serve. */
  const hear = Effect.fn("TeamRelayBots.hear")(function* (session: BotSession, event: NostrEvent) {
    if (event.kind !== KIND.chat || event.pubkey === session.pubkey || isBookmarkEvent(event))
      return;
    if (!hasValidSignature(event) || isBroadcast(event)) return;
    const bots_ = waker;
    const bot = bots.get(session.botId);
    if (bots_ === null || bot === undefined || !bot.enabled) return;
    const groupId = tagValue(event, "h");
    if (!groupId) return;
    const root = event.tags.find((tag) => tag[0] === "e" && tag[3] === "root")?.[1];
    let rootId: string | null;
    if (yield* isDm(session, groupId)) {
      if (!bot.wake.directMessages) return;
      // A DM is one conversation: the web client doesn't thread replies.
      rootId = null;
    } else if (bot.kind === "personal") {
      return;
    } else if (tagValues(event, "p").includes(session.pubkey)) {
      if (!bot.wake.mentions) return;
      rootId = root ?? event.id;
    } else if (root !== undefined) {
      const known = yield* sql<{ readonly thread_id: string }>`
        SELECT thread_id FROM team_relay_bot_thread
        WHERE bot_id = ${bot.id} AND conversation_group_id = ${groupId} AND root_id = ${root}
      `;
      if (known.length === 0) return;
      rootId = root;
    } else {
      return;
    }
    // Bots, hosts and keys nobody holds resolve to no one: a bot never wakes another bot.
    const person = yield* resolveKey(event.pubkey);
    if (person === undefined) return;
    const freshness = wakeFreshness(event, yield* nowSeconds);
    if (freshness !== "fresh") {
      return yield* audit({
        botId: bot.id,
        kind: "wake",
        subject: `group:${groupId}`,
        outcome: `refused-${freshness}-wake`,
        askerId: person.personId,
        ref: event.id,
      });
    }
    let ownerIdentity: TeamRelayIdentity | undefined;
    if (bot.kind === "personal") {
      const checkedOwner = yield* fetchOwnerIdentity.pipe(Effect.option);
      if (Option.isNone(checkedOwner) || checkedOwner.value.personId.trim() === "") {
        return yield* audit({
          botId: bot.id,
          kind: "wake",
          subject: `group:${groupId}`,
          outcome: "refused-owner-unverified",
          askerId: person.personId,
          ref: event.id,
        });
      }
      ownerIdentity = checkedOwner.value;
      if (person.personId !== ownerIdentity.personId) {
        return yield* audit({
          botId: bot.id,
          kind: "wake",
          subject: `group:${groupId}`,
          outcome: "refused-not-owner",
          askerId: person.personId,
          ref: event.id,
        });
      }
    } else {
      // A team bot serves anyone, but its owner's own messages are still the owner's: never asked.
      const checkedOwner = yield* fetchOwnerIdentity.pipe(Effect.option);
      if (Option.isSome(checkedOwner) && checkedOwner.value.personId.trim() !== "") {
        ownerIdentity = checkedOwner.value;
      }
    }
    // The signed sender is this server's own person: the owner, for either kind of bot.
    const isOwner = ownerIdentity !== undefined && person.personId === ownerIdentity.personId;
    const listed = decideBotAccess(bot, {
      channel: TEAM_RELAY_BOT_CHANNEL,
      id: person.personId,
      displayName: "Team Relay user",
      ...(isOwner ? { verifiedOwnerDm: true as const } : {}),
    });
    if (listed._tag === "refused") {
      // One polite answer per person; every refused message is still recorded.
      const told = yield* sql`SELECT 1 FROM bot_audit WHERE bot_id = ${bot.id}
        AND asker = ${`${TEAM_RELAY_BOT_CHANNEL}:${person.personId}`}
        AND outcome = 'refused-not-listed' LIMIT 1`;
      yield* audit({
        botId: bot.id,
        kind: "wake",
        subject: `group:${groupId}`,
        outcome: "refused-not-listed",
        askerId: person.personId,
        ref: event.id,
      });
      if (told.length > 0) return;
      return yield* publishChat(session, {
        tags: [
          ["h", groupId],
          ...(rootId === null ? [] : threadReplyTags({ rootId, alsoToChannel: false })),
        ],
        text: BOT_NOT_LISTED_REFUSAL,
        onBehalfOf: undefined,
      });
    }
    // A bot without a manual gateway uses the server's one TruSphere gateway client, if enrolled.
    const hasGateway =
      bot.gateway !== undefined ||
      (yield* sql`SELECT 1 FROM trusphere_gateway_client WHERE id = 1`).length > 0;
    const baseGuest =
      guestStatusFromOrgRole(person.orgRole) ??
      (ownerIdentity !== undefined && ownerIdentity.personId === person.personId
        ? guestStatusFromOrgRole(ownerIdentity.orgRole)
        : undefined);
    const details =
      hasGateway || (bot.kind === "team" && baseGuest === undefined)
        ? yield* askerDetails(person, ownerIdentity).pipe(
            Effect.timeout("2 seconds"),
            Effect.orElseSucceed(() => ({ email: person.email?.trim(), guest: baseGuest })),
          )
        : { email: undefined, guest: baseGuest };
    const asker: BotAsker = {
      channel: TEAM_RELAY_BOT_CHANNEL,
      id: person.personId,
      ...(isOwner ? { verifiedOwnerDm: true as const } : {}),
      ...(details.guest === undefined ? {} : { guest: details.guest }),
      ...(hasGateway && details.email ? { email: details.email } : {}),
      displayName: person.displayName.trim() || "Team Relay user",
    };
    const conversationKey = rootId === null ? groupId : `${groupId}/${rootId}`;
    const { threadId } = yield* bots_.wake({
      botId: bot.id,
      channel: TEAM_RELAY_BOT_CHANNEL,
      conversationKey,
      asker,
      text: event.content,
      wakeId: event.id,
      wakeProof: encodeWakeProof(event),
    });
    const at = yield* nowIso;
    yield* sql`
      INSERT OR IGNORE INTO team_relay_bot_thread
        (thread_id, bot_id, conversation_group_id, root_id, bot_thread_group_id, created_at)
      VALUES (${threadId}, ${bot.id}, ${groupId}, ${rootId}, NULL, ${at})
    `;
    const botThread = yield* host.ensureBotThread(threadId, session.pubkey);
    yield* sql`UPDATE team_relay_bot_thread SET bot_thread_group_id = ${botThread}
      WHERE thread_id = ${threadId}`;
    if (isOwner) return;
    if (yield* isPersonalSlackThreadOrAncestor(sql, threadId)) return;
    const shared = yield* sql`SELECT 1 FROM team_relay_bot_share
      WHERE thread_id = ${threadId} AND person_id = ${person.personId}`;
    if (shared.length > 0) return;
    yield* relay.call("teamrelay.sharethread", [botThread, "person", person.personId, "prompt"]);
    yield* sql`INSERT OR IGNORE INTO team_relay_bot_share (thread_id, person_id)
      VALUES (${threadId}, ${person.personId})`;
  });

  const connect = (bot: Bot, secretKey: Uint8Array) =>
    sessionLock.withPermits(1)(
      Effect.gen(function* () {
        const credentials = yield* relay.credentials;
        const pubkey = publicKeyOf(secretKey);
        const sessionKey = `${credentials.url}|${pubkey}`;
        const existing = sessions.get(bot.id);
        if (existing && existing.open && existing.key === sessionKey) return existing;
        if (existing) {
          sessions.delete(bot.id);
          yield* Scope.close(existing.scope, Exit.void);
        }
        const scope = yield* Scope.fork(layerScope);
        const opened = yield* Effect.gen(function* () {
          const wire = yield* sockets.open(credentials.url);
          const connection = yield* openRelayConnection(wire, credentials.url, secretKey);
          const session: BotSession = {
            botId: bot.id,
            key: sessionKey,
            pubkey,
            secretKey,
            connection,
            scope,
            open: true,
            dms: new Map(),
          };
          yield* connection.closed.pipe(
            Effect.andThen(Effect.sync(() => (session.open = false))),
            Effect.forkScoped,
          );
          yield* publishProfile(session, bot);
          // One message at a time, in the relay's order, beside the reader that delivers them.
          const inbox = yield* Queue.unbounded<NostrEvent>();
          yield* Queue.take(inbox).pipe(
            Effect.flatMap((event) =>
              hear(session, event).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("team relay: a bot could not answer a message", { cause }),
                ),
              ),
            ),
            Effect.forever,
            Effect.forkScoped,
          );
          yield* connection.subscribe(
            "wake",
            [{ kinds: [KIND.chat], since: yield* nowSeconds }],
            (event) => Queue.offer(inbox, event).pipe(Effect.asVoid),
          );
          return session;
        }).pipe(
          Scope.provide(scope),
          Effect.onError(() => Scope.close(scope, Exit.void)),
        );
        sessions.set(bot.id, opened);
        return opened;
      }),
    );

  /** Registers the bot's key on first use, re-enables it after a stop, and opens its session. */
  const ensureLive = Effect.fn("TeamRelayBots.ensureLive")(function* (bot: Bot) {
    const credentials = yield* relay.credentials;
    const secretKey = yield* botKey(bot.id);
    const pubkey = publicKeyOf(secretKey);
    const row = yield* relayRow(bot.id);
    if (hostPubkey === null) hostPubkey = yield* host.register;
    let state: RelayBotState;
    if (row === undefined || row.relay_url !== credentials.url || row.pubkey !== pubkey) {
      const proof = signEvent(secretKey, {
        kind: KIND.httpAuth,
        created_at: yield* nowSeconds,
        tags: [["t3_bot", yield* owner]],
        content: "",
      });
      const registered = yield* relay
        .call("teamrelay.registerbot", [pubkey, bot.name, bot.kind, proof, hostPubkey])
        .pipe(Effect.flatMap(decodeRegistered));
      state = registered.pending ? "pending" : "live";
      const at = yield* nowIso;
      yield* sql`
        INSERT INTO team_relay_bot (bot_id, pubkey, relay_url, state, profile_name, registered_at,
          updated_at)
        VALUES (${bot.id}, ${pubkey}, ${credentials.url}, ${state}, ${bot.name}, ${at}, ${at})
        ON CONFLICT (bot_id) DO UPDATE SET pubkey = excluded.pubkey,
          relay_url = excluded.relay_url, state = excluded.state, updated_at = excluded.updated_at
      `;
      yield* audit({
        botId: bot.id,
        kind: "admin",
        subject: "team-relay:register",
        outcome: state,
      });
    } else if (row.state === "disabled" || row.state === "deleted") {
      yield* relay.call("teamrelay.enablebot", [pubkey]);
      state = "live";
      yield* setState(bot.id, state);
      yield* audit({ botId: bot.id, kind: "admin", subject: "team-relay:enable", outcome: "ok" });
    } else {
      state = row.state;
    }
    // A team bot signs in once an Admin approves it; until then the relay refuses the session.
    const session = yield* connect(bot, secretKey).pipe(
      Effect.catch((error) => (state === "pending" ? Effect.succeed(null) : Effect.fail(error))),
    );
    if (session === null) return;
    if (state === "pending") yield* setState(bot.id, "live");
    yield* publishProfile(session, bot);
  });

  /** The kill switch's relay half: the session ends here first, then the relay cuts the key off. */
  const stop = Effect.fn("TeamRelayBots.stop")(function* (
    botId: BotId,
    state: "disabled" | "deleted",
  ) {
    yield* disconnect(botId);
    const row = yield* relayRow(botId);
    if (row === undefined || row.state === state) return;
    if (row.state !== "disabled" && row.state !== "deleted") {
      yield* relay.call("teamrelay.disablebot", [row.pubkey]);
      yield* audit({ botId, kind: "admin", subject: "team-relay:disable", outcome: "ok" });
    }
    yield* setState(botId, state);
  });

  const reconcile = (bot: Bot | undefined, botId: BotId) =>
    reconcileLock.withPermits(1)(
      Effect.gen(function* () {
        if (!(yield* relayOn)) return;
        if (bot === undefined) return yield* stop(botId, "deleted");
        if (bot.enabled) return yield* ensureLive(bot);
        return yield* stop(botId, "disabled");
      }),
    );

  const reconcileAll = Effect.gen(function* () {
    if (waker === null || !(yield* relayOn)) return;
    // Bots off, or unreadable: leave every bot as it is rather than read that as deleted.
    const listed = yield* waker.list().pipe(Effect.option);
    if (listed._tag === "None") return;
    bots.clear();
    for (const bot of listed.value.bots) bots.set(bot.id, bot);
    const rows = yield* sql<RelayBotRow>`SELECT * FROM team_relay_bot`;
    const ids = new Set<BotId>([...bots.keys(), ...rows.map((row) => row.bot_id as BotId)]);
    for (const botId of ids) {
      const bot = bots.get(botId);
      const row = rows.find((r) => r.bot_id === botId);
      const session = sessions.get(botId);
      if (bot?.enabled && session?.open === true && row?.state === "live") continue;
      if (
        !bot?.enabled &&
        (row === undefined || row.state === "disabled" || row.state === "deleted")
      )
        continue;
      yield* reconcile(bot, botId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("team relay: a bot could not be brought up to date", { cause }),
        ),
      );
    }
  });

  const sessionFor = Effect.fn("TeamRelayBots.sessionFor")(function* (botId: BotId) {
    const bot = bots.get(botId);
    if (bot === undefined || !bot.enabled)
      return yield* new TeamRelayError({ reason: "refused", detail: "The bot is turned off." });
    const session = sessions.get(botId);
    if (session?.open) return session;
    yield* reconcile(bot, botId);
    const reopened = sessions.get(botId);
    if (!reopened?.open)
      return yield* new TeamRelayError({
        reason: "unreachable",
        detail: "The bot isn't signed in.",
      });
    return reopened;
  });

  const conversationOf = Effect.fn("TeamRelayBots.conversationOf")(function* (threadId: ThreadId) {
    const row = yield* threadRow(threadId);
    if (row === undefined)
      return yield* new TeamRelayError({
        reason: "failed",
        detail: "Not a Team Relay conversation.",
      });
    return row;
  });

  const conversationTags = (row: BotThreadRow, wakeId?: string) => [
    ["h", row.conversation_group_id],
    ...(row.root_id === null
      ? []
      : threadReplyTags({ rootId: row.root_id, alsoToChannel: wakeId === row.root_id })),
  ];

  const channelError = (operation: "reply" | "askApproval" | "writeWindow") => (cause: unknown) =>
    new BotChannelError({ channel: TEAM_RELAY_BOT_CHANNEL, operation, cause });

  /**
   * Every chat message a bot posts goes through here, so none goes out without the AI watermark.
   * Long text is cut; the bot thread in T3 has the whole answer.
   */
  const publishChat = Effect.fnUntraced(function* (
    session: BotSession,
    input: {
      readonly tags: ReadonlyArray<ReadonlyArray<string>>;
      readonly text: string;
      readonly onBehalfOf: string | undefined;
    },
  ) {
    const flags = input.text.includes("\nping:")
      ? yield* settings.getSettings.pipe(
          Effect.map((s) => s.pingFeatures),
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    const post = botPostCard(input.text, flags, input.onBehalfOf);
    yield* session.connection.publish(
      signEvent(session.secretKey, {
        kind: KIND.chat,
        created_at: yield* nowSeconds,
        tags: [...input.tags.map((tag) => [...tag]), ...post.tags],
        content: post.content,
      }),
    );
  });

  const reply: BotChannel["reply"] = Effect.fn("TeamRelayBots.reply")(
    function* (input) {
      const row = yield* conversationOf(input.threadId);
      const session = yield* sessionFor(input.botId);
      yield* publishChat(session, {
        tags: [
          ...conversationTags(row, input.wakeId),
          ...(row.bot_thread_group_id === null ? [] : [["t3_thread", row.bot_thread_group_id]]),
        ],
        text: input.text,
        onBehalfOf: input.asker?.displayName,
      });
    },
    (effect) => effect.pipe(Effect.mapError(channelError("reply"))),
  );

  /** The relay keys a person has asked from, so the bot's question and notices reach them. */
  const askerPubkeys = Effect.fnUntraced(function* (personId: string) {
    const askers = yield* sql<{ readonly pubkeys_json: string }>`
      SELECT pubkeys_json FROM team_relay_bot_asker WHERE person_id = ${personId}
    `;
    const decoded = askers[0] === undefined ? undefined : decodePubkeys(askers[0].pubkeys_json);
    return decoded?._tag === "Some" ? decoded.value : [];
  });

  const windowLength = (grant: OpenWriteGrant) =>
    ({
      "15m": "for 15 minutes",
      "1h": "for an hour",
      "4h": "for 4 hours",
      "end-of-day": "until the end of the day",
      once: "this once",
    })[grant.choice];

  const askApproval: BotChannel["askApproval"] = Effect.fn("TeamRelayBots.askApproval")(
    function* (input) {
      const row = yield* conversationOf(input.threadId);
      if (row.bot_thread_group_id === null)
        return yield* new TeamRelayError({
          reason: "failed",
          detail: "The bot thread is missing.",
        });
      const session = yield* sessionFor(input.botId);
      const pubkeys = yield* askerPubkeys(input.asker.id);
      const windows = input.writeWindows ?? [];
      yield* publishChat(session, {
        tags: [
          ...conversationTags(row),
          ["approval", row.bot_thread_group_id, input.request.id],
          ...(windows.length > 0 ? [[WRITE_WINDOWS_TAG, ...windows]] : []),
          ...pubkeys.map((pubkey) => ["p", pubkey]),
        ],
        text: `${input.asker.displayName}, may I go ahead ${
          input.summary === undefined ? `(${input.request.kind})` : `with ${input.summary}`
        }? ${
          windows.length > 0
            ? "Answer Yes, Yes for a while (your writes here stop asking until it ends), or No"
            : "Answer Yes or No"
        }; no answer in 10 minutes is No.`,
        onBehalfOf: input.asker.displayName,
      });
    },
    (effect) => effect.pipe(Effect.mapError(channelError("askApproval"))),
  );

  const writeWindowChanged: NonNullable<BotChannel["writeWindowChanged"]> = Effect.fn(
    "TeamRelayBots.writeWindowChanged",
  )(
    function* (change) {
      const { grant } = change;
      const row = yield* conversationOf(grant.threadId);
      if (row.bot_thread_group_id === null) return;
      const session = yield* sessionFor(grant.botId);
      const pubkeys = yield* askerPubkeys(grant.personId);
      yield* publishChat(session, {
        tags: [
          ...conversationTags(row),
          [
            WRITE_WINDOW_TAG,
            row.bot_thread_group_id,
            grant.id,
            change._tag === "ended" ? "ended" : String(Math.floor(grant.expiresAtMillis / 1000)),
          ],
          ...pubkeys.map((pubkey) => ["p", pubkey]),
        ],
        text:
          change._tag === "opened"
            ? `${grant.displayName}, I'll make your writes here without asking ${windowLength(grant)}. You can end that any time.`
            : `${grant.displayName}, your write window has ended. I'll ask before each write again.`,
        onBehalfOf: grant.displayName,
      });
    },
    (effect) => effect.pipe(Effect.mapError(channelError("writeWindow"))),
  );

  const postToGroup = Effect.fn("TeamRelayBots.postToGroup")(
    function* (input: {
      readonly botId: string;
      readonly groupId: string;
      readonly text: string;
      readonly hops: number;
    }) {
      const session = yield* sessionFor(input.botId as BotId);
      // A routine speaks for the bot itself: no one asked.
      yield* publishChat(session, {
        tags: [
          ["h", input.groupId],
          ["t3_hops", String(input.hops)],
        ],
        text: input.text,
        onBehalfOf: undefined,
      });
    },
    Effect.mapError((cause) =>
      isTeamRelayError(cause)
        ? cause
        : new TeamRelayError({ reason: "failed", detail: "The bot could not post." }),
    ),
  );

  const linkToThread: BotChannel["linkToThread"] = (threadId) =>
    hostPubkey === null
      ? "/team-relay"
      : `/team-relay?c=${encodeURIComponent(
          teamRelayConversationKey({
            _tag: "group",
            groupId: TeamRelayHost.threadGroupId(hostPubkey, threadId),
          }),
        )}`;

  const botChanged: NonNullable<BotChannel["botChanged"]> = (change) => {
    const botId = change._tag === "saved" ? change.bot.id : change.id;
    if (change._tag === "saved") bots.set(change.bot.id, change.bot);
    else bots.delete(change.id);
    return reconcile(change._tag === "saved" ? change.bot : undefined, botId).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("team relay: a bot change did not reach the relay", { cause }),
      ),
    );
  };

  const botThreadHandler: TeamRelayHost.BotThreadHandler = {
    state: (threadId) =>
      threadRow(threadId).pipe(
        Effect.map((row) =>
          row === undefined
            ? undefined
            : bots.get(row.bot_id as BotId)?.enabled === true
              ? ("live" as const)
              : ("stopped" as const),
        ),
        Effect.orElseSucceed(() => undefined),
      ),
    endWriteWindow: Effect.fn("TeamRelayBots.endWriteWindow")(
      function* (input) {
        const row = yield* threadRow(input.threadId);
        const person = yield* resolveKey(input.sender);
        if (waker === null || row === undefined || person === undefined)
          return { outcome: "refused" as const, reason: "only the person it's for can end it" };
        return yield* waker
          .endWriteGrant({
            botId: row.bot_id as BotId,
            grantId: input.grantId,
            asker: {
              channel: TEAM_RELAY_BOT_CHANNEL,
              id: person.personId,
              displayName: person.displayName.trim() || "Team Relay user",
            },
          })
          .pipe(
            Effect.as({ outcome: "done" as const }),
            Effect.catch((error) =>
              Effect.succeed({ outcome: "refused" as const, reason: error.message }),
            ),
          );
      },
      (effect) =>
        effect.pipe(
          Effect.orElseSucceed(() => ({
            outcome: "refused" as const,
            reason: "the window couldn't be ended",
          })),
        ),
    ),
    answer: Effect.fn("TeamRelayBots.answer")(
      function* (input) {
        const bots_ = waker;
        const row = yield* threadRow(input.threadId);
        if (bots_ === null || row === undefined)
          return { outcome: "refused" as const, reason: "this bot isn't running here" };
        const person = yield* resolveKey(input.sender);
        if (person === undefined)
          return { outcome: "refused" as const, reason: "only the person who asked can answer" };
        return yield* bots_
          .answerApproval({
            threadId: input.threadId,
            requestId: RuntimeRequestId.make(input.requestId),
            asker: {
              channel: TEAM_RELAY_BOT_CHANNEL,
              id: person.personId,
              displayName: person.displayName.trim() || "Team Relay user",
            },
            decision: input.decision,
            ...(input.writeWindow === undefined ? {} : { writeWindow: input.writeWindow }),
          })
          .pipe(
            Effect.as({ outcome: "done" as const }),
            Effect.catch((error) =>
              Effect.succeed({ outcome: "refused" as const, reason: error.message }),
            ),
          );
      },
      (effect) =>
        effect.pipe(
          Effect.orElseSucceed(() => ({
            outcome: "refused" as const,
            reason: "the answer couldn't be checked",
          })),
        ),
    ),
  };

  const start = Effect.fn("TeamRelayBots.start")(function* (bots_: BotWaker) {
    waker = bots_;
    yield* host.setBotThreads(botThreadHandler);
    yield* reconcileAll.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("team relay: bots failed to start", { cause }),
      ),
      Effect.repeat(Schedule.spaced(RECONCILE_EVERY)),
      Effect.forkIn(layerScope),
    );
  });

  return TeamRelayBots.of({
    channel: {
      id: TEAM_RELAY_BOT_CHANNEL,
      reply,
      askApproval,
      writeWindowChanged,
      linkToThread,
      botChanged,
    },
    start,
    postToGroup,
    reconcile: reconcileAll.pipe(
      Effect.catchCause((cause) => Effect.logWarning("team relay: bots failed to sync", { cause })),
    ),
  });
});

export const layer = Layer.effect(TeamRelayBots, make);
