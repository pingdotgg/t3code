import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import { BotError, BOT_T3_CHANNEL, type Bot } from "@t3tools/contracts/bots";
import {
  BotId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import {
  teamRelayConversationKey,
  teamRelayForwardComment,
  type TeamRelayChatEvent,
} from "@t3tools/contracts/teamRelayChat";
import {
  type OrchestrationV2ServerCommand,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts/orchestrationV2";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import type { BotWakeInput } from "../bots/BotService.ts";
import { resolveBotTurnIdentity } from "../orchestration-v2/BotTurnIdentity.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  asNostrEvent,
  decideThreadAction,
  giftWrapDm,
  hasValidSignature,
  KIND,
  nip44ConversationKey,
  nip44Decrypt,
  READ_CURSORS_D_TAG,
  publicKeyOf,
  signEvent,
  tagValue,
  tagValues,
  unwrapGiftWrap,
  type NostrEvent,
} from "./nostr.ts";
import { isPersonalSlackThreadOrAncestor, markPersonalSlackThread } from "./personalSlackTaint.ts";
import { presenceDraft, receiptDraft, statusDraft, typingDraft } from "./presence.ts";
import { openRelayConnection } from "./relayConnection.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TeamRelay from "./TeamRelay.ts";
import * as TeamRelayBots from "./TeamRelayBots.ts";
import { verifyWakeProof, WAKE_MAX_AGE_SECONDS, WAKE_MAX_FUTURE_SECONDS } from "./wakeProof.ts";
import * as TeamRelayChat from "./TeamRelayChat.ts";
import * as TeamRelayHost from "./TeamRelayHost.ts";
import * as TeamRelayThreadInvites from "./TeamRelayThreadInvites.ts";
import { inviteMetaFor, inviteThreadIdFor, parseInvite, redeemTags } from "./threadInvites.ts";
import * as BotThreads from "../bots/BotThreads.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PersonalSlackHandlers from "../mcp/toolkits/personalSlack/handlers.ts";
import { PersonalSlackToolkit } from "../mcp/toolkits/personalSlack/tools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as TeamRelaySocket from "./TeamRelaySocket.ts";

const RELAY_URL = "wss://relay.example.test/";
const NOW = 1_765_000_000;
const RELAY_KEY = new Uint8Array(32).fill(9);
const ALICE_KEY = new Uint8Array(32).fill(1);
const BOB_KEY = new Uint8Array(32).fill(2);
const HOST_KEY = new Uint8Array(32).fill(5);
const ALICE = publicKeyOf(ALICE_KEY);
const BOB = publicKeyOf(BOB_KEY);
const HOST = publicKeyOf(HOST_KEY);
const ALICE_LAPTOP_KEY = new Uint8Array(32).fill(3);
const BOB_LAPTOP_KEY = new Uint8Array(32).fill(4);
const ALICE_LAPTOP = publicKeyOf(ALICE_LAPTOP_KEY);
const BOB_LAPTOP = publicKeyOf(BOB_LAPTOP_KEY);
const CAROL_KEY = new Uint8Array(32).fill(6);
const CAROL = publicKeyOf(CAROL_KEY);

type Level = "view" | "comment" | "suggest" | "prompt" | "full";

interface Person {
  readonly id: string;
  readonly name: string;
  confidential: boolean;
  email?: string;
  orgRole?: string;
}

interface Channel {
  name?: string;
  about?: string;
  readonly kind: "public" | "private" | "dm" | "t3_thread";
  /** Person ids, and bot pubkeys for bots in it. */
  readonly members: Set<string>;
  readonly owner?: string;
  readonly host?: string;
  /** A bot thread's bot. */
  readonly bot?: string;
}

interface FakeBot {
  readonly name: string;
  readonly ownerId: string;
  readonly kind: "personal" | "team";
  readonly host: string;
  state: "pending" | "live" | "disabled";
}

interface Conn {
  readonly challenge: string;
  pubkey: string | null;
  readonly subs: Map<string, ReadonlyArray<Record<string, unknown>>>;
  readonly out: Queue.Queue<ReadonlyArray<unknown>, TeamRelayError>;
}

/**
 * A relay with team-relay's rules for what these tests touch: NIP-42 sign-in by a person's or a
 * host's key, channel and DM membership, gift wraps for the recipient only and only with
 * confidential mode, thread channels readable by the owner, host and grantees, and relay-signed
 * grants. With `checkLevels: false` it forwards every thread action, as a compromised relay would.
 */
const makeFakeRelay = Effect.fn("test.makeFakeRelay")(function* (options: {
  readonly checkLevels: boolean;
  /** Alice and Bob each have a second key, a laptop. */
  readonly laptops?: boolean;
  readonly appData?: boolean;
  readonly unscopedSearch?: boolean;
  /** A third person, Carol. */
  readonly carol?: boolean;
  /** Accepts presence and typing (relayed, never stored), read receipts and statuses (stored). */
  readonly presence?: boolean;
  /** A relay from before `teamrelay.listcontacts`: unknown method. */
  readonly noContacts?: boolean;
  /** `teamrelay.listbots` as an Admin gets it: every bot, whoever owns it. */
  readonly adminSeesAllBots?: boolean;
}) {
  const alice: Person = { id: "p-alice", name: "Alice", confidential: false };
  const bob: Person = { id: "p-bob", name: "Bob", confidential: false };
  const people = new Map<string, Person>([
    [ALICE, alice],
    [BOB, bob],
    ...(options.laptops
      ? ([
          [ALICE_LAPTOP, alice],
          [BOB_LAPTOP, bob],
        ] as const)
      : []),
    ...(options.carol
      ? ([[CAROL, { id: "p-carol", name: "Carol", confidential: false }]] as const)
      : []),
  ]);
  const hosts = new Map<string, string>();
  /** Bot keys, as `teamrelay.registerbot` made them; `live` ones sign in. */
  const bots = new Map<string, FakeBot>();
  const isLiveBot = (pubkey: string | undefined) =>
    pubkey !== undefined && bots.get(pubkey)?.state === "live";
  /** A channel member id for a key: its person's id, or a bot's own key. */
  const memberIdOf = (pubkey: string) => (bots.has(pubkey) ? pubkey : personOf(pubkey)?.id);
  const channels = new Map<string, Channel>();
  const shares = new Map<string, Map<string, Level>>();
  /** The thread argument of each `teamrelay.sharetargets` call ([] for a new thread). */
  const shareTargetCalls: Array<ReadonlyArray<unknown>> = [];
  /** Signaled on every `teamrelay.whoami` attempt (`personId` or `"unsigned"`). */
  const whoamiAttempts = yield* Queue.unbounded<string>();
  const events: Array<NostrEvent> = [];
  /** Ephemeral events relayed, never stored, and kinds refused as unknown. */
  const relayed: Array<NostrEvent> = [];
  const refusedKinds: Array<number> = [];
  const hidden = new Set<string>();
  /** Blossom blobs by sha256, with the groups each was uploaded for; a get needs one of them. */
  const blobs = new Map<string, { bytes: Uint8Array; mime: string; groups: Set<string> }>();
  let onShareThread: (() => Effect.Effect<void>) | undefined;
  let failUnshareThread = false;
  const setOnShareThread = (hook: (() => Effect.Effect<void>) | undefined) => {
    onShareThread = hook;
  };
  const setFailUnshareThread = (fail: boolean) => {
    failUnshareThread = fail;
  };
  const conns = new Set<Conn>();
  const stored = yield* Queue.unbounded<NostrEvent>();
  const personOf = (pubkey: string) => people.get(pubkey);
  const keysOf = (personId: string) =>
    bots.has(personId)
      ? [personId]
      : [...people].filter(([, p]) => p.id === personId).map(([k]) => k);

  const canRead = (pubkey: string, event: NostrEvent) => {
    if (
      event.kind === KIND.profile ||
      event.kind === KIND.presence ||
      event.kind === KIND.userStatus
    )
      return true;
    if (event.kind === KIND.appData) return event.pubkey === pubkey;
    if (bots.has(pubkey)) {
      const channel = channels.get(tagValue(event, "h") ?? "");
      return (
        isLiveBot(pubkey) && channel?.kind !== "t3_thread" && channel?.members.has(pubkey) === true
      );
    }
    if (event.kind === KIND.giftWrap) return tagValue(event, "p") === pubkey;
    const channel = channels.get(tagValue(event, "h") ?? "");
    if (!channel) return false;
    if (channel.kind === "t3_thread") {
      if (channel.host === pubkey) return true;
      const person = personOf(pubkey);
      return (
        person !== undefined &&
        (channel.owner === person.id || shares.get(tagValue(event, "h")!)?.has(person.id) === true)
      );
    }
    const person = personOf(pubkey);
    return person !== undefined && (channel.members.has(person.id) || channel.kind === "public");
  };

  const matches = (filter: Record<string, unknown>, event: NostrEvent) => {
    if (
      typeof filter.search === "string" &&
      !filter.search
        .toLowerCase()
        .split(/\s+/)
        .every((word) => event.content.toLowerCase().includes(word))
    )
      return false;
    if (Array.isArray(filter.kinds) && !filter.kinds.includes(event.kind)) return false;
    if (Array.isArray(filter.ids) && !filter.ids.includes(event.id)) return false;
    if (Array.isArray(filter.authors) && !filter.authors.includes(event.pubkey)) return false;
    if (typeof filter.since === "number" && event.created_at < filter.since) return false;
    if (typeof filter.until === "number" && event.created_at > filter.until) return false;
    for (const [name, values] of Object.entries(filter)) {
      if (!name.startsWith("#") || !Array.isArray(values)) continue;
      if (!tagValues(event, name.slice(1)).some((v) => values.includes(v))) return false;
    }
    return true;
  };

  const send = (conn: Conn, message: ReadonlyArray<unknown>) => Queue.offer(conn.out, message);

  const store = (event: NostrEvent) =>
    Effect.gen(function* () {
      events.push(event);
      yield* Queue.offer(stored, event);
      for (const conn of conns) {
        if (!conn.pubkey || !canRead(conn.pubkey, event)) continue;
        for (const [id, filters] of conn.subs)
          if (filters.some((f) => matches(f, event))) yield* send(conn, ["EVENT", id, event]);
      }
    });

  /** Fans an ephemeral event out without keeping it, as NIP-01 says. */
  const relay = (event: NostrEvent) =>
    Effect.gen(function* () {
      relayed.push(event);
      for (const conn of conns) {
        if (!conn.pubkey || !canRead(conn.pubkey, event)) continue;
        for (const [id, filters] of conn.subs)
          if (filters.some((f) => matches(f, event))) yield* send(conn, ["EVENT", id, event]);
      }
    });

  let stateClock = NOW;
  const relaySigned = (draft: { kind: number; tags: string[][] }) =>
    signEvent(RELAY_KEY, { ...draft, created_at: stateClock++, content: "" });

  const publishState = (groupId: string) =>
    Effect.gen(function* () {
      const channel = channels.get(groupId)!;
      yield* store(
        relaySigned({
          kind: KIND.groupMetadata,
          tags: [
            ["d", groupId],
            ["name", channel.name ?? groupId],
            ["about", channel.about ?? ""],
            [channel.kind === "public" ? "public" : "private"],
            ...(channel.kind === "dm" ? [["dm"]] : []),
            ["h", groupId],
          ],
        }),
      );
      yield* store(
        relaySigned({
          kind: KIND.groupMembers,
          tags: [
            ["d", groupId],
            ...[...channel.members].flatMap((id) => keysOf(id).map((k) => ["p", k])),
            ...[...channel.members]
              .map(keysOf)
              .filter((keys) => keys.length > 1)
              .map((keys) => ["keys", ...keys]),
            ["h", groupId],
          ],
        }),
      );
    });

  let grantClock = NOW;
  // The relay stamps each grant when it issues it, so a revocation is always the newest.
  const grant = (groupId: string, pubkey: string, level: Level | null, owner = false) =>
    store(
      signEvent(RELAY_KEY, {
        created_at: ++grantClock,
        content: "",
        kind: KIND.threadGrant,
        tags: [
          ["d", `${groupId}:${pubkey}`],
          ["h", groupId],
          ["p", pubkey],
          level === null ? ["revoked"] : ["level", level],
          ["expiration", String(NOW + 86_400)],
          ...(owner ? [["owner"]] : []),
        ],
      }),
    );

  const ingest = (conn: Conn, event: NostrEvent): Effect.Effect<string | null> =>
    Effect.gen(function* () {
      const host = hosts.get(conn.pubkey!);
      if (event.kind === KIND.giftWrap) {
        if (host) return "restricted: a T3 host can't send confidential DMs";
        if (!personOf(conn.pubkey!)!.confidential)
          return "restricted: confidential mode is off for you";
        yield* store(event);
        return null;
      }
      if (event.pubkey !== conn.pubkey)
        return "restricted: publish only as the key you authenticated with";
      const groupId = tagValue(event, "h");
      if (
        event.kind === KIND.presence ||
        event.kind === KIND.typing ||
        event.kind === KIND.readReceipt ||
        event.kind === KIND.userStatus
      ) {
        if (!options.presence) {
          refusedKinds.push(event.kind);
          return `restricted: kind ${event.kind} is not accepted`;
        }
        if (event.kind === KIND.userStatus) {
          yield* store(event);
          return null;
        }
        if (event.kind === KIND.presence) {
          yield* relay(event);
          return null;
        }
        const channel = channels.get(groupId ?? "");
        const person = personOf(conn.pubkey!);
        if (!channel || !person || !channel.members.has(person.id))
          return "invalid: no such channel";
        if (event.kind === KIND.typing) yield* relay(event);
        else yield* store(event);
        return null;
      }
      if (event.kind === KIND.appData) {
        if (!options.appData || host || groupId || tagValue(event, "d") !== READ_CURSORS_D_TAG)
          return "invalid: events need an h tag naming the channel";
        yield* store(event);
        return null;
      }
      if (host) {
        if (event.kind === KIND.groupCreate && event.tags.some((t) => t[0] === "t3_thread")) {
          const bot = tagValues(event, "bot");
          if (
            bot.length > 1 ||
            (bot.length === 1 &&
              (!isLiveBot(bot[0]) ||
                bots.get(bot[0]!)!.ownerId !== host ||
                bots.get(bot[0]!)!.host !== conn.pubkey))
          )
            return "restricted: a bot thread is only for a live bot of its owner on this host";
          const name = tagValue(event, "name");
          channels.set(groupId!, {
            kind: "t3_thread",
            ...(name === undefined ? {} : { name }),
            members: new Set([host]),
            owner: host,
            host: conn.pubkey!,
            ...(bot[0] === undefined ? {} : { bot: bot[0] }),
          });
          yield* store(event);
          yield* publishState(groupId!);
          for (const k of keysOf(host)) yield* grant(groupId!, k, "full", true);
          return null;
        }
        const channel = channels.get(groupId ?? "");
        if (event.kind === KIND.threadActivity && channel?.host === conn.pubkey) {
          yield* store(event);
          return null;
        }
        return "restricted: a T3 host posts only shared-thread activity";
      }
      const saysBot = event.kind === KIND.profile && /"bot":\s*true/.test(event.content);
      if (bots.has(conn.pubkey!)) {
        if (event.kind === KIND.profile) {
          if (!saysBot) return 'invalid: a bot\'s profile must say "bot": true';
          yield* store(event);
          return null;
        }
        const channel = channels.get(groupId ?? "");
        if (event.kind !== KIND.chat || !channel?.members.has(conn.pubkey!))
          return "restricted: a bot posts only in its DMs and channels";
        const outsider = tagValues(event, "p").find(
          (p) => !channel.members.has(memberIdOf(p) ?? ""),
        );
        if (outsider) return "invalid: a mention must name a member of the channel";
        yield* store(event);
        return null;
      }
      const me = personOf(conn.pubkey!)!;
      if (event.kind === KIND.profile) {
        if (saysBot) return "invalid: a person's profile can't say bot";
        yield* store(event);
        return null;
      }
      if (event.kind === KIND.groupCreate) {
        const dm = event.tags.some((t) => t[0] === "dm");
        const members = new Set([me.id, ...tagValues(event, "p").map((p) => memberIdOf(p)!)]);
        channels.set(groupId!, {
          kind: dm ? "dm" : event.tags.some((t) => t[0] === "private") ? "private" : "public",
          members,
        });
        yield* store(event);
        yield* publishState(groupId!);
        return null;
      }
      const channel = channels.get(groupId ?? "");
      if (!channel) return "invalid: no such channel";
      if (channel.kind === "t3_thread") {
        const level = channel.owner === me.id ? "full" : shares.get(groupId!)?.get(me.id);
        const forwardAnyway = !options.checkLevels && event.kind === KIND.threadAction;
        if (!level && !forwardAnyway) return "invalid: no such channel";
        if (level && event.kind === KIND.threadAction && options.checkLevels) {
          const action = tagValue(event, "action") as Parameters<typeof decideThreadAction>[1];
          if (decideThreadAction(level, action, { botThread: isLiveBot(channel.bot) }) === "deny")
            return `restricted: a ${level} share can't ${action}`;
        }
        yield* store(event);
        return null;
      }
      if (!channel.members.has(me.id)) return "restricted: join the channel to post in it";
      if (
        event.kind === KIND.chat &&
        tagValues(event, "p").some((p) => !channel.members.has(memberIdOf(p) ?? ""))
      )
        return "invalid: a mention must name a member of the channel";
      if (
        event.kind === KIND.groupPutUser ||
        event.kind === KIND.groupRemoveUser ||
        event.kind === KIND.groupEditMetadata
      ) {
        for (const key of tagValues(event, "p")) {
          const id = memberIdOf(key);
          if (!id) return "invalid: unknown key";
          if (event.kind === KIND.groupPutUser) channel.members.add(id);
          if (event.kind === KIND.groupRemoveUser) channel.members.delete(id);
        }
        channel.name = tagValue(event, "name") ?? channel.name ?? groupId!;
        channel.about = tagValue(event, "about") ?? channel.about ?? "";
        yield* publishState(groupId!);
      }
      if (event.kind === KIND.deletion)
        for (const id of tagValues(event, "e")) {
          if (
            events.some(
              (e) => e.id === id && e.pubkey === event.pubkey && tagValue(e, "h") === groupId,
            )
          )
            hidden.add(id);
        }
      yield* store(event);
      return null;
    });

  const handle = (conn: Conn, message: ReadonlyArray<unknown>) =>
    Effect.gen(function* () {
      const [type, a, ...rest] = message;
      if (type === "AUTH") {
        const event = asNostrEvent(a)!;
        const known =
          personOf(event.pubkey) !== undefined ||
          hosts.has(event.pubkey) ||
          isLiveBot(event.pubkey);
        const valid =
          hasValidSignature(event) &&
          event.kind === KIND.clientAuth &&
          tagValue(event, "challenge") === conn.challenge &&
          tagValue(event, "relay") === RELAY_URL;
        if (valid && known) conn.pubkey = event.pubkey;
        return yield* send(conn, [
          "OK",
          event.id,
          valid && known,
          valid && known ? "" : "restricted: this key isn't an active member of the org",
        ]);
      }
      if (!conn.pubkey) return;
      if (type === "REQ") {
        const filters = rest as ReadonlyArray<Record<string, unknown>>;
        conn.subs.set(a as string, filters);
        const seen = new Set<string>();
        for (const filter of filters) {
          const found = events
            .filter(
              (e) =>
                !hidden.has(e.id) &&
                matches(filter, e) &&
                (canRead(conn.pubkey!, e) ||
                  (options.unscopedSearch && filter.search !== undefined)),
            )
            .sort((x, y) => y.created_at - x.created_at)
            .slice(0, typeof filter.limit === "number" ? filter.limit : 500);
          for (const event of found) {
            if (!seen.has(event.id)) yield* send(conn, ["EVENT", a, event]);
            seen.add(event.id);
          }
        }
        return yield* send(conn, ["EOSE", a]);
      }
      if (type === "CLOSE") {
        conn.subs.delete(a as string);
        return;
      }
      if (type === "EVENT") {
        const event = asNostrEvent(a)!;
        const refusal = hasValidSignature(event)
          ? yield* ingest(conn, event)
          : "invalid: bad signature";
        return yield* send(conn, ["OK", event.id, refusal === null, refusal ?? ""]);
      }
    });

  let counter = 0;
  const socket = Layer.succeed(TeamRelaySocket.TeamRelaySocket, {
    open: (url) =>
      Effect.gen(function* () {
        expect(url).toBe(RELAY_URL);
        const conn: Conn = {
          challenge: `challenge-${++counter}`,
          pubkey: null,
          subs: new Map(),
          out: yield* Queue.unbounded<ReadonlyArray<unknown>, TeamRelayError>(),
        };
        conns.add(conn);
        yield* Effect.addFinalizer(() => Effect.sync(() => conns.delete(conn)));
        yield* send(conn, ["AUTH", conn.challenge]);
        return {
          send: (message: ReadonlyArray<unknown>) => handle(conn, message),
          receive: Queue.take(conn.out),
        };
      }),
  });

  /** NIP-86 and NIP-11 over HTTP; the caller is the NIP-98 event's key. */
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const reply = (body: unknown, status = 200) =>
          HttpClientResponse.fromWeb(request, Response.json(body, { status }));
        const path = new URL(request.url).pathname;
        if (path === "/upload" || /^\/[0-9a-f]{64}$/.test(path)) {
          const blossom = JSON.parse(
            Buffer.from(
              (request.headers["authorization"] ?? "").replace(/^Nostr /, ""),
              "base64",
            ).toString(),
          ) as NostrEvent;
          const person = personOf(blossom.pubkey);
          const readable = (groupId: string) => {
            const channel = channels.get(groupId);
            return (
              person !== undefined &&
              channel !== undefined &&
              (channel.members.has(person.id) || channel.kind === "public")
            );
          };
          if (path === "/upload") {
            const groupId = tagValue(blossom, "h") ?? "";
            if (!person || !channels.get(groupId)?.members.has(person.id))
              return reply({ error: "not a member" }, 403);
            const bytes = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
            const sha = tagValue(blossom, "x")!;
            const blob = blobs.get(sha) ?? {
              bytes,
              mime: "application/octet-stream",
              groups: new Set(),
            };
            blob.groups.add(groupId);
            blobs.set(sha, blob);
            return reply({ sha256: sha, size: bytes.length, url: `https://blossom.test/${sha}` });
          }
          const blob = blobs.get(path.slice(1));
          if (!blob || ![...blob.groups].some(readable)) return reply({ error: "not found" }, 404);
          return HttpClientResponse.fromWeb(
            request,
            new Response(blob.bytes, { headers: { "content-type": blob.mime } }),
          );
        }
        if (request.method === "GET") return reply({ pubkey: publicKeyOf(RELAY_KEY) });
        const auth = JSON.parse(
          Buffer.from(
            (request.headers["authorization"] ?? "").replace(/^Nostr /, ""),
            "base64",
          ).toString(),
        );
        const caller = personOf(auth.pubkey);
        const body =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "{}";
        const { method, params } = JSON.parse(body) as { method: string; params: Array<unknown> };
        if (!caller && (isLiveBot(auth.pubkey) || hosts.has(auth.pubkey))) {
          if (method !== "teamrelay.resolvekey") return reply({ error: "not for this key" }, 403);
          const person = personOf(params[0] as string);
          // A bot resolves only keys it can see: its owner, or members of its channels and DMs.
          const bot = bots.get(auth.pubkey);
          const visible =
            bot === undefined ||
            (bot.kind === "personal"
              ? person?.id === bot.ownerId
              : [...channels.values()].some(
                  (c) =>
                    c.members.has(auth.pubkey) && person !== undefined && c.members.has(person.id),
                ));
          if (!person || !visible) return reply({ error: "no such person" }, 404);
          return reply({
            result: {
              personId: person.id,
              displayName: person.name,
              email: person.email,
              ...(person.orgRole === undefined ? {} : { orgRole: person.orgRole }),
              pubkeys: keysOf(person.id),
            },
          });
        }
        if (!caller) {
          if (method === "teamrelay.whoami") yield* Queue.offer(whoamiAttempts, "unsigned");
          return reply({ error: "unknown key" }, 403);
        }
        switch (method) {
          case "teamrelay.whoami":
            yield* Queue.offer(whoamiAttempts, caller.id);
            return reply({
              result: {
                personId: caller.id,
                email: "x@x.test",
                displayName: caller.name,
                orgRole: "member",
              },
            });
          case "teamrelay.mypermissions":
            return reply({
              result: {
                confidentialMode: caller.confidential,
                complianceOfficer: false,
                complianceSession: null,
                invite: { member: "request", guest: "deny" },
              },
            });
          case "teamrelay.listhosts":
            return reply({
              result: [...hosts]
                .filter(([, owner]) => owner === caller.id)
                .map(([pubkey]) => ({ pubkey })),
            });
          case "teamrelay.registerhost": {
            const proof = asNostrEvent(params[2])!;
            if (
              !hasValidSignature(proof) ||
              proof.pubkey !== params[0] ||
              tagValue(proof, "t3_host") !== caller.id
            )
              return reply({ error: "bad proof" }, 400);
            hosts.set(params[0] as string, caller.id);
            return reply({ result: { pubkey: params[0], registered: true } });
          }
          case "teamrelay.listbots":
            return reply({
              result: [...bots].flatMap(([pubkey, bot]) =>
                options.adminSeesAllBots === true ||
                bot.ownerId === caller.id ||
                (bot.kind === "team" && bot.state === "live")
                  ? [
                      {
                        pubkey,
                        id: pubkey,
                        name: bot.name,
                        kind: bot.kind,
                        ownerId: bot.ownerId,
                        host: bot.host,
                        registeredAt: "now",
                        approvedAt: bot.state === "live" ? "now" : null,
                        approvedBy: null,
                        disabledAt: bot.state === "disabled" ? "now" : null,
                        disabledBy: null,
                      },
                    ]
                  : [],
              ),
            });
          case "teamrelay.registerbot": {
            const [pubkey, name, kind, rawProof, hostKey] = params as [
              string,
              string,
              "personal" | "team",
              unknown,
              string,
            ];
            const proof = asNostrEvent(rawProof);
            if (
              !proof ||
              !hasValidSignature(proof) ||
              proof.kind !== KIND.httpAuth ||
              proof.pubkey !== pubkey ||
              tagValue(proof, "t3_bot") !== caller.id
            )
              return reply({ error: "bad proof" }, 400);
            if (hosts.get(hostKey) !== caller.id) return reply({ error: "not your host" }, 403);
            if (bots.has(pubkey)) return reply({ result: { pubkey, registered: false } });
            bots.set(pubkey, {
              name,
              ownerId: caller.id,
              kind,
              host: hostKey,
              state: kind === "team" ? "pending" : "live",
            });
            return reply({
              result: { pubkey, registered: true, kind, host: hostKey, pending: kind === "team" },
            });
          }
          case "teamrelay.disablebot":
          case "teamrelay.enablebot": {
            const bot = bots.get(params[0] as string);
            if (!bot || bot.ownerId !== caller.id) return reply({ error: "not your bot" }, 403);
            bot.state = method === "teamrelay.disablebot" ? "disabled" : "live";
            // Cut off at once: the relay drops the bot's connections.
            if (bot.state === "disabled")
              for (const conn of conns)
                if (conn.pubkey === params[0])
                  yield* Queue.fail(
                    conn.out,
                    new TeamRelayError({ reason: "unreachable", detail: "disabled" }),
                  );
            return reply({ result: { [bot.state]: true } });
          }
          case "teamrelay.sharethread": {
            const [thread, , subjectId, level] = params as [string, string, string, Level];
            const forThread = shares.get(thread) ?? new Map<string, Level>();
            forThread.set(subjectId, level);
            shares.set(thread, forThread);
            yield* Effect.forEach(keysOf(subjectId), (k) => grant(thread, k, level));
            if (onShareThread) {
              const hook = onShareThread;
              onShareThread = undefined;
              yield* hook();
            }
            return reply({ result: { changed: true, level } });
          }
          case "teamrelay.unsharethread": {
            if (failUnshareThread) {
              return reply({ error: "relay unavailable" }, 503);
            }
            const [thread, , subjectId] = params as [string, string, string];
            shares.get(thread)?.delete(subjectId);
            yield* Effect.forEach(keysOf(subjectId), (k) => grant(thread, k, null));
            return reply({ result: { revoked: true } });
          }
          case "teamrelay.sharetargets": {
            shareTargetCalls.push(params);
            return reply({
              result: {
                people: [
                  { id: "p-bob", email: "bob@x.test", displayName: "Bob", orgRole: "member" },
                  ...([...people.values()].some((person) => person.id === "p-ext-guest")
                    ? [
                        {
                          id: "p-ext-guest",
                          email: "guest@x.test",
                          displayName: "Taylor Guest",
                          orgRole: "single_channel_guest",
                        },
                      ]
                    : []),
                ],
                groups: [{ id: "g-1", name: "Design" }],
                channels: [{ id: "c-1", groupId: "launch", name: "", kind: "public" }],
                caps: {
                  super_admin: "full",
                  admin: "full",
                  member: "prompt",
                  multi_channel_guest: "comment",
                  single_channel_guest: "view",
                },
              },
            });
          }
          case "teamrelay.listthreadshares": {
            const forThread = shares.get(params[0] as string);
            if (!channels.has(params[0] as string)) return reply({ error: "no such thread" }, 404);
            return reply({
              result: {
                shares: [...(forThread ?? [])].map(([subjectId, level]) => ({
                  subjectType: "person",
                  subjectId,
                  level,
                })),
                people: [...(forThread ?? [])].map(([personId, level]) => ({ personId, level })),
              },
            });
          }
          case "teamrelay.listcontacts": {
            if (options.noContacts) return reply({ error: `unknown method ${method}` }, 400);
            const guest = caller.orgRole?.endsWith("_guest") === true;
            const shares = (id: string) =>
              [...channels.values()].some(
                (c) => c.kind !== "t3_thread" && c.members.has(id) && c.members.has(caller.id),
              );
            const byId = new Map([...people.values()].map((p) => [p.id, p] as const));
            return reply({
              result: [...byId.values()]
                .filter((p) => !guest || p.id === caller.id || shares(p.id))
                .map((p) => ({
                  id: p.id,
                  displayName: p.name,
                  orgRole: p.orgRole ?? "member",
                  pubkeys: keysOf(p.id),
                })),
            });
          }
          case "teamrelay.listpeople": {
            if (caller.orgRole !== "admin") return reply({ error: "admins only" }, 403);
            const byId = new Map([...people.values()].map((p) => [p.id, p] as const));
            return reply({
              result: [...byId.values()].map((p) => ({
                id: p.id,
                email: p.email ?? `${p.id}@x.test`,
                displayName: p.name,
                orgRole: p.orgRole ?? "member",
                status: "active",
                guestExpiresAt: null,
                keys: keysOf(p.id).map((pubkey) => ({
                  pubkey,
                  addedAt: "2026-01-01T00:00:00Z",
                  revokedAt: null,
                })),
              })),
            });
          }
          default:
            return reply({ error: "admins only" }, 403);
        }
      }),
    ),
  );

  /** The next stored event that passes `test`. */
  const next = (test: (event: NostrEvent) => boolean): Effect.Effect<NostrEvent> =>
    Queue.take(stored).pipe(Effect.filterOrElse(test, () => next(test)));

  /** Someone who may add members there adds a bot (kind 9000), or an Admin approves one. */
  const addMember = (groupId: string, memberId: string) =>
    Effect.gen(function* () {
      channels.get(groupId)!.members.add(memberId);
      yield* publishState(groupId);
    });
  const approveBot = (pubkey: string) => {
    bots.get(pubkey)!.state = "live";
  };

  /** Drops a key's connections, as a relay restart or a network change would. */
  const drop = (pubkey: string) =>
    Effect.forEach(
      [...conns].filter((conn) => conn.pubkey === pubkey),
      (conn) =>
        Queue.fail(conn.out, new TeamRelayError({ reason: "unreachable", detail: "dropped" })).pipe(
          Effect.andThen(Effect.sync(() => conns.delete(conn))),
        ),
      { discard: true },
    );

  return {
    people,
    events,
    blobs,
    relayed,
    refusedKinds,
    socket,
    http,
    next,
    shareTargetCalls,
    whoamiAttempts,
    bots,
    hosts,
    addMember,
    approveBot,
    drop,
    /** Someone else shares their thread, as `teamrelay.sharethread` from their server would. */
    shareThread: (groupId: string, personId: string, level: Level | null, at = 0) =>
      Effect.gen(function* () {
        grantClock = Math.max(grantClock, at);
        const forThread = shares.get(groupId) ?? new Map<string, Level>();
        // The relay sends grants before it re-reads who may see them, so a connected newcomer
        // misses their first one, and someone removed still hears of it.
        yield* Effect.forEach(keysOf(personId), (key) => grant(groupId, key, level));
        if (level === null) forThread.delete(personId);
        else forThread.set(personId, level);
        shares.set(groupId, forThread);
      }),
    setOnShareThread,
    setFailUnshareThread,
    /** Open shares by thread, then person id. */
    shares,
  };
});

type FakeRelay = Effect.Success<ReturnType<typeof makeFakeRelay>>;

/** Server settings the chat reads on each use, changed by tests between steps. */
const chatSettings = { messagingReadReceipts: true, messagingDoNotDisturb: false };

const makeLayer = (
  fake: FakeRelay,
  orchestrator: Partial<Orchestrator.OrchestratorV2["Service"]> = {},
) => {
  const secrets = new Map<string, Uint8Array>([
    ["team-relay-nostr-key", ALICE_KEY],
    ["team-relay-host-key", HOST_KEY],
  ]);
  const base = Layer.mergeAll(
    fake.http,
    Layer.mock(ServerSettingsService)({
      getSettings: Effect.sync(() => ({
        ...DEFAULT_SERVER_SETTINGS,
        ...chatSettings,
        teamRelayUrl: RELAY_URL,
      })),
    }),
    Layer.mock(ServerSecretStore.ServerSecretStore)({
      get: (name) => Effect.succeed(Option.fromNullishOr(secrets.get(name))),
      set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
      getOrCreateRandom: (name) =>
        Effect.sync(() => {
          if (!secrets.has(name)) secrets.set(name, new Uint8Array(32).fill(20 + secrets.size));
          return secrets.get(name)!;
        }),
      remove: (name) => Effect.sync(() => void secrets.delete(name)),
    }),
  );
  return TeamRelayBots.layer.pipe(
    Layer.provideMerge(
      TeamRelayThreadInvites.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(TeamRelayChat.layer, TeamRelayHost.layer)),
      ),
    ),
    Layer.provide(fake.socket),
    Layer.provide(Layer.mock(Orchestrator.OrchestratorV2)(orchestrator)),
    Layer.provideMerge(TeamRelay.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(base),
  );
};

/** Bob's own client (or another key's), straight on the relay. */
const bobConnection = (fake: FakeRelay, secretKey: Uint8Array = BOB_KEY) =>
  Effect.gen(function* () {
    const sockets = yield* TeamRelaySocket.TeamRelaySocket;
    const wire = yield* sockets.open(RELAY_URL);
    return yield* openRelayConnection(wire, RELAY_URL, secretKey);
  }).pipe(Effect.provide(fake.socket));

const withRelay = <A, E>(
  options: Parameters<typeof makeFakeRelay>[0],
  body: (
    fake: FakeRelay,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>> | Scope.Scope>,
  orchestrator: Partial<Orchestrator.OrchestratorV2["Service"]> = {},
) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeRelay(options);
    Object.assign(chatSettings, { messagingReadReceipts: true, messagingDoNotDisturb: false });
    yield* TestClock.setTime(NOW * 1000);
    return yield* body(fake).pipe(Effect.scoped, Effect.provide(makeLayer(fake, orchestrator)));
  });

describe("TeamRelayChat", () => {
  it.effect(
    "signs in with NIP-42 as this server's key and refuses a key the relay doesn't know",
    () => {
      return withRelay({ checkLevels: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const overview = yield* chat.overview;
          expect(overview.me).toBe(ALICE);
          // The server published Alice's display name so others can show it.
          expect(
            fake.events.find((e) => e.kind === KIND.profile && e.pubkey === ALICE)?.content,
          ).toContain("Alice");
          const stranger = yield* Effect.flip(
            Effect.gen(function* () {
              const sockets = yield* TeamRelaySocket.TeamRelaySocket;
              return yield* openRelayConnection(
                yield* sockets.open(RELAY_URL),
                RELAY_URL,
                new Uint8Array(32).fill(7),
              );
            }).pipe(Effect.provide(fake.socket)),
          );
          expect(stranger).toMatchObject({
            reason: "refused",
            detail: "this key isn't an active member of the org",
          });
        }),
      );
    },
  );

  it.effect("creates a channel, posts, edits, deletes and pages history, with live updates", () => {
    return withRelay({ checkLevels: true }, () =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const { groupId } = yield* chat.act({
          _tag: "createChannel",
          name: "General",
          private: false,
        });
        const conversation = { _tag: "group" as const, groupId: groupId! };
        const live = yield* Queue.unbounded<unknown>();
        yield* chat.subscribe({ conversation }).pipe(
          Stream.runForEach((event) => Queue.offer(live, event)),
          Effect.forkScoped,
        );
        const overview = yield* chat.overview;
        expect(overview.channels.find((c) => c.groupId === groupId)).toMatchObject({
          kind: "public",
          member: true,
        });

        const posted = yield* chat.act({ _tag: "post", groupId: groupId!, content: "hello" });
        const seen = yield* Queue.take(live);
        expect(seen).toMatchObject({
          _tag: "message",
          message: { id: posted.eventId, content: "hello" },
        });
        yield* chat.act({
          _tag: "edit",
          groupId: groupId!,
          eventId: posted.eventId!,
          content: "hello, all",
        });
        expect(yield* Queue.take(live)).toMatchObject({
          _tag: "message",
          message: { id: posted.eventId, edited: true },
        });

        const page = yield* chat.history({ conversation });
        expect(page.messages).toEqual([
          expect.objectContaining({
            id: posted.eventId,
            content: "hello, all",
            edited: true,
            author: ALICE,
          }),
        ]);
        expect(page.hasMore).toBe(false);
        expect(
          (yield* chat.overview).channels.find((room) => room.groupId === groupId)?.lastMessage,
        ).toEqual({ author: ALICE, text: "hello, all" });

        yield* chat.act({ _tag: "delete", groupId: groupId!, eventId: posted.eventId! });
        expect(yield* Queue.take(live)).toMatchObject({ _tag: "deleted", ids: [posted.eventId] });
        expect((yield* chat.history({ conversation })).messages).toEqual([]);
      }),
    );
  });

  it.effect(
    "keeps thread context and reaction totals across history, live updates and deletes",
    () =>
      withRelay({ checkLevels: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const groupId = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
          const conversation = { _tag: "group" as const, groupId };
          const rootId = (yield* chat.act({ _tag: "post", groupId, content: "launch" })).eventId!;
          yield* TestClock.adjust("1 second");
          const replyTo = (yield* chat.act({ _tag: "post", groupId, content: "when?", rootId }))
            .eventId!;
          yield* TestClock.adjust("1 second");
          const posted = yield* chat.act({
            _tag: "post",
            groupId,
            content: "today",
            rootId,
            replyTo,
            alsoToChannel: true,
            mentions: [BOB, BOB],
          });
          const bob = yield* bobConnection(fake);
          yield* bob.publish(
            signEvent(BOB_KEY, {
              kind: KIND.reaction,
              created_at: NOW + 2,
              tags: [
                ["h", groupId],
                ["e", rootId],
              ],
              content: "🚀",
            }),
          );
          const mine = yield* chat.act({
            _tag: "react",
            groupId,
            eventId: rootId,
            emoji: "🚀",
            author: ALICE,
          });
          const page = yield* chat.history({ conversation });
          expect(page.messages).toMatchObject([
            {
              id: rootId,
              replyCount: 2,
              reactions: [
                {
                  emoji: "🚀",
                  count: 2,
                  authors: expect.arrayContaining([BOB, ALICE]),
                  myEventId: mine.eventId,
                },
              ],
            },
            { id: replyTo, rootId, alsoToChannel: false },
            { id: posted.eventId, rootId, replyTo, alsoToChannel: true, mentions: [BOB] },
          ]);
          expect((yield* chat.history({ conversation, before: NOW + 1 })).messages).toEqual([
            page.messages[0],
          ]);
          // A thread older than the newest page loads by its first message, without its neighbours.
          yield* chat.act({ _tag: "post", groupId, content: "unrelated" });
          const thread = yield* chat.history({ conversation, threadRootId: rootId });
          expect(thread.messages.map(({ id }) => id)).toEqual([rootId, replyTo, posted.eventId]);
          expect(thread.messages[0]).toMatchObject({ replyCount: 2 });
          expect(
            (yield* chat.history({
              conversation: { _tag: "group", groupId: "general" },
              threadRootId: rootId,
            })).messages,
          ).toEqual([]);
          const live = yield* Queue.unbounded<unknown>();
          yield* chat.subscribe({ conversation }).pipe(
            Stream.runForEach((event) => Queue.offer(live, event)),
            Effect.forkScoped,
          );
          yield* chat.overview;
          yield* Effect.all(
            [
              chat.history({ conversation }),
              chat.act({ _tag: "react", groupId, eventId: replyTo, emoji: "👍" }),
            ],
            { concurrency: "unbounded" },
          );
          expect(yield* Queue.take(live)).toMatchObject({
            _tag: "message",
            message: {
              id: replyTo,
              rootId,
              reactions: [{ emoji: "👍", count: 1, authors: [ALICE] }],
            },
          });
          yield* chat.act({ _tag: "delete", groupId, eventId: mine.eventId! });
          expect(yield* Queue.take(live)).toMatchObject({
            _tag: "message",
            message: { id: rootId, reactions: [{ emoji: "🚀", count: 1, authors: [BOB] }] },
          });
          yield* chat.act({ _tag: "delete", groupId, eventId: posted.eventId! });
          const after = yield* chat.history({ conversation });
          expect(after.messages[0]?.reactions).toEqual([{ emoji: "🚀", count: 1, authors: [BOB] }]);
          expect(after.messages[0]?.replyCount).toBe(1);
        }),
      ),
  );

  it.effect(
    "checks search hits against current access even if the search index ignores revocation",
    () =>
      withRelay({ checkLevels: true, unscopedSearch: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const groupId = (yield* chat.act({
            _tag: "createChannel",
            name: "launch",
            private: true,
          })).groupId!;
          yield* chat.act({ _tag: "putUser", groupId, people: [BOB], role: "admin" });
          expect(
            fake.events.find((event) => event.kind === KIND.groupPutUser)?.tags,
          ).toContainEqual(["p", BOB, "admin"]);
          yield* chat.act({ _tag: "editMetadata", groupId, name: "Release", about: "Ship dates" });
          expect((yield* chat.overview).channels[0]).toMatchObject({
            name: "Release",
            about: "Ship dates",
            members: [ALICE, BOB],
          });
          const bob = yield* bobConnection(fake);
          yield* bob.publish(
            signEvent(BOB_KEY, {
              kind: KIND.chat,
              created_at: NOW,
              tags: [["h", groupId]],
              content: "deploy tonight",
            }),
          );
          yield* chat.act({ _tag: "post", groupId, content: "deploy now" });
          const search = {
            query: "deploy",
            groupIds: [groupId],
            authors: [BOB],
            since: NOW,
            until: NOW,
            limit: 2,
          };
          expect((yield* chat.act({ _tag: "search", search })).found).toMatchObject([
            { groupId, message: { content: "deploy tonight" } },
          ]);
          yield* chat.act({ _tag: "removeUser", groupId, pubkey: ALICE });
          expect((yield* chat.act({ _tag: "search", search })).found).toEqual([]);
          expect((yield* chat.act({ _tag: "search", search: { query: "deploy" } })).found).toEqual(
            [],
          );
        }),
      ),
  );

  it.effect(
    "keeps read progress locally across restarts when app data is refused, including rewinds and clears",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW * 1000);
        const fake = yield* makeFakeRelay({ checkLevels: true, laptops: true });
        const layer = makeLayer(fake);
        const { conversation, first, second } = yield* Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const groupId = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
          const conversation = { _tag: "group" as const, groupId };
          const bob = yield* bobConnection(fake);
          const first = signEvent(BOB_KEY, {
            kind: KIND.chat,
            created_at: NOW,
            tags: [["h", groupId]],
            content: "one",
          });
          const second = signEvent(BOB_KEY, {
            kind: KIND.chat,
            created_at: NOW + 1,
            tags: [
              ["h", groupId],
              ["p", ALICE_LAPTOP],
            ],
            content: "two",
          });
          yield* bob.publish(first);
          yield* bob.publish(second);
          const laptop = yield* bobConnection(fake, ALICE_LAPTOP_KEY);
          yield* laptop.publish(
            signEvent(ALICE_LAPTOP_KEY, {
              kind: KIND.chat,
              created_at: NOW + 2,
              tags: [["h", groupId]],
              content: "own",
            }),
          );
          yield* chat.act({
            _tag: "setReadCursor",
            conversation,
            cursor: { eventId: second.id, at: NOW + 1 },
          });
          expect(fake.events.some((event) => event.kind === KIND.appData)).toBe(false);
          // A busy public channel fills the global window before either DM.
          const busy = (yield* chat.act({ _tag: "createChannel", name: "Busy", private: false }))
            .groupId!;
          for (let i = 0; i < 301; i++) {
            fake.events.push({
              ...first,
              tags: [["h", busy]],
              id: i.toString(16).padStart(64, "0"),
              created_at: NOW + 3,
            });
          }
          return { conversation, first, second };
        }).pipe(Effect.provide(layer), Effect.scoped);
        yield* Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const dm = chat.overview.pipe(
            Effect.map((view) =>
              view.channels.find((room) => room.groupId === conversation.groupId),
            ),
          );
          expect(yield* dm).toMatchObject({
            readCursor: { eventId: second.id },
            unreadCount: 0,
            mentionCount: 0,
          });
          yield* chat.act({
            _tag: "setReadCursor",
            conversation,
            cursor: { eventId: first.id, at: NOW },
          });
          expect(yield* dm).toMatchObject({
            unreadCount: 1,
            mentionCount: 1,
          });
          yield* chat.act({ _tag: "setReadCursor", conversation, cursor: null });
          const channel = yield* dm;
          expect(channel?.readCursor).toBeUndefined();
          expect(channel).toMatchObject({ unreadCount: 2, mentionCount: 1 });
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "restores the newest self-encrypted NIP-78 record on a fresh server with the same key",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW * 1000);
        const fake = yield* makeFakeRelay({ checkLevels: true, appData: true });
        const cursor = { eventId: "a".repeat(64), at: NOW };
        const key = yield* Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const groupId = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
          const conversation = { _tag: "group" as const, groupId };
          yield* chat.act({
            _tag: "setReadCursor",
            conversation,
            cursor: { ...cursor, at: NOW + 1 },
          });
          yield* chat.act({ _tag: "setReadCursor", conversation, cursor });
          return teamRelayConversationKey(conversation);
        }).pipe(Effect.provide(makeLayer(fake)));
        const latest = fake.events.filter((event) => event.kind === KIND.appData).at(-1)!;
        expect(latest.tags).toEqual([["d", READ_CURSORS_D_TAG]]);
        expect(nip44Decrypt(latest.content, nip44ConversationKey(BOB_KEY, ALICE))).toBeNull();
        expect(
          JSON.parse(nip44Decrypt(latest.content, nip44ConversationKey(ALICE_KEY, ALICE))!),
        ).toEqual({ v: 1, cursors: { [key]: cursor } });
        const overview = yield* Effect.gen(function* () {
          return yield* (yield* TeamRelayChat.TeamRelayChat).overview;
        }).pipe(Effect.provide(makeLayer(fake)));
        expect(overview.channels[0]?.readCursor).toEqual(cursor);
      }),
  );

  it.effect("keeps bots a person may not message out of the people list, even for an Admin", () => {
    const botKey = (fill: number) => new Uint8Array(32).fill(fill);
    const mine = botKey(21);
    const carols = botKey(22);
    const team = botKey(23);
    const pending = botKey(24);
    return withRelay({ checkLevels: true, carol: true, adminSeesAllBots: true }, (fake) =>
      Effect.gen(function* () {
        const add = (
          key: Uint8Array,
          name: string,
          ownerId: string,
          kind: "personal" | "team",
          state: "pending" | "live",
        ) => {
          fake.bots.set(publicKeyOf(key), { name, ownerId, kind, host: HOST, state });
          fake.events.push(
            signEvent(key, {
              kind: KIND.profile,
              created_at: NOW,
              tags: [],
              content: JSON.stringify({ name, bot: true }),
            }),
          );
        };
        add(mine, "Alice Bot", "p-alice", "personal", "live");
        add(carols, "Carol Private Bot", "p-carol", "personal", "live");
        add(pending, "Carol Pending Bot", "p-carol", "team", "pending");
        add(team, "Shared Team Bot", "p-carol", "team", "live");
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const overview = yield* chat.overview;
        const shown = overview.people.filter((person) => person.bot === true).map((p) => p.pubkey);
        expect(shown).toContain(publicKeyOf(mine));
        expect(shown).toContain(publicKeyOf(team));
        expect(shown).not.toContain(publicKeyOf(carols));
        expect(shown).not.toContain(publicKeyOf(pending));
        // Nothing about the others' bots goes to the client, not even a name or a key.
        const wire = JSON.stringify(overview);
        expect(wire).not.toContain("Carol Private Bot");
        expect(wire).not.toContain("Carol Pending Bot");
        expect(wire).not.toContain(publicKeyOf(carols));
      }),
    );
  });

  it.effect("treats a person's several keys as one person in DMs and the people list", () => {
    return withRelay({ checkLevels: true, laptops: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        for (const [key, name] of [
          [ALICE_LAPTOP_KEY, "Alice"],
          [BOB_KEY, "Bob"],
          [BOB_LAPTOP_KEY, "Bob"],
        ] as const) {
          const connection = yield* bobConnection(fake, key);
          yield* connection.publish(
            signEvent(key, {
              kind: KIND.profile,
              created_at: NOW,
              tags: [],
              content: JSON.stringify({ name }),
            }),
          );
        }
        const { groupId } = yield* chat.act({ _tag: "startDm", people: [BOB] });
        expect((yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId).toBe(groupId);
        expect((yield* chat.act({ _tag: "startDm", people: [BOB_LAPTOP] })).groupId).toBe(groupId);
        const overview = yield* chat.overview;
        expect(overview.channels.filter((c) => c.kind === "dm")).toHaveLength(1);
        expect(overview.channels.find((c) => c.groupId === groupId)?.members).toEqual([ALICE, BOB]);
        expect(overview.people).toEqual(
          expect.arrayContaining([
            { pubkey: ALICE_LAPTOP, displayName: "Alice", sameAs: ALICE },
            { pubkey: BOB, displayName: "Bob" },
            { pubkey: BOB_LAPTOP, displayName: "Bob", sameAs: BOB },
          ]),
        );
      }),
    );
  });

  it.effect("lists someone who never opened Messaging, from the directory, and DMs them", () => {
    return withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        fake.people.set(CAROL, { id: "p-carol", name: "Carol", confidential: false });
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const overview = yield* chat.overview;
        expect(fake.events.some((e) => e.kind === KIND.profile && e.pubkey === CAROL)).toBe(false);
        expect(overview.people).toEqual(
          expect.arrayContaining([
            { pubkey: BOB, displayName: "Bob" },
            { pubkey: CAROL, displayName: "Carol" },
          ]),
        );
        const { groupId } = yield* chat.act({ _tag: "startDm", people: [CAROL] });
        const dm = (yield* chat.overview).channels.find((c) => c.groupId === groupId);
        expect(dm).toMatchObject({ kind: "dm", member: true });
        expect([...dm!.members].sort()).toEqual([ALICE, CAROL].sort());
      }),
    );
  });

  it.effect("shows a guest only the people they share a channel with", () => {
    return withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        fake.people.set(CAROL, { id: "p-carol", name: "Carol", confidential: false });
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const { groupId } = yield* chat.act({ _tag: "createChannel", name: "Ops", private: true });
        yield* fake.addMember(groupId!, "p-bob");
        fake.people.get(ALICE)!.orgRole = "single_channel_guest";
        const keys = (yield* chat.overview).people.map((p) => p.pubkey);
        expect(keys).toContain(BOB);
        expect(keys).not.toContain(CAROL);
      }),
    );
  });

  it.effect("lists a person with several keys once, though neither key published a profile", () => {
    return withRelay({ checkLevels: true, laptops: true }, () =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const overview = yield* chat.overview;
        expect(overview.people).toEqual(
          expect.arrayContaining([
            { pubkey: BOB, displayName: "Bob" },
            { pubkey: BOB_LAPTOP, displayName: "Bob", sameAs: BOB },
            { pubkey: ALICE_LAPTOP, displayName: "Alice", sameAs: ALICE },
          ]),
        );
        const pickable = overview.people.filter(
          (p) => p.pubkey !== overview.me && p.sameAs === undefined,
        );
        expect(pickable.filter((p) => p.displayName === "Bob")).toHaveLength(1);
        const { groupId } = yield* chat.act({ _tag: "startDm", people: [BOB_LAPTOP] });
        expect((yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId).toBe(groupId);
      }),
    );
  });

  it.effect("falls back to the Admin people list on a relay without listcontacts", () => {
    return withRelay({ checkLevels: true, noContacts: true }, (fake) =>
      Effect.gen(function* () {
        fake.people.set(CAROL, { id: "p-carol", name: "Carol", confidential: false });
        const chat = yield* TeamRelayChat.TeamRelayChat;
        expect((yield* chat.overview).people.map((p) => p.pubkey)).not.toContain(CAROL);
        fake.people.get(ALICE)!.orgRole = "admin";
        expect((yield* chat.overview).people).toContainEqual({
          pubkey: CAROL,
          displayName: "Carol",
        });
      }),
    );
  });

  it.effect("gives each person's keys the picture from their own profile", () => {
    return withRelay({ checkLevels: true, laptops: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        for (const [key, content] of [
          [BOB_KEY, { name: "Bob", picture: "https://cdn.example.com/bob.png" }],
          [BOB_LAPTOP_KEY, { name: "Bob", picture: "javascript:alert(1)" }],
        ] as const) {
          const connection = yield* bobConnection(fake, key);
          yield* connection.publish(
            signEvent(key, {
              kind: KIND.profile,
              created_at: NOW,
              tags: [],
              content: JSON.stringify(content),
            }),
          );
        }
        yield* chat.act({ _tag: "startDm", people: [BOB] });
        const overview = yield* chat.overview;
        expect(overview.people).toEqual(
          expect.arrayContaining([
            { pubkey: BOB, displayName: "Bob", picture: "https://cdn.example.com/bob.png" },
            { pubkey: BOB_LAPTOP, displayName: "Bob", sameAs: BOB },
          ]),
        );
      }),
    );
  });

  it.effect("starts a relay-readable DM, reuses it, and reads the other person's reply", () => {
    return withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const { groupId } = yield* chat.act({ _tag: "startDm", people: [BOB] });
        expect(groupId).toMatch(/^dm-/);
        expect((yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId).toBe(groupId);
        const bob = yield* bobConnection(fake);
        yield* bob.publish(
          signEvent(BOB_KEY, {
            kind: KIND.chat,
            created_at: NOW - 1,
            tags: [["h", groupId!]],
            content: "hi Alice",
          }),
        );
        yield* chat.act({ _tag: "post", groupId: groupId!, content: "hi Bob" });
        const page = yield* chat.history({ conversation: { _tag: "group", groupId: groupId! } });
        expect(page.messages.map((m) => [m.author, m.content])).toEqual([
          [BOB, "hi Alice"],
          [ALICE, "hi Bob"],
        ]);
        const dm = (yield* chat.overview).channels.find((c) => c.groupId === groupId);
        expect(dm).toMatchObject({ kind: "dm", member: true });
      }),
    );
  });

  it.effect(
    "sends new messages from other conversations as incoming, never edits, reactions or my own",
    () => {
      return withRelay({ checkLevels: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const { groupId } = yield* chat.act({ _tag: "startDm", people: [BOB] });
          const incoming = yield* Queue.unbounded<TeamRelayChatEvent>();
          yield* chat.subscribe({ conversation: null, incoming: true }).pipe(
            Stream.runForEach((event) =>
              event._tag === "incoming" ? Queue.offer(incoming, event) : Effect.void,
            ),
            Effect.forkScoped,
          );
          const root = yield* chat.act({ _tag: "post", groupId: groupId!, content: "question" });
          const bob = yield* bobConnection(fake);
          const bobSays = (created_at: number, kind: number, tags: string[][], content: string) =>
            Effect.gen(function* () {
              const event = signEvent(BOB_KEY, {
                kind,
                created_at,
                tags: [["h", groupId!], ...tags],
                content,
              });
              yield* bob.publish(event);
              return event;
            });
          const hello = yield* bobSays(NOW + 1, KIND.chat, [], "hello");
          const reply = yield* bobSays(
            NOW + 2,
            KIND.chat,
            [["e", root.eventId!, "", "root"]],
            "an answer",
          );
          yield* bobSays(
            NOW + 3,
            KIND.messageEdit,
            [
              ["d", hello.id],
              ["e", hello.id],
            ],
            "hi!",
          );
          yield* bobSays(
            NOW + 4,
            KIND.reaction,
            [
              ["e", hello.id],
              ["p", ALICE],
            ],
            "+",
          );
          const last = yield* bobSays(NOW + 5, KIND.chat, [], "last");

          const key = teamRelayConversationKey({ _tag: "group", groupId: groupId! });
          expect(yield* Queue.take(incoming)).toMatchObject({
            key,
            inThread: false,
            message: { id: hello.id, author: BOB, content: "hello" },
          });
          expect(yield* Queue.take(incoming)).toMatchObject({
            key,
            inThread: true,
            message: { id: reply.id, rootId: root.eventId },
          });
          expect(yield* Queue.take(incoming)).toMatchObject({ message: { id: last.id } });
          expect(yield* Queue.size(incoming)).toBe(0);
        }),
      );
    },
  );

  it.effect(
    "forwards a message as a new one the forwarder signs, re-sharing its files or leaving them out",
    () =>
      withRelay({ checkLevels: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const launch = (yield* chat.act({ _tag: "createChannel", name: "Launch", private: true }))
            .groupId!;
          const uploaded = (yield* chat.act({
            _tag: "upload",
            groupId: launch,
            name: "plan.txt",
            mime: "text/plain",
            dataBase64: Buffer.from("the plan").toString("base64"),
          })).attachment!;
          // A file the relay never stored for any group Alice can read: it can't be carried.
          const missing = {
            sha256: "f".repeat(64),
            name: "gone.pdf",
            mime: "application/pdf",
            size: 3,
          };
          const original = (yield* chat.act({
            _tag: "post",
            groupId: launch,
            content: "ship it\nfriday",
            attachments: [uploaded, missing],
          })).eventId!;
          const dm = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;

          const forwarded = yield* chat.act({
            _tag: "forward",
            sourceGroupId: launch,
            eventId: original,
            groupId: dm,
            comment: "fyi",
          });

          const event = fake.events.find((e) => e.id === forwarded.eventId)!;
          expect(event.pubkey).toBe(ALICE);
          expect(tagValue(event, "h")).toBe(dm);
          expect(tagValues(event, "p")).toEqual([]);
          expect(event.tags.filter((t) => t[0] === "imeta").map((t) => t[1])).toEqual([
            `x ${uploaded.sha256}`,
          ]);
          expect(fake.blobs.get(uploaded.sha256)?.groups).toEqual(new Set([launch, dm]));
          // Clients without forwards read the comment and a quote of the original.
          expect(event.content).toBe(
            "fyi\n\n↪ Forwarded from Alice\n> ship it\n> friday\n> (1 file, 1 file not included)",
          );
          const [message] = (yield* chat.history({ conversation: { _tag: "group", groupId: dm } }))
            .messages;
          expect(teamRelayForwardComment(message!.content)).toBe("fyi");
          // Bob isn't in the private channel, so the forward doesn't name it.
          expect(message!.forwarded).toEqual({
            id: original,
            author: ALICE,
            createdAt: NOW,
            content: "ship it\nfriday",
            source: { _tag: "other" },
            origin: TeamRelayChat.forwardOrigin(launch, original),
            omittedAttachments: 1,
          });
          expect(message!.attachments.map((a) => a.sha256)).toEqual([uploaded.sha256]);
        }),
      ),
  );

  it.effect(
    "names a source only when the destination could read it, and keeps a forward's original",
    () =>
      withRelay({ checkLevels: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const general = (yield* chat.act({
            _tag: "createChannel",
            name: "General",
            private: false,
          })).groupId!;
          yield* fake.addMember(general, "p-bob");
          const bob = yield* bobConnection(fake);
          const bobPost = signEvent(BOB_KEY, {
            kind: KIND.chat,
            created_at: NOW - 60,
            tags: [["h", general]],
            content: "numbers are in",
          });
          yield* bob.publish(bobPost);
          const dm = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
          const first = yield* chat.act({
            _tag: "forward",
            sourceGroupId: general,
            eventId: bobPost.id,
            groupId: dm,
          });
          const ops = (yield* chat.act({ _tag: "createChannel", name: "Ops", private: true }))
            .groupId!;
          const again = yield* chat.act({
            _tag: "forward",
            sourceGroupId: dm,
            eventId: first.eventId!,
            groupId: ops,
            comment: "look",
          });
          // The fake relay names a channel by its id.
          const name = (yield* chat.overview).channels.find((c) => c.groupId === general)!.name;
          const fromDm = (yield* chat.history({ conversation: { _tag: "group", groupId: dm } }))
            .messages[0]!.forwarded;
          expect(fromDm).toMatchObject({
            author: BOB,
            source: { _tag: "channel", name },
          });
          const twice = (yield* chat.history({ conversation: { _tag: "group", groupId: ops } }))
            .messages[0]!;
          expect(twice.id).toBe(again.eventId);
          expect(twice.forwarded).toEqual({
            id: bobPost.id,
            author: BOB,
            createdAt: NOW - 60,
            content: "numbers are in",
            source: { _tag: "channel", name },
            origin: TeamRelayChat.forwardOrigin(general, bobPost.id),
          });
          expect(teamRelayForwardComment(twice.content)).toBe("look");

          // A DM source says only that it was a DM.
          const mine = (yield* chat.act({ _tag: "post", groupId: dm, content: "between us" }))
            .eventId!;
          yield* chat.act({ _tag: "forward", sourceGroupId: dm, eventId: mine, groupId: ops });
          const fromPrivate = (yield* chat.history({
            conversation: { _tag: "group", groupId: ops },
          })).messages.at(-1)!;
          expect(fromPrivate.forwarded?.source).toEqual({ _tag: "dm" });
          expect(fromPrivate.content).toBe(
            "↪ Forwarded from Alice in a direct message\n> between us",
          );
        }),
      ),
  );

  it.effect(
    "refuses a forward from a conversation it can't read or into one it can't post in",
    () =>
      withRelay({ checkLevels: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const bob = yield* bobConnection(fake);
          const secret = signEvent(BOB_KEY, {
            kind: KIND.groupCreate,
            created_at: NOW - 10,
            tags: [["h", "bob-secret"], ["name", "Secret"], ["private"]],
            content: "",
          });
          yield* bob.publish(secret);
          const hidden = signEvent(BOB_KEY, {
            kind: KIND.chat,
            created_at: NOW - 5,
            tags: [["h", "bob-secret"]],
            content: "not for Alice",
          });
          yield* bob.publish(hidden);
          const open = signEvent(BOB_KEY, {
            kind: KIND.groupCreate,
            created_at: NOW - 10,
            tags: [["h", "bob-open"], ["name", "Open"], ["public"]],
            content: "",
          });
          yield* bob.publish(open);
          const dm = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
          const mine = (yield* chat.act({ _tag: "post", groupId: dm, content: "hello" })).eventId!;

          expect(
            yield* Effect.flip(
              chat.act({
                _tag: "forward",
                sourceGroupId: "bob-secret",
                eventId: hidden.id,
                groupId: dm,
              }),
            ),
          ).toMatchObject({ reason: "refused", detail: "You can't see that message." });
          // A public channel Alice hasn't joined is readable, but not hers to post in.
          expect(
            yield* Effect.flip(
              chat.act({ _tag: "forward", sourceGroupId: dm, eventId: mine, groupId: "bob-open" }),
            ),
          ).toMatchObject({ reason: "refused", detail: "You can't post in that conversation." });
          expect(fake.events.filter((e) => tagValue(e, "t3_forward") !== undefined)).toEqual([]);
        }),
      ),
  );

  it.effect("posts an agent's message as this person, labeled with the agent's thread", () => {
    return withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const { groupId } = yield* chat.act({ _tag: "startDm", people: [BOB] });
        const sent = yield* chat.postAsAgent({
          groupId: groupId!,
          content: "We're testing this.",
          agent: { environmentId: "environment-1", threadId: "thread-1" },
        });
        // Ids that don't fit a tag still mark the message as an agent's, without a thread.
        yield* chat.postAsAgent({
          groupId: groupId!,
          content: "Second.",
          agent: { environmentId: "environment 1", threadId: "<b>thread</b>" },
        });
        const bob = yield* bobConnection(fake);
        const event = (yield* bob.query([{ kinds: [KIND.chat], "#h": [groupId!] }])).find(
          (candidate) => candidate.id === sent.eventId,
        );
        expect(event?.pubkey).toBe(ALICE);
        expect(event?.tags).toContainEqual(["t3_agent", "environment-1", "thread-1"]);
        const page = yield* chat.history({ conversation: { _tag: "group", groupId: groupId! } });
        expect(page.messages.map((m) => [m.content, m.sentByAgent])).toEqual([
          ["We're testing this.", { environmentId: "environment-1", threadId: "thread-1" }],
          ["Second.", {}],
        ]);
        expect(
          (yield* chat
            .postAsAgent({ groupId: groupId!, content: "  ", agent: sent as never })
            .pipe(Effect.flip)).reason,
        ).toBe("refused");
      }),
    );
  });

  it.effect("sends a confidential DM only with confidential mode, end-to-end encrypted", () => {
    return withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const off = yield* Effect.flip(
          chat.act({ _tag: "sendConfidential", peer: BOB, content: "secret" }),
        );
        expect(off).toMatchObject({
          reason: "refused",
          detail: "Confidential mode is off for you. Ask an Admin for it.",
        });
        // Refused before anything was signed or sent, not just refused by the relay.
        expect(fake.events.filter((e) => e.kind === KIND.giftWrap)).toEqual([]);

        fake.people.get(ALICE)!.confidential = true;
        yield* chat.act({ _tag: "sendConfidential", peer: BOB, content: "secret" });
        const wraps = fake.events.filter((e) => e.kind === KIND.giftWrap);
        expect(wraps.map((w) => tagValue(w, "p")).sort()).toEqual([ALICE, BOB].sort());
        expect(wraps.every((w) => !w.content.includes("secret"))).toBe(true);
        const toBob = wraps.find((w) => tagValue(w, "p") === BOB)!;
        expect(unwrapGiftWrap(BOB_KEY, toBob)).toMatchObject({ pubkey: ALICE, content: "secret" });

        const page = yield* chat.history({ conversation: { _tag: "confidential", peer: BOB } });
        expect(page.messages.map((m) => m.content)).toEqual(["secret"]);
        expect((yield* chat.overview).confidentialPeers).toMatchObject([
          { peer: BOB, lastMessage: { author: ALICE, text: "secret" } },
        ]);
      }),
    );
  });

  it.effect(
    "sends a confidential DM to every key of both people and reads it as one conversation",
    () => {
      return withRelay({ checkLevels: true, laptops: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          fake.people.get(ALICE)!.confidential = true;
          fake.people.get(BOB)!.confidential = true;
          yield* chat.act({ _tag: "startDm", people: [BOB] });
          const pings = yield* Queue.unbounded<{ _tag: string; key?: string }>();
          yield* chat.subscribe({ conversation: null }).pipe(
            Stream.runForEach((event) => Queue.offer(pings, event)),
            Effect.forkScoped,
          );
          const nextPing = Effect.gen(function* () {
            while (true) {
              const event = yield* Queue.take(pings);
              if (event._tag === "ping") return event;
            }
          });
          yield* chat.act({ _tag: "sendConfidential", peer: BOB, content: "secret" });
          const wraps = fake.events.filter((e) => e.kind === KIND.giftWrap);
          expect(wraps.map((w) => tagValue(w, "p")).sort()).toEqual(
            [ALICE, ALICE_LAPTOP, BOB, BOB_LAPTOP].sort(),
          );
          const toBobLaptop = wraps.find((w) => tagValue(w, "p") === BOB_LAPTOP)!;
          expect(unwrapGiftWrap(BOB_LAPTOP_KEY, toBobLaptop)).toMatchObject({ content: "secret" });

          const reply = giftWrapDm({
            senderKey: BOB_LAPTOP_KEY,
            recipient: ALICE,
            content: "from Bob's laptop",
            now: NOW + 1,
          });
          const fromMyLaptop = giftWrapDm({
            senderKey: ALICE_LAPTOP_KEY,
            recipient: BOB,
            alsoTo: [ALICE],
            content: "from my laptop",
            now: NOW + 2,
          });
          const bobLaptop = yield* bobConnection(fake, BOB_LAPTOP_KEY);
          for (const wrap of reply.wraps) yield* bobLaptop.publish(wrap);
          const aliceLaptop = yield* bobConnection(fake, ALICE_LAPTOP_KEY);
          for (const wrap of fromMyLaptop.wraps) yield* aliceLaptop.publish(wrap);
          const bobKey = teamRelayConversationKey({ _tag: "confidential", peer: BOB });
          expect(yield* nextPing).toMatchObject({ key: bobKey });
          expect(yield* nextPing).toMatchObject({ key: bobKey });

          const page = yield* chat.history({ conversation: { _tag: "confidential", peer: BOB } });
          expect(page.messages.map((m) => [m.author, m.content])).toEqual([
            [ALICE, "secret"],
            [BOB, "from Bob's laptop"],
            [ALICE, "from my laptop"],
          ]);
          expect((yield* chat.overview).confidentialPeers.map((p) => p.peer)).toEqual([BOB]);
        }),
      );
    },
  );

  it.effect("shows confidential messages live in the open conversation, sent and received", () => {
    return withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        fake.people.get(ALICE)!.confidential = true;
        fake.people.get(BOB)!.confidential = true;
        yield* chat.overview;
        // The page watches the whole overview and, separately, the conversation on screen.
        const everywhere = yield* Queue.unbounded<unknown>();
        yield* chat.subscribe({ conversation: null }).pipe(
          Stream.runForEach((event) => Queue.offer(everywhere, event)),
          Effect.forkScoped,
        );
        const live = yield* Queue.unbounded<{ _tag: string }>();
        yield* chat.subscribe({ conversation: { _tag: "confidential", peer: BOB } }).pipe(
          Stream.runForEach((event) => Queue.offer(live, event)),
          Effect.forkScoped,
        );
        const nextMessage = Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(live);
            if (event._tag === "message") return event;
          }
        });

        const sent = yield* chat.act({ _tag: "sendConfidential", peer: BOB, content: "secret" });
        expect(yield* nextMessage).toMatchObject({
          message: { id: sent.eventId, author: ALICE, content: "secret" },
        });

        const bob = yield* bobConnection(fake);
        const { wraps } = giftWrapDm({
          senderKey: BOB_KEY,
          recipient: ALICE,
          content: "got it",
          now: NOW,
        });
        for (const wrap of wraps) yield* bob.publish(wrap);
        expect(yield* nextMessage).toMatchObject({ message: { author: BOB, content: "got it" } });
      }),
    );
  });
});

describe("TeamRelayChat presence, typing and receipts", () => {
  /** Takes from `queue` until `wanted` arrives; heartbeats in between are skipped. */
  const takeUntil = <A>(queue: Queue.Queue<A>, wanted: A) =>
    Effect.gen(function* () {
      while ((yield* Queue.take(queue)) !== wanted) {
        // keep taking
      }
    });

  it.effect(
    "discovers new profiles and previously unknown active keys without refreshing on heartbeats",
    () =>
      withRelay({ checkLevels: true, presence: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          expect((yield* chat.overview).people.map((p) => p.pubkey)).not.toContain(CAROL);
          const live = yield* Queue.unbounded<TeamRelayChatEvent>();
          yield* chat.subscribe({ conversation: null }).pipe(
            Stream.runForEach((event) => Queue.offer(live, event)),
            Effect.forkScoped,
          );
          const bob = yield* bobConnection(fake);
          const beat = (key: Uint8Array) =>
            signEvent(key, { ...presenceDraft("online", NOW), created_at: NOW });
          yield* bob.publish(beat(BOB_KEY));
          expect(yield* Queue.take(live)).toMatchObject({ _tag: "presence", pubkey: BOB });

          fake.people.set(CAROL, { id: "p-carol", name: "Carol", confidential: false });
          const carol = yield* bobConnection(fake, CAROL_KEY);
          yield* carol.publish(
            signEvent(CAROL_KEY, {
              kind: KIND.profile,
              tags: [],
              content: JSON.stringify({ name: "Caroline" }),
              created_at: NOW,
            }),
          );
          yield* TestClock.adjust("1 second");
          expect(yield* Queue.poll(live)).toEqual(
            Option.some({ _tag: "overviewChanged", people: true }),
          );
          expect((yield* chat.overview).people).toContainEqual({
            pubkey: CAROL,
            displayName: "Caroline",
          });

          // A new device can sign in without publishing a profile.
          fake.people.set(BOB_LAPTOP, fake.people.get(BOB)!);
          const laptop = yield* bobConnection(fake, BOB_LAPTOP_KEY);
          yield* laptop.publish(beat(BOB_LAPTOP_KEY));
          yield* TestClock.adjust("1 second");
          expect(yield* Queue.takeAll(live)).toEqual([
            expect.objectContaining({ _tag: "presence", pubkey: BOB_LAPTOP }),
            { _tag: "overviewChanged", people: true },
          ]);
          expect((yield* chat.overview).people).toContainEqual({
            pubkey: BOB_LAPTOP,
            displayName: "Bob",
            sameAs: BOB,
          });
          yield* laptop.publish(beat(BOB_LAPTOP_KEY));
          yield* carol.publish(beat(CAROL_KEY));
          yield* TestClock.adjust("1 second");
          expect(yield* Queue.takeAll(live)).toEqual([
            expect.objectContaining({ _tag: "presence", pubkey: BOB_LAPTOP }),
            expect.objectContaining({ _tag: "presence", pubkey: CAROL }),
          ]);
        }),
      ),
  );

  it.effect(
    "recovers presence and invalidates missed profiles after only the relay socket drops",
    () =>
      withRelay({ checkLevels: true, presence: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          yield* chat.overview;
          const bob = yield* bobConnection(fake);
          const live = yield* Queue.unbounded<TeamRelayChatEvent, TeamRelayError>();
          yield* chat.subscribe({ conversation: null }, { present: true }).pipe(
            Stream.filter((event) => event._tag !== "presence" || event.pubkey !== ALICE),
            Stream.runForEach((event) => Queue.offer(live, event)),
            Effect.catch((error) => Queue.fail(live, error)),
            Effect.forkScoped,
          );
          yield* bob.publish(
            signEvent(BOB_KEY, { ...presenceDraft("online", NOW), created_at: NOW }),
          );
          expect(yield* Queue.take(live)).toMatchObject({ _tag: "presence", pubkey: BOB });
          yield* TestClock.adjust("10 minutes");
          yield* fake.drop(ALICE);
          yield* TestClock.adjust("5 seconds");
          expect(yield* Queue.take(live)).toEqual({ _tag: "overviewChanged", people: true });
          yield* bob.publish(
            signEvent(BOB_KEY, { ...presenceDraft("away", NOW + 605), created_at: NOW + 605 }),
          );
          expect(yield* Queue.take(live)).toMatchObject({
            _tag: "presence",
            pubkey: BOB,
            status: "away",
          });
          const renewed = fake.relayed.findLast((event) => event.pubkey === ALICE)!;
          expect(tagValue(renewed, "status")).toBe("away");
        }),
      ),
  );

  it.effect(
    "sends presence while a client is connected, away after ten idle minutes, offline when it leaves",
    () =>
      withRelay({ checkLevels: true, presence: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const bob = yield* bobConnection(fake);
          const statuses = yield* Queue.unbounded<string>();
          yield* bob.subscribe("presence", [{ kinds: [KIND.presence], limit: 0 }], (event) =>
            event.pubkey === ALICE
              ? Queue.offer(statuses, tagValue(event, "status") ?? "").pipe(Effect.asVoid)
              : Effect.void,
          );
          const client = yield* Scope.make();
          yield* chat
            .subscribe({ conversation: null }, { present: true })
            .pipe(Stream.runDrain, Effect.forkIn(client));
          expect(yield* Queue.take(statuses)).toBe("online");
          yield* TestClock.adjust("60 seconds");
          // A heartbeat renews it before it expires.
          expect(yield* Queue.take(statuses)).toBe("online");
          const heartbeat = fake.relayed.findLast((e) => e.pubkey === ALICE)!;
          expect(Number(tagValue(heartbeat, "expiration"))).toBe(NOW + 60 + 150);
          yield* TestClock.adjust("540 seconds");
          yield* takeUntil(statuses, "away");
          yield* chat.act({ _tag: "reportActivity" });
          expect(yield* Queue.take(statuses)).toBe("online");
          chatSettings.messagingDoNotDisturb = true;
          yield* chat.act({ _tag: "reportActivity" });
          expect(yield* Queue.take(statuses)).toBe("dnd");
          yield* Scope.close(client, Exit.void);
          expect(yield* Queue.take(statuses)).toBe("offline");
        }),
      ),
  );

  it.effect(
    "forwards others' presence, typing and receipts, and hides receipts while they're off",
    () =>
      withRelay({ checkLevels: true, presence: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const groupId = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
          const conversation = { _tag: "group" as const, groupId };
          const key = teamRelayConversationKey(conversation);
          const live = yield* Queue.unbounded<TeamRelayChatEvent>();
          yield* chat.subscribe({ conversation }).pipe(
            Stream.runForEach((event) =>
              ["presence", "typing", "receipt"].includes(event._tag)
                ? Queue.offer(live, event)
                : Effect.void,
            ),
            Effect.forkScoped,
          );
          yield* chat.overview;
          const bob = yield* bobConnection(fake);
          const bobSends = (draft: Omit<NostrEvent, "id" | "sig" | "pubkey" | "created_at">) =>
            bob.publish(signEvent(BOB_KEY, { ...draft, created_at: NOW }));
          yield* bobSends(presenceDraft("online", NOW));
          expect(yield* Queue.take(live)).toEqual({
            _tag: "presence",
            pubkey: BOB,
            status: "online",
            expiresIn: 150,
          });
          yield* bobSends(typingDraft(groupId, NOW));
          expect(yield* Queue.take(live)).toEqual({
            _tag: "typing",
            key,
            pubkey: BOB,
            expiresIn: 6,
          });
          const read = { eventId: "a".repeat(64), at: NOW - 5 };
          yield* bobSends(receiptDraft(groupId, read));
          const receipt = { pubkey: BOB, ...read, readAt: NOW };
          expect(yield* Queue.take(live)).toEqual({ _tag: "receipt", key, receipt });
          expect((yield* chat.history({ conversation })).receipts).toEqual([receipt]);

          // A client that subscribes later still learns who is around.
          const first = yield* chat
            .subscribe({ conversation: null })
            .pipe(Stream.take(1), Stream.runCollect);
          expect(first).toEqual([
            { _tag: "presence", pubkey: BOB, status: "online", expiresIn: 150 },
          ]);

          chatSettings.messagingReadReceipts = false;
          expect((yield* chat.history({ conversation })).receipts).toBeUndefined();
          yield* bobSends(receiptDraft(groupId, { eventId: "b".repeat(64), at: NOW }));
          yield* bobSends(typingDraft(groupId, NOW));
          expect((yield* Queue.take(live))._tag).toBe("typing");
        }),
      ),
  );

  it.effect(
    "publishes this person's status, forwards others' live and on subscribe, and drops cleared ones",
    () =>
      withRelay({ checkLevels: true, presence: true }, (fake) =>
        Effect.gen(function* () {
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const bob = yield* bobConnection(fake);
          const bobSends = (
            draft: Omit<NostrEvent, "id" | "sig" | "pubkey" | "created_at">,
            at = NOW,
          ) => bob.publish(signEvent(BOB_KEY, { ...draft, created_at: at }));
          const meeting = {
            emoji: "🗓️",
            text: "In a meeting",
            expiresAt: "2025-12-06T06:46:40.000Z",
            dnd: true,
          };
          // Stored before this server connects: a new subscription learns it first.
          yield* bobSends(statusDraft(meeting), NOW - 10);
          const live = yield* Queue.unbounded<TeamRelayChatEvent>();
          yield* chat.subscribe({ conversation: null }).pipe(
            Stream.runForEach((event) =>
              event._tag === "status" ? Queue.offer(live, event) : Effect.void,
            ),
            Effect.forkScoped,
          );
          expect(yield* Queue.take(live)).toEqual({
            _tag: "status",
            pubkey: BOB,
            status: meeting,
            at: NOW - 10,
          });

          // Mine goes out as a NIP-38 status and reaches my own clients.
          const lunch = { emoji: "🥪", text: "Lunch", expiresAt: null, dnd: false };
          expect(yield* chat.publishStatus(lunch)).toBe(true);
          const sent = fake.events.findLast(
            (e) => e.kind === KIND.userStatus && e.pubkey === ALICE,
          )!;
          expect(sent.content).toBe("Lunch");
          expect(tagValue(sent, "d")).toBe("general");
          expect(tagValue(sent, "emoji")).toBe("🥪");
          expect(yield* Queue.take(live)).toMatchObject({
            _tag: "status",
            pubkey: ALICE,
            status: lunch,
          });

          // Bob clears his: an empty status reads as none, live and for later subscribers.
          yield* bobSends(statusDraft(null), NOW + 5);
          expect(yield* Queue.take(live)).toEqual({
            _tag: "status",
            pubkey: BOB,
            status: null,
            at: NOW + 5,
          });
          const later = yield* chat.subscribe({ conversation: null }).pipe(
            Stream.filter((event) => event._tag === "status"),
            Stream.take(1),
            Stream.runCollect,
          );
          expect(later).toEqual([{ _tag: "status", pubkey: ALICE, status: lunch, at: NOW }]);
        }),
      ),
  );

  it.effect("stops publishing statuses after a relay refuses the kind", () =>
    withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const status = { emoji: null, text: "Heads down", expiresAt: null, dnd: false };
        expect(yield* chat.publishStatus(status)).toBe(false);
        expect(yield* chat.publishStatus(status)).toBe(false);
        expect(fake.refusedKinds.filter((kind) => kind === KIND.userStatus)).toHaveLength(1);
      }),
    ),
  );

  it.effect("throttles typing and sends a receipt only when a channel's cursor moves forward", () =>
    withRelay({ checkLevels: true, presence: true, appData: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const groupId = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
        const conversation = { _tag: "group" as const, groupId };
        const typed = () => fake.relayed.filter((e) => e.kind === KIND.typing).length;
        yield* chat.act({ _tag: "typing", groupId });
        yield* chat.act({ _tag: "typing", groupId });
        expect(typed()).toBe(1);
        yield* TestClock.adjust("3 seconds");
        yield* chat.act({ _tag: "typing", groupId });
        expect(typed()).toBe(2);

        const receipts = () =>
          fake.events.filter((e) => e.kind === KIND.readReceipt).map((e) => tagValue(e, "e"));
        const read = (eventId: string, at: number) =>
          chat.act({ _tag: "setReadCursor", conversation, cursor: { eventId, at } });
        yield* read("a".repeat(64), NOW);
        yield* read("a".repeat(64), NOW);
        yield* read("b".repeat(64), NOW - 10);
        yield* chat.act({ _tag: "setReadCursor", conversation, cursor: null });
        yield* chat.act({
          _tag: "setReadCursor",
          conversation: { _tag: "confidential", peer: BOB },
          cursor: { eventId: "c".repeat(64), at: NOW + 1 },
        });
        expect(receipts()).toEqual(["a".repeat(64)]);
        chatSettings.messagingReadReceipts = false;
        yield* read("d".repeat(64), NOW + 2);
        expect(receipts()).toEqual(["a".repeat(64)]);
      }),
    ),
  );

  it.effect("stops sending a kind once the relay refuses it, without failing the action", () =>
    withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const groupId = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
        expect(yield* chat.act({ _tag: "typing", groupId })).toEqual({});
        yield* TestClock.adjust("3 seconds");
        expect(yield* chat.act({ _tag: "typing", groupId })).toEqual({});
        expect(fake.refusedKinds).toEqual([KIND.typing]);
      }),
    ),
  );
});

describe("A thread someone else shared", () => {
  const BOB_HOST_KEY = new Uint8Array(32).fill(8);
  const groupId = "t3-bobs-thread";
  const conversation = { _tag: "group", groupId } as const;

  /** Bob's own server, sharing its thread to Alice, whose server is under test. */
  const bobShares = (fake: FakeRelay, level: Level) =>
    Effect.gen(function* () {
      fake.hosts.set(publicKeyOf(BOB_HOST_KEY), "p-bob");
      const host = yield* bobConnection(fake, BOB_HOST_KEY);
      const report = (activity: object, createdAt: number, topic: string) =>
        host.publish(
          signEvent(BOB_HOST_KEY, {
            kind: KIND.threadActivity,
            created_at: createdAt,
            tags: [
              ["h", groupId],
              ["t", topic],
            ],
            content: JSON.stringify(activity),
          }),
        );
      yield* host.publish(
        signEvent(BOB_HOST_KEY, {
          kind: KIND.groupCreate,
          created_at: NOW,
          tags: [["h", groupId], ["name", "Fix the login bug"], ["t3_thread"]],
          content: "",
        }),
      );
      yield* fake.shareThread(groupId, "p-alice", level);
      return {
        says: (messageId: string, text: string, createdAt: number) =>
          report(
            { _tag: "message", messageId, role: "assistant", text, truncated: false },
            createdAt,
            "t3-activity",
          ),
        beats: (createdAt: number) =>
          report({ _tag: "host", status: "online", until: createdAt + 720 }, createdAt, "t3-host"),
      };
    });

  it.effect("is theirs to open, read and write in at the level shared", () =>
    withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const bob = yield* bobShares(fake, "prompt");
        yield* bob.says("m-1", "Found it.", NOW + 1);
        const thread = (yield* chat.overview).channels.find((c) => c.groupId === groupId);
        // The relay lists only the owner as the group's member; the grant is Alice's way in.
        expect(thread).toMatchObject({
          kind: "t3_thread",
          name: "Fix the login bug",
          member: true,
          members: [BOB],
          level: "prompt",
          owner: false,
        });
        expect((yield* chat.history({ conversation })).activity).toMatchObject([
          { activity: { _tag: "message", messageId: "m-1", text: "Found it." } },
        ]);
        yield* chat.act({ _tag: "post", groupId, content: "Nice" });
        yield* chat.act({ _tag: "threadAction", groupId, action: "send_prompt", text: "Ship it" });
        expect((yield* chat.history({ conversation })).messages).toMatchObject([
          { content: "Nice" },
        ]);
        expect(
          fake.events.some((e) => e.kind === KIND.threadAction && e.content.includes("Ship it")),
        ).toBe(true);

        yield* fake.shareThread(groupId, "p-alice", null);
        expect((yield* chat.overview).channels.some((c) => c.groupId === groupId)).toBe(false);
      }),
    ),
  );

  it.effect("shows up, and goes away, while the recipient's app is open", () =>
    withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const live = yield* Queue.unbounded<TeamRelayChatEvent>();
        yield* chat.subscribe({ conversation: null }).pipe(
          Stream.runForEach((event) => Queue.offer(live, event)),
          Effect.forkScoped,
        );
        const listed = chat.overview.pipe(
          Effect.map((view) => view.channels.some((c) => c.groupId === groupId)),
        );
        expect(yield* listed).toBe(false);
        const bob = yield* bobShares(fake, "view");
        yield* bob.says("m-1", "Found it.", NOW + 1);
        expect(yield* Queue.take(live)).toEqual({ _tag: "overviewChanged" });
        expect(yield* listed).toBe(true);

        yield* bob.says("m-2", "Fixed.", NOW + 2);
        yield* fake.shareThread(groupId, "p-alice", null);
        const key = teamRelayConversationKey(conversation);
        const next = yield* Queue.takeN(live, 3);
        expect(next).toEqual([
          { _tag: "ping", key, at: NOW + 1 },
          { _tag: "ping", key, at: NOW + 2 },
          { _tag: "overviewChanged" },
        ]);
        expect(yield* listed).toBe(false);
      }),
    ),
  );

  it.effect("is gone as soon as they leave, until it's shared again", () =>
    withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        yield* bobShares(fake, "view");
        const listed = chat.overview.pipe(
          Effect.map((view) => view.channels.some((c) => c.groupId === groupId)),
        );
        expect(yield* listed).toBe(true);
        const otherDevice = yield* Queue.unbounded<TeamRelayChatEvent>();
        yield* chat.subscribe({ conversation: null }).pipe(
          Stream.runForEach((event) => Queue.offer(otherDevice, event)),
          Effect.forkScoped,
        );
        // Bob's server hasn't ended the share yet; it may even be off.
        yield* chat.act({ _tag: "leaveThread", groupId });
        expect(yield* Queue.take(otherDevice)).toEqual({ _tag: "overviewChanged" });
        expect(yield* listed).toBe(false);
        // The relay renews an old grant for the action itself.
        yield* fake.shareThread(groupId, "p-alice", "view");
        expect(yield* listed).toBe(false);
        yield* fake.shareThread(groupId, "p-alice", "comment", NOW + 60);
        expect(yield* listed).toBe(true);
      }),
    ),
  );

  it.effect("keeps its transcript under a night of heartbeats, and pages back through it", () =>
    withRelay({ checkLevels: true }, (fake) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const bob = yield* bobShares(fake, "comment");
        for (let index = 0; index < 60; index += 1)
          yield* bob.says(`m-${index}`, `Step ${index}`, NOW + index);
        yield* chat.act({ _tag: "post", groupId, content: "Night" });
        for (let index = 0; index < 320; index += 1) yield* bob.beats(NOW + 300 * (index + 1));
        expect((yield* chat.overview).channels.find((c) => c.groupId === groupId)).toMatchObject({
          lastActivityAt: NOW + 59,
          lastMessage: { text: "Night" },
        });
        yield* chat.act({ _tag: "post", groupId, content: "Morning" });

        const newest = yield* chat.history({ conversation });
        expect(newest.activity.map((entry) => entry.createdAt)).toEqual(
          Array.from({ length: 50 }, (_, index) => NOW + 10 + index),
        );
        expect(newest.hasMore).toBe(true);
        const older = yield* chat.history({ conversation, before: NOW + 10 });
        expect(older.activity).toHaveLength(10);
        expect(older.hasMore).toBe(false);
      }),
    ),
  );
});

describe("TeamRelayHost", () => {
  const threadId = ThreadId.make("thread-1");
  /** The thread's own messages, as its timeline page returns them. */
  const timelineItem = (
    type: "user_message" | "assistant_message",
    messageId: string,
    text: string,
    seconds: number,
    streaming = false,
  ) =>
    ({
      item: {
        type,
        messageId,
        text,
        ...(type === "assistant_message" ? { streaming } : {}),
        startedAt: DateTime.makeUnsafe(seconds * 1000),
        updatedAt: DateTime.makeUnsafe(seconds * 1000),
      },
    }) as never;
  const withHost = <A, E>(
    checkLevels: boolean,
    body: (harness: {
      readonly fake: FakeRelay;
      readonly dispatched: ReadonlyArray<OrchestrationV2ServerCommand>;
      readonly threadEvents: Queue.Queue<OrchestrationV2StoredEvent>;
      /** What the thread holds already. */
      readonly transcript: Array<never>;
    }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>> | Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const threadEvents = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const transcript: Array<never> = [];
      return yield* withRelay(
        { checkLevels },
        (fake) => body({ fake, dispatched, threadEvents, transcript }),
        {
          dispatch: (command) =>
            Effect.sync(() => {
              dispatched.push(command);
              return { sequence: dispatched.length, storedEvents: [] };
            }),
          getThreadShell: () => Effect.succeed({ title: "Fix the login bug" } as never),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.fromQueue(threadEvents),
          getTimelinePage: () =>
            Effect.sync(() => ({
              items: [...transcript],
              totalItems: transcript.length,
              hasMore: false,
              hasEarlier: false,
            })),
        },
      );
    });

  /** Bob sends a kind 4010 and waits for the host's answer to it. */
  const bobActs = (
    fake: FakeRelay,
    groupId: string,
    action: string,
    text?: string,
    createdAt = NOW,
  ) =>
    Effect.gen(function* () {
      const bob = yield* bobConnection(fake);
      const event = signEvent(BOB_KEY, {
        kind: KIND.threadAction,
        created_at: createdAt,
        tags: [
          ["h", groupId],
          ["action", action],
        ],
        content: JSON.stringify(text === undefined ? {} : { text }),
      });
      yield* bob.publish(event);
      const answer = yield* fake.next(
        (e) => e.kind === KIND.threadActivity && e.content.includes(event.id),
      );
      return JSON.parse(answer.content) as { outcome: string; reason?: string };
    });

  it.effect("lists share targets from the relay, for a new thread and then the shared one", () =>
    withHost(true, ({ fake }) =>
      Effect.gen(function* () {
        const host = yield* TeamRelayHost.TeamRelayHost;
        const before = yield* host.sharing(threadId);
        expect(before.candidates).toEqual({
          people: [{ id: "p-bob", displayName: "Bob" }],
          groups: [{ id: "g-1", name: "Design" }],
          channels: [{ id: "c-1", name: "launch" }],
        });
        expect(before.caps?.member).toBe("prompt");
        yield* host.shareAction({
          _tag: "share",
          threadId,
          subjectType: "person",
          subjectId: "p-bob",
          level: "view",
        });
        const after = yield* host.sharing(threadId);
        expect(after.people).toEqual([{ personId: "p-bob", displayName: "Bob", level: "view" }]);
        expect(fake.shareTargetCalls).toEqual([[], [TeamRelayHost.threadGroupId(HOST, threadId)]]);
      }),
    ),
  );

  it.effect(
    "registers its host key, mirrors the thread, and runs a prompt from a prompt-level share",
    () => {
      return withHost(true, ({ fake, dispatched, threadEvents }) =>
        Effect.gen(function* () {
          const host = yield* TeamRelayHost.TeamRelayHost;
          yield* host.shareAction({
            _tag: "share",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
            level: "prompt",
          });
          const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
          const created = fake.events.find((e) => e.kind === KIND.groupCreate && e.pubkey === HOST);
          expect(created?.tags).toContainEqual(["t3_thread"]);
          expect(tagValue(created!, "h")).toBe(groupId);
          expect((yield* host.sharing(threadId)).shares).toEqual([
            { subjectType: "person", subjectId: "p-bob", level: "prompt" },
          ]);

          yield* Queue.offer(threadEvents, {
            sequence: 1,
            commandId: null,
            event: {
              type: "message.updated",
              payload: { id: "m-1", role: "assistant", text: "Done.", streaming: false },
            },
          } as unknown as OrchestrationV2StoredEvent);
          // Heartbeats share the kind; the mirrored message is the first other activity.
          const mirrored = yield* fake.next(
            (e) =>
              e.kind === KIND.threadActivity &&
              e.pubkey === HOST &&
              !tagValues(e, "t").includes("t3-host"),
          );
          expect(JSON.parse(mirrored.content)).toMatchObject({
            _tag: "message",
            messageId: "m-1",
            text: "Done.",
          });

          expect(yield* bobActs(fake, groupId, "send_prompt", "please add a test")).toMatchObject({
            outcome: "done",
          });
          expect(dispatched).toEqual([
            expect.objectContaining({
              type: "message.dispatch",
              threadId,
              text: "please add a test",
            }),
          ]);
        }),
      );
    },
  );

  it.effect("sends what the thread already said when it's shared, once, at its own times", () =>
    withHost(true, ({ fake, transcript, threadEvents }) =>
      Effect.gen(function* () {
        const host = yield* TeamRelayHost.TeamRelayHost;
        const share = (level: "view" | "prompt") =>
          host.shareAction({
            _tag: "share",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
            level,
          });
        const sent = () =>
          fake.events
            .flatMap((e) =>
              e.kind === KIND.threadActivity && !tagValues(e, "t").includes("t3-host")
                ? [{ at: e.created_at, ...(JSON.parse(e.content) as { messageId: string }) }]
                : [],
            )
            .toSorted((a, b) => a.at - b.at);
        const finished = (e: NostrEvent) => tagValues(e, "t").includes("t3-transcript");
        transcript.push(
          timelineItem("user_message", "m-1", "Why does login fail?", NOW - 3600),
          // Two in one second still read in the thread's order.
          timelineItem("assistant_message", "m-2", "Looking.", NOW - 60),
          timelineItem("assistant_message", "m-3", "A stale cookie.", NOW - 60),
          timelineItem("assistant_message", "m-4", "Fix", NOW, true),
        );
        yield* share("view");
        yield* fake.next(finished);
        expect(sent()).toMatchObject([
          { messageId: "m-1", role: "user", text: "Why does login fail?", at: NOW - 3600 },
          { messageId: "m-2", role: "assistant", text: "Looking.", at: NOW - 61 },
          { messageId: "m-3", role: "assistant", text: "A stale cookie.", at: NOW - 60 },
        ]);

        // The message that was still streaming arrives when it finishes; a new share sends nothing twice.
        const finishes = (id: string, text: string) =>
          Queue.offer(threadEvents, {
            sequence: 1,
            commandId: null,
            event: {
              type: "message.updated",
              payload: { id, role: "assistant", text, streaming: false },
            },
          } as unknown as OrchestrationV2StoredEvent).pipe(
            Effect.andThen(fake.next((e) => e.content.includes(`"${id}"`))),
          );
        yield* finishes("m-4", "Fixed.");
        transcript.splice(3, 1, timelineItem("assistant_message", "m-4", "Fixed.", NOW));
        yield* fake.drop(HOST);
        for (let i = 0; i < 5; i++) yield* Effect.yieldNow;
        yield* share("prompt");
        yield* finishes("m-5", "Tests pass.");
        expect(sent().map((entry) => entry.messageId)).toEqual(["m-1", "m-2", "m-3", "m-4", "m-5"]);
      }),
    ),
  );

  it.effect("tells the owner's open app about a comment on their thread", () =>
    withHost(true, ({ fake }) =>
      Effect.gen(function* () {
        const host = yield* TeamRelayHost.TeamRelayHost;
        const chat = yield* TeamRelayChat.TeamRelayChat;
        yield* host.shareAction({
          _tag: "share",
          threadId,
          subjectType: "person",
          subjectId: "p-bob",
          level: "comment",
        });
        const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
        const live = yield* Queue.unbounded<TeamRelayChatEvent>();
        yield* chat.subscribe({ conversation: null }).pipe(
          Stream.runForEach((event) => Queue.offer(live, event)),
          Effect.forkScoped,
        );
        const thread = chat.overview.pipe(
          Effect.map((view) => view.channels.find((c) => c.groupId === groupId)),
        );
        expect((yield* thread)?.lastMessage).toBeUndefined();
        const bob = yield* bobConnection(fake);
        yield* bob.publish(
          signEvent(BOB_KEY, {
            kind: KIND.chat,
            created_at: NOW + 1,
            tags: [["h", groupId]],
            content: "Nice",
          }),
        );
        expect(yield* Queue.take(live)).toEqual({ _tag: "overviewChanged" });
        expect(yield* thread).toMatchObject({
          owner: true,
          unreadCount: 1,
          lastMessage: { text: "Nice" },
        });
      }),
    ),
  );

  it.effect("runs a collaborator's stored action once, never again after a reconnect", () =>
    withHost(true, ({ fake, dispatched }) =>
      Effect.gen(function* () {
        const host = yield* TeamRelayHost.TeamRelayHost;
        yield* host.shareAction({
          _tag: "share",
          threadId,
          subjectType: "person",
          subjectId: "p-bob",
          level: "full",
        });
        const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
        const stops = () => dispatched.filter((command) => command.type === "thread.stop");
        const reconnect = Effect.gen(function* () {
          yield* fake.drop(HOST);
          for (let i = 0; i < 5; i++) yield* Effect.yieldNow;
          yield* host.connect;
        });
        expect(yield* bobActs(fake, groupId, "interrupt")).toMatchObject({ outcome: "done" });
        expect(stops()).toHaveLength(1);
        // A quick reconnect redelivers the interrupt inside the clock-skew window.
        yield* reconnect;
        // Later, the relay replays it again, now long stale.
        yield* TestClock.adjust("10 minutes");
        yield* reconnect;
        expect(yield* bobActs(fake, groupId, "interrupt", undefined, NOW + 600)).toMatchObject({
          outcome: "done",
        });
        expect(stops()).toHaveLength(2);
        // One the relay delivers live but that was signed long ago is refused too.
        yield* TestClock.adjust("10 minutes");
        expect(
          yield* bobActs(fake, groupId, "interrupt", undefined, NOW + 1200 - 301),
        ).toMatchObject({ outcome: "refused" });
        expect(stops()).toHaveLength(2);
      }),
    ),
  );

  it.effect("runs an action that arrives before the grant covering it", () =>
    withHost(false, ({ fake, dispatched }) =>
      Effect.gen(function* () {
        const host = yield* TeamRelayHost.TeamRelayHost;
        // Shares the thread with a group, which grants Bob nothing yet.
        yield* host.shareAction({
          _tag: "share",
          threadId,
          subjectType: "group",
          subjectId: "g-1",
          level: "view",
        });
        const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
        const bob = yield* bobConnection(fake);
        const event = signEvent(BOB_KEY, {
          kind: KIND.threadAction,
          created_at: NOW,
          tags: [
            ["h", groupId],
            ["action", "interrupt"],
          ],
          content: "{}",
        });
        yield* bob.publish(event);
        yield* host.shareAction({
          _tag: "share",
          threadId,
          subjectType: "person",
          subjectId: "p-bob",
          level: "full",
        });
        const answer = yield* fake.next(
          (e) => e.kind === KIND.threadActivity && e.content.includes(event.id),
        );
        expect(JSON.parse(answer.content)).toMatchObject({ outcome: "done" });
        expect(dispatched.filter((command) => command.type === "thread.stop")).toHaveLength(1);
      }),
    ),
  );

  it.effect(
    "refuses an action above the sender's grant even when the relay lets it through",
    () => {
      return withHost(false, ({ fake, dispatched }) =>
        Effect.gen(function* () {
          const host = yield* TeamRelayHost.TeamRelayHost;
          yield* host.shareAction({
            _tag: "share",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
            level: "view",
          });
          const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
          const answer = yield* bobActs(fake, groupId, "send_prompt", "rm -rf /");
          expect(answer).toMatchObject({ outcome: "refused" });
          expect(dispatched).toEqual([]);
          // Revoking counts on the next action: a later prompt is refused too.
          yield* host.shareAction({
            _tag: "share",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
            level: "prompt",
          });
          yield* host.shareAction({
            _tag: "unshare",
            threadId,
            subjectType: "person",
            subjectId: "p-bob",
          });
          expect(yield* bobActs(fake, groupId, "send_prompt", "again")).toMatchObject({
            outcome: "refused",
          });
          expect(dispatched).toEqual([]);
        }),
      );
    },
  );
});

describe("TeamRelayBots", () => {
  const bot = (kind: "personal" | "team", enabled = true): Bot =>
    ({
      id: BotId.make(kind === "personal" ? "bot:pal" : "bot:helper"),
      name: kind === "personal" ? "Pal" : "Helper",
      kind,
      enabled,
      wake: { mentions: true, directMessages: true, routines: false },
      gateway: { name: "ops" },
    }) as Bot;

  /** BotService's side, as the adapter sees it: wakes, and answers only from `turnAsker`. */
  const makeWaker = Effect.gen(function* () {
    const wakes = yield* Queue.unbounded<BotWakeInput>();
    const answers: Array<{
      readonly askerId: string;
      readonly decision: string;
      readonly writeWindow?: string;
    }> = [];
    const endedWindows: Array<{ readonly askerId: string; readonly grantId: string }> = [];
    const turnAsker = { id: "p-bob" };
    /** The bots BotService has saved, as its `list` returns them. */
    const saved = new Map<string, Bot>();
    const listing = { fails: false };
    const waker: TeamRelayBots.BotWaker = {
      list: () =>
        listing.fails
          ? Effect.fail(new BotError({ reason: "disabled-in-settings", message: "Bots are off." }))
          : Effect.sync(() => ({ bots: [...saved.values()] })),
      wake: (input) =>
        Queue.offer(wakes, input).pipe(
          Effect.as({
            threadId: ThreadId.make(`thread:bot:${input.conversationKey}`),
            conversationKey: input.conversationKey,
          }),
        ),
      answerApproval: (input) =>
        input.asker.id === turnAsker.id
          ? Effect.sync(
              () =>
                void answers.push({
                  askerId: input.asker.id,
                  decision: input.decision,
                  ...(input.writeWindow === undefined ? {} : { writeWindow: input.writeWindow }),
                }),
            )
          : Effect.fail(
              new BotError({
                reason: "invalid",
                message: "Only the person who asked can answer this request.",
              }),
            ),
      endWriteGrant: (input) =>
        Effect.sync(() => {
          endedWindows.push({ askerId: input.asker?.id ?? "owner", grantId: input.grantId });
          return { grants: [] };
        }),
    };
    return { wakes, answers, endedWindows, turnAsker, waker, saved, listing };
  });

  const withBots = <A, E>(
    options: { readonly checkLevels: boolean },
    body: (harness: {
      readonly fake: FakeRelay;
      readonly waker: Effect.Success<typeof makeWaker>;
      readonly bots: TeamRelayBots.TeamRelayBots["Service"];
    }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>> | Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const waker = yield* makeWaker;
      return yield* withRelay(
        options,
        (fake) =>
          Effect.gen(function* () {
            const bots = yield* TeamRelayBots.TeamRelayBots;
            yield* bots.start(waker.waker);
            return yield* body({ fake, waker, bots });
          }),
        {
          getThreadShell: () => Effect.succeed({ title: "Bot chat" } as never),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.never,
        },
      );
    });

  /** BotService saved the bot, then told its channels. */
  const save = (
    bots: TeamRelayBots.TeamRelayBots["Service"],
    waker: Effect.Success<typeof makeWaker>,
    saved: Bot,
  ) =>
    Effect.suspend(() => {
      waker.saved.set(saved.id, saved);
      return bots.channel.botChanged!({ _tag: "saved", bot: saved });
    });

  const botKeyOf = (fake: FakeRelay, kind: "personal" | "team") =>
    [...fake.bots].find(([, b]) => b.kind === kind)![0];

  /** Someone's own client posts a kind 9 and the relay takes it. */
  const post = (
    fake: FakeRelay,
    secretKey: Uint8Array,
    groupId: string,
    content: string,
    tags: ReadonlyArray<ReadonlyArray<string>> = [],
  ) =>
    Effect.gen(function* () {
      const connection = yield* bobConnection(fake, secretKey);
      const event = signEvent(secretKey, {
        kind: KIND.chat,
        created_at: NOW,
        tags: [["h", groupId], ...tags],
        content,
      });
      yield* connection.publish(event);
      return event;
    });

  const auditOutcomes = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly outcome: string;
    }>`SELECT outcome FROM bot_audit ORDER BY audit_id`;
  });

  it.effect("registers a bot on this host with proof it holds its key, and a bot profile", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        yield* save(bots, waker, bot("personal"));
        const pal = botKeyOf(fake, "personal");
        expect(fake.bots.get(pal)).toEqual({
          name: "Pal",
          ownerId: "p-alice",
          kind: "personal",
          host: HOST,
          state: "live",
        });
        const profile = fake.events.find((e) => e.kind === KIND.profile && e.pubkey === pal);
        expect(JSON.parse(profile!.content)).toEqual({ name: "Pal", bot: true });
        const chat = yield* TeamRelayChat.TeamRelayChat;
        expect((yield* chat.overview).people).toContainEqual({
          pubkey: pal,
          displayName: "Pal",
          bot: true,
          botCanJoinChannels: false,
        });
      }),
    ),
  );

  it.effect("keeps bots up when BotService can't list them, and stops one deleted meanwhile", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        yield* save(bots, waker, bot("personal"));
        const pal = botKeyOf(fake, "personal");
        waker.listing.fails = true;
        yield* bots.reconcile;
        expect(fake.bots.get(pal)?.state).toBe("live");
        waker.listing.fails = false;
        waker.saved.clear();
        yield* bots.reconcile;
        expect(fake.bots.get(pal)?.state).toBe("disabled");
      }),
    ),
  );

  it.effect("a DM wakes a personal bot only from its owner", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        yield* save(bots, waker, bot("personal"));
        const pal = botKeyOf(fake, "personal");
        const chat = yield* TeamRelayChat.TeamRelayChat;
        // The real relay keeps anyone else out of a personal bot's DMs; the host checks anyway.
        const bob = yield* bobConnection(fake);
        yield* bob.publish(
          signEvent(BOB_KEY, {
            kind: KIND.groupCreate,
            created_at: NOW,
            tags: [["h", "dm-bob-pal"], ["dm"], ["p", pal]],
            content: "",
          }),
        );
        yield* post(fake, BOB_KEY, "dm-bob-pal", "do my bidding");
        const { groupId } = yield* chat.act({ _tag: "startDm", people: [pal] });
        yield* chat.act({ _tag: "post", groupId: groupId!, content: "what's on today?" });
        const woke = yield* Queue.take(waker.wakes);
        expect(woke).toMatchObject({
          botId: "bot:pal",
          channel: "team-relay",
          conversationKey: groupId,
          asker: {
            channel: "team-relay",
            id: "p-alice",
            displayName: "Alice",
            email: "x@x.test",
            verifiedOwnerDm: true,
          },
          text: "what's on today?",
        });
        expect(yield* Queue.size(waker.wakes)).toBe(0);
        expect((yield* auditOutcomes).map((row) => row.outcome)).toContain("refused-not-owner");
      }),
    ),
  );

  it.effect("wakes a team bot through chat only after adding it to the channel", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        yield* save(bots, waker, bot("team"));
        const helper = botKeyOf(fake, "team");
        const chat = yield* TeamRelayChat.TeamRelayChat;
        expect((yield* chat.overview).people.some((p) => p.pubkey === helper)).toBe(false);
        fake.approveBot(helper);
        // The host hasn't signed in and published a profile yet.
        expect((yield* chat.overview).people).toContainEqual({
          pubkey: helper,
          displayName: "Helper",
          bot: true,
          botCanJoinChannels: true,
        });
        yield* save(bots, waker, bot("team"));
        const groupId = (yield* chat.act({ _tag: "createChannel", name: "Release", private: true }))
          .groupId!;
        const rootId = (yield* chat.act({ _tag: "post", groupId, content: "ship?" })).eventId!;
        const mention = chat.act({
          _tag: "post",
          groupId,
          content: "@Helper review",
          rootId,
          mentions: [helper, helper],
        });
        expect(yield* Effect.flip(mention)).toMatchObject({ reason: "refused" });
        yield* chat.act({ _tag: "putUser", groupId, people: [helper] });
        const asked = yield* mention;
        expect(
          tagValues(
            fake.events.find((event) => event.id === asked.eventId)!,
            "p",
          ),
        ).toEqual([helper]);
        expect(yield* Queue.take(waker.wakes)).toMatchObject({
          conversationKey: `${groupId}/${rootId}`,
          wakeId: asked.eventId,
          asker: { id: "p-alice" },
        });
        yield* chat.act({ _tag: "removeUser", groupId, pubkey: helper });
        expect(yield* Effect.flip(mention)).toMatchObject({ reason: "refused" });
      }),
    ),
  );

  it.effect("wakes only on a fresh, signed, non-broadcast message, and keeps it as proof", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        yield* save(bots, waker, bot("team"));
        const helper = botKeyOf(fake, "team");
        fake.approveBot(helper);
        yield* save(bots, waker, bot("team"));
        const bob = yield* bobConnection(fake);
        yield* bob.publish(
          signEvent(BOB_KEY, {
            kind: KIND.groupCreate,
            created_at: NOW,
            tags: [["h", "launch"]],
            content: "",
          }),
        );
        yield* fake.addMember("launch", helper);
        const mentionAt = (createdAt: number, content: string, extra: Array<Array<string>> = []) =>
          bob.publish(
            signEvent(BOB_KEY, {
              kind: KIND.chat,
              created_at: createdAt,
              tags: [["h", "launch"], ["p", helper], ...extra],
              content,
            }),
          );
        // A replayed old message (the subscription's `since` drops it here), one dated ahead of
        // this host, and an @here never wake it.
        yield* mentionAt(NOW - WAKE_MAX_AGE_SECONDS - 1, "@Helper old news");
        yield* mentionAt(NOW + WAKE_MAX_FUTURE_SECONDS + 60, "@Helper from the future");
        yield* mentionAt(NOW, "@here @Helper everyone look", [["broadcast", "here"]]);
        const asked = yield* post(fake, BOB_KEY, "launch", "@Helper ship it?", [["p", helper]]);
        const woke = yield* Queue.take(waker.wakes);
        expect(woke.wakeId).toBe(asked.id);
        expect(yield* Queue.size(waker.wakes)).toBe(0);
        // The proof is Bob's own signed message, which the gateway checks against his key.
        const proof = verifyWakeProof(woke.wakeProof!);
        expect(proof).toMatchObject({ id: asked.id, pubkey: BOB, content: "@Helper ship it?" });
        const outcomes = (yield* auditOutcomes).map((row) => row.outcome);
        expect(outcomes).toContain("refused-future-wake");
      }),
    ),
  );

  it.effect("a listed team bot answers someone it doesn't name once, politely, and logs each", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        const listed: Bot = {
          ...bot("team"),
          access: { mode: "listed", people: [] },
        };
        yield* save(bots, waker, listed);
        const helper = botKeyOf(fake, "team");
        fake.approveBot(helper);
        yield* save(bots, waker, listed);
        const bob = yield* bobConnection(fake);
        yield* bob.publish(
          signEvent(BOB_KEY, {
            kind: KIND.groupCreate,
            created_at: NOW,
            tags: [["h", "launch"]],
            content: "",
          }),
        );
        yield* fake.addMember("launch", helper);
        yield* post(fake, BOB_KEY, "launch", "@Helper merge upstream", [["p", helper]]);
        yield* post(fake, BOB_KEY, "launch", "@Helper please?", [["p", helper]]);
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const { groupId } = yield* chat.act({ _tag: "startDm", people: [helper] });
        yield* chat.act({ _tag: "post", groupId: groupId!, content: "sync now" });
        // The owner is always an operator, listed or not.
        expect(yield* Queue.take(waker.wakes)).toMatchObject({
          asker: { id: "p-alice", verifiedOwnerDm: true },
        });
        expect(yield* Queue.size(waker.wakes)).toBe(0);
        const refusals = fake.events.filter(
          (event) => event.pubkey === helper && event.content.startsWith("Sorry, I only work"),
        );
        expect(refusals).toHaveLength(1);
        const outcomes = (yield* auditOutcomes).map((row) => row.outcome);
        expect(outcomes.filter((outcome) => outcome === "refused-not-listed")).toHaveLength(2);
      }),
    ),
  );

  it.effect("a mention wakes a team bot, and its reply carries the root and a thread link", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        yield* save(bots, waker, bot("team"));
        const helper = botKeyOf(fake, "team");
        expect(fake.bots.get(helper)?.state).toBe("pending");
        fake.approveBot(helper);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO trusphere_gateway_client
          (id, base_url, trusphere_bot_id, client_id, mcp_url, token_url, subject_token_type,
            provisioned_at)
          VALUES (1, 'https://example.test', 'helper', 'helper', '/mcp', '/token',
            'urn:test:asker-email', 'now')`;
        const { gateway: _manual, ...managed } = bot("team");
        yield* save(bots, waker, managed);
        const bob = yield* bobConnection(fake);
        yield* bob.publish(
          signEvent(BOB_KEY, {
            kind: KIND.groupCreate,
            created_at: NOW,
            tags: [["h", "launch"]],
            content: "",
          }),
        );
        yield* fake.addMember("launch", helper);
        yield* post(fake, BOB_KEY, "launch", "no mention, no wake");
        const asked = yield* post(fake, BOB_KEY, "launch", "@Helper ship it?", [["p", helper]]);
        const woke = yield* Queue.take(waker.wakes);
        expect(woke).toMatchObject({
          botId: "bot:helper",
          conversationKey: `launch/${asked.id}`,
          asker: { id: "p-bob", email: "bob@x.test" },
          wakeId: asked.id,
        });
        const threadId = ThreadId.make(`thread:bot:launch/${asked.id}`);
        const botThread = TeamRelayHost.threadGroupId(HOST, threadId);
        const created = yield* fake.next(
          (e) => e.kind === KIND.groupCreate && tagValue(e, "h") === botThread,
        );
        expect(created.tags).toContainEqual(["bot", helper]);
        // Shared with the asker at prompt, so they can read it and answer its Yes/No.
        yield* fake.next(
          (e) =>
            e.kind === KIND.threadGrant &&
            tagValue(e, "h") === botThread &&
            tagValue(e, "p") === BOB &&
            tagValue(e, "level") === "prompt",
        );

        yield* bots.channel.reply({
          botId: BotId.make("bot:helper"),
          conversationKey: `launch/${asked.id}`,
          threadId,
          text: "Shipped.",
          wakeId: asked.id,
          asker: woke.asker,
        });
        const answer = yield* fake.next((e) => e.kind === KIND.chat && e.pubkey === helper);
        // The text is the bot's own; the tag says an AI posted it, and for whom.
        expect(answer.content).toBe("Shipped.");
        expect(answer.tags).toContainEqual(["ai", "bot", woke.asker.displayName]);
        expect(answer.tags).toContainEqual(["e", asked.id, "", "root"]);
        expect(answer.tags).toContainEqual(["t3_thread", botThread]);
        const chat = yield* TeamRelayChat.TeamRelayChat;
        expect((yield* chat.overview).channels.find((c) => c.groupId === botThread)).toMatchObject({
          botThread: true,
        });
        expect(answer.tags).toContainEqual(["also", "channel"]);

        // A relay that includes email and role needs no directory lookup.
        fake.people.get(BOB)!.orgRole = "member";
        fake.people.get(BOB)!.email = "current@x.test";
        // A broadcast in a known thread must not trigger the implicit follow-up wake.
        yield* post(fake, BOB_KEY, "launch", "@here", [
          ["e", asked.id, "", "root"],
          ["broadcast", "here"],
        ]);
        const followUp = yield* post(fake, BOB_KEY, "launch", "and the docs?", [
          ["e", asked.id, "", "root"],
        ]);
        expect(yield* Queue.take(waker.wakes)).toMatchObject({
          conversationKey: `launch/${asked.id}`,
          text: "and the docs?",
          asker: { id: "p-bob", email: "current@x.test" },
        });
        yield* bots.channel.reply({
          botId: BotId.make("bot:helper"),
          threadId,
          conversationKey: `launch/${asked.id}`,
          text: "Updated.",
          wakeId: followUp.id,
          asker: woke.asker,
        });
        const threaded = yield* fake.next(
          (e) => e.kind === KIND.chat && e.pubkey === helper && e.id !== answer.id,
        );
        expect(threaded.tags).not.toContainEqual(["also", "channel"]);
        expect(fake.shareTargetCalls).toEqual([[]]);

        // An unlisted guest with the same display name cannot act as Bob.
        fake.people.set(BOB_LAPTOP, { id: "p-guest", name: "Bob", confidential: false });
        yield* fake.addMember("launch", "p-guest");
        yield* post(fake, BOB_LAPTOP_KEY, "launch", "@Helper hello", [["p", helper]]);
        expect((yield* Queue.take(waker.wakes)).asker).toEqual({
          channel: "team-relay",
          id: "p-guest",
          displayName: "Bob",
        });
      }),
    ),
  );

  /** Bob's team bot conversation, with an approval asked of him in it. */
  const askedApproval = (
    fake: FakeRelay,
    waker: Effect.Success<typeof makeWaker>,
    bots: TeamRelayBots.TeamRelayBots["Service"],
    writeWindows?: ReadonlyArray<"once" | "15m" | "1h" | "4h">,
  ) =>
    Effect.gen(function* () {
      yield* save(bots, waker, bot("team"));
      const helper = botKeyOf(fake, "team");
      fake.approveBot(helper);
      yield* save(bots, waker, bot("team"));
      const bob = yield* bobConnection(fake);
      yield* bob.publish(
        signEvent(BOB_KEY, {
          kind: KIND.groupCreate,
          created_at: NOW,
          tags: [["h", "launch"]],
          content: "",
        }),
      );
      yield* fake.addMember("launch", helper);
      yield* fake.addMember("launch", "p-alice");
      const asked = yield* post(fake, BOB_KEY, "launch", "deploy", [["p", helper]]);
      yield* Queue.take(waker.wakes);
      const threadId = ThreadId.make(`thread:bot:launch/${asked.id}`);
      const botThread = TeamRelayHost.threadGroupId(HOST, threadId);
      yield* fake.next((e) => e.kind === KIND.threadGrant && tagValue(e, "p") === BOB);
      yield* bots.channel.askApproval({
        botId: BotId.make("bot:helper"),
        asker: { channel: "team-relay", id: "p-bob", displayName: "Bob" },
        threadId,
        request: { id: "request-1", kind: "command" } as never,
        summary: 'mcp__ops__deploy: {"service":"web"}',
        ...(writeWindows === undefined ? {} : { writeWindows }),
      });
      const question = yield* fake.next(
        (e) => e.kind === KIND.chat && e.pubkey === helper && tagValue(e, "approval") !== undefined,
      );
      return { helper, threadId, botThread, question };
    });

  const answer = (
    fake: FakeRelay,
    secretKey: Uint8Array,
    botThread: string,
    action = "answer_approval",
    payload: object = { requestId: "request-1", decision: "accept" },
  ) =>
    Effect.gen(function* () {
      const connection = yield* bobConnection(fake, secretKey);
      const event = signEvent(secretKey, {
        kind: KIND.threadAction,
        created_at: NOW,
        tags: [
          ["h", botThread],
          ["action", action],
        ],
        content: JSON.stringify(payload),
      });
      const published = yield* connection.publish(event).pipe(Effect.exit);
      if (published._tag === "Failure") return { outcome: "refused by the relay" };
      const result = yield* fake.next(
        (e) => e.kind === KIND.threadActivity && e.content.includes(event.id),
      );
      return JSON.parse(result.content) as { outcome: string; reason?: string };
    });

  it.effect("asks Yes/No in the conversation; only the turn's asker's answer counts", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        const { helper, botThread, question } = yield* askedApproval(fake, waker, bots);
        expect(question.tags).toContainEqual(["approval", botThread, "request-1"]);
        expect(question.tags).toContainEqual(["p", BOB]);
        // The asker sees what they are approving, as T3's approval card says it.
        expect(question.content).toBe(
          'Bob, may I go ahead with mcp__ops__deploy: {"service":"web"}? Answer Yes or No; no answer in 10 minutes is No.',
        );
        expect(question.tags).toContainEqual(["ai", "bot", "Bob"]);
        // Clients see who's a bot, and the question with the keys that may answer it.
        const chat = yield* TeamRelayChat.TeamRelayChat;
        expect((yield* chat.overview).people).toContainEqual({
          pubkey: helper,
          displayName: "Helper",
          bot: true,
          botCanJoinChannels: true,
        });
        const history = yield* chat.history({
          conversation: { _tag: "group", groupId: "launch" },
        });
        expect(history.messages.find((m) => m.id === question.id)?.approval).toEqual({
          groupId: botThread,
          requestId: "request-1",
          askers: [BOB],
        });
        // Alice owns the bot thread (full), but Bob asked this turn.
        expect(yield* answer(fake, ALICE_KEY, botThread)).toMatchObject({ outcome: "refused" });
        expect(waker.answers).toEqual([]);
        expect(yield* answer(fake, BOB_KEY, botThread)).toMatchObject({ outcome: "done" });
        expect(waker.answers).toEqual([{ askerId: "p-bob", decision: "accept" }]);
        // A prompt straight into the bot thread would run as the owner's turn.
        expect(
          yield* answer(fake, BOB_KEY, botThread, "send_prompt", { text: "rm -rf /" }),
        ).toMatchObject({ outcome: "refused" });
      }),
    ),
  );

  it.effect("offers an operator write windows; their pick and End now reach the bot", () =>
    withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        const { helper, threadId, botThread, question } = yield* askedApproval(fake, waker, bots, [
          "once",
          "15m",
          "1h",
        ]);
        expect(question.tags).toContainEqual(["t3_write_windows", "once", "15m", "1h"]);
        expect(question.content).toContain("Yes for a while");
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const conversation = { _tag: "group" as const, groupId: "launch" };
        const asked = (yield* chat.history({ conversation })).messages.find(
          (m) => m.id === question.id,
        );
        expect(asked?.approval?.writeWindows).toEqual(["once", "15m", "1h"]);

        expect(
          yield* answer(fake, BOB_KEY, botThread, "answer_approval", {
            requestId: "request-1",
            decision: "accept",
            writeWindow: "1h",
          }),
        ).toMatchObject({ outcome: "done" });
        expect(waker.answers).toEqual([
          { askerId: "p-bob", decision: "accept", writeWindow: "1h" },
        ]);

        const grant = {
          id: "ww_1",
          botId: BotId.make("bot:helper"),
          personId: "p-bob",
          displayName: "Bob",
          choice: "1h" as const,
          grantedAt: "2026-12-15T12:00:00.000Z",
          expiresAt: "2026-12-15T13:00:00.000Z",
          askerKey: "team-relay:p-bob",
          asker: { channel: "team-relay", id: "p-bob", displayName: "Bob" },
          threadId,
          requestId: "request-1",
          expiresAtMillis: Date.parse("2026-12-15T13:00:00.000Z"),
        };
        yield* bots.channel.writeWindowChanged!({ _tag: "opened", grant });
        const notice = yield* fake.next(
          (e) => e.pubkey === helper && tagValue(e, "t3_write_window") !== undefined,
        );
        const opened = (yield* chat.history({ conversation })).messages.find(
          (m) => m.id === notice.id,
        );
        expect(opened?.writeWindow).toEqual({
          groupId: botThread,
          grantId: "ww_1",
          holders: [BOB],
          expiresAt: Date.parse("2026-12-15T13:00:00.000Z") / 1000,
        });

        expect(
          yield* answer(fake, BOB_KEY, botThread, "answer_approval", { endWriteWindow: "ww_1" }),
        ).toMatchObject({ outcome: "done" });
        expect(waker.endedWindows).toEqual([{ askerId: "p-bob", grantId: "ww_1" }]);
      }),
    ),
  );

  it.effect("disabling stops wakes and replies, and prompt no longer answers in its thread", () =>
    // A relay that lets every action through: the host alone holds the line.
    withBots({ checkLevels: false }, ({ fake, waker, bots }) =>
      Effect.gen(function* () {
        const { helper, threadId, botThread } = yield* askedApproval(fake, waker, bots);
        yield* save(bots, waker, bot("team", false));
        expect(fake.bots.get(helper)?.state).toBe("disabled");
        const reply = yield* bots.channel
          .reply({
            botId: BotId.make("bot:helper"),
            conversationKey: "launch",
            threadId,
            text: "still here",
          })
          .pipe(Effect.exit);
        expect(reply._tag).toBe("Failure");
        yield* post(fake, BOB_KEY, "launch", "are you there?", [["p", helper]]);
        expect(yield* Queue.size(waker.wakes)).toBe(0);
        expect(yield* answer(fake, BOB_KEY, botThread)).toMatchObject({ outcome: "refused" });
        expect(waker.answers).toEqual([]);
        expect(fake.events.some((e) => e.pubkey === helper && e.content === "still here")).toBe(
          false,
        );
      }),
    ),
  );

  it.effect(
    "propagates trustworthy guest status from team-relay wakes and avoids assuming membership when omitted",
    () =>
      withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
        Effect.gen(function* () {
          yield* save(bots, waker, bot("team"));
          const helper = botKeyOf(fake, "team");
          fake.approveBot(helper);
          const { gateway: _manual, ...noGatewayTeamBot } = bot("team");
          yield* save(bots, waker, noGatewayTeamBot);

          const guestKey = new Uint8Array(32).fill(11);
          const guestPubkey = publicKeyOf(guestKey);
          const unknownKey = new Uint8Array(32).fill(12);
          const unknownPubkey = publicKeyOf(unknownKey);

          fake.people.get(BOB)!.orgRole = "member";
          fake.people.set(guestPubkey, {
            id: "p-ext-guest",
            name: "Taylor Guest",
            confidential: false,
            email: "guest@x.test",
          });
          fake.people.set(unknownPubkey, {
            id: "p-unknown-role",
            name: "Jordan Unspecified",
            confidential: false,
          });

          const bob = yield* bobConnection(fake);
          yield* bob.publish(
            signEvent(BOB_KEY, {
              kind: KIND.groupCreate,
              created_at: NOW,
              tags: [["h", "team-room"]],
              content: "",
            }),
          );
          yield* fake.addMember("team-room", helper);
          yield* fake.addMember("team-room", "p-ext-guest");
          yield* fake.addMember("team-room", "p-unknown-role");

          // 1. Relay-reported guest on TEAM_RELAY_BOT_CHANNEL resolves to guest identity.
          yield* post(fake, guestKey, "team-room", "@Helper help", [["p", helper]]);
          const guestWake = yield* Queue.take(waker.wakes);
          expect(guestWake.asker).toEqual({
            channel: "team-relay",
            id: "p-ext-guest",
            guest: true,
            displayName: "Taylor Guest",
          });
          const guestIdentity = yield* resolveBotTurnIdentity({
            botKind: "team",
            asker: guestWake.asker,
            isHelper: false,
            messageId: MessageId.make("msg-guest"),
            relay: Option.none(),
          });
          expect(guestIdentity.role).toBe("guest");
          expect(guestIdentity.trusphereGuest).toBe(true);
          expect(guestIdentity.ownerGatewayEligible).toBe(false);
          expect(guestIdentity.instruction).toContain(
            'guest requester, display name "Taylor Guest"',
          );
          expect(guestIdentity.instruction).toContain(
            "do not assume internal team membership or permissions",
          );

          // 2. Relay-reported org member on TEAM_RELAY_BOT_CHANNEL resolves as verified team member.
          yield* post(fake, BOB_KEY, "team-room", "@Helper status", [["p", helper]]);
          const memberWake = yield* Queue.take(waker.wakes);
          expect(memberWake.asker).toEqual({
            channel: "team-relay",
            id: "p-bob",
            guest: false,
            displayName: "Bob",
          });
          const memberIdentity = yield* resolveBotTurnIdentity({
            botKind: "team",
            asker: memberWake.asker,
            isHelper: false,
            messageId: MessageId.make("msg-member"),
            relay: Option.none(),
          });
          expect(memberIdentity.role).toBe("team");
          expect(memberIdentity.trusphereGuest).toBe(false);
          expect(memberIdentity.instruction).toContain(
            'team channel requester, display name "Bob"',
          );
          expect(memberIdentity.instruction).not.toContain("could not verify whether");

          // 3. When orgRole is omitted by the relay, guest is undefined and identity avoids assuming membership.
          yield* post(fake, unknownKey, "team-room", "@Helper question", [["p", helper]]);
          const unknownWake = yield* Queue.take(waker.wakes);
          expect(unknownWake.asker).toEqual({
            channel: "team-relay",
            id: "p-unknown-role",
            displayName: "Jordan Unspecified",
          });
          const unknownIdentity = yield* resolveBotTurnIdentity({
            botKind: "team",
            asker: unknownWake.asker,
            isHelper: false,
            messageId: MessageId.make("msg-unknown"),
            relay: Option.none(),
          });
          expect(unknownIdentity.role).toBe("team");
          expect(unknownIdentity.trusphereGuest).toBeUndefined();
          expect(unknownIdentity.instruction).toContain(
            "do not assume internal team membership or permissions",
          );
        }),
      ),
  );

  it.effect(
    "stops waking a personal bot over DM immediately after host sign-out or account change",
    () =>
      withBots({ checkLevels: true }, ({ fake, waker, bots }) =>
        Effect.gen(function* () {
          yield* save(bots, waker, bot("personal"));
          const pal = botKeyOf(fake, "personal");
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const { groupId } = yield* chat.act({ _tag: "startDm", people: [pal] });
          yield* chat.act({ _tag: "post", groupId: groupId!, content: "before sign-out" });
          const firstWake = yield* Queue.take(waker.wakes);
          expect(firstWake.asker.verifiedOwnerDm).toBe(true);

          // Host signs out (unbound host key -> 403 on whoami) while Alice still posts from another device.
          yield* Queue.takeAll(fake.whoamiAttempts);
          const aliceRecord = fake.people.get(ALICE)!;
          fake.people.set(ALICE_LAPTOP, aliceRecord);
          fake.people.delete(ALICE);
          yield* post(fake, ALICE_LAPTOP_KEY, groupId!, "after sign-out");
          expect(yield* Queue.take(fake.whoamiAttempts)).toBe("unsigned");

          // Host binds a different TruSphere account: Alice's old account can no longer wake the bot.
          fake.people.set(ALICE, { id: "p-switched", name: "Switched Owner", confidential: false });
          yield* fake.addMember(groupId!, "p-switched");
          yield* post(fake, ALICE_LAPTOP_KEY, groupId!, "from old owner after switch");
          expect(yield* Queue.take(fake.whoamiAttempts)).toBe("p-switched");

          // Verify the new live owner can still wake, and neither stale DM woke the bot.
          yield* post(fake, ALICE_KEY, groupId!, "from new owner");
          const secondWake = yield* Queue.take(waker.wakes);
          expect(secondWake.text).toBe("from new owner");
          expect(secondWake.asker.id).toBe("p-switched");
          expect(secondWake.asker.verifiedOwnerDm).toBe(true);
          expect(yield* Queue.size(waker.wakes)).toBe(0);
          const outcomes = (yield* auditOutcomes).map((row) => row.outcome);
          expect(outcomes).toContain("refused-owner-unverified");
          expect(outcomes).toContain("refused-not-owner");
        }),
      ),
  );
});

describe("Thread invites", () => {
  const threadId = ThreadId.make("thread-1");
  const withInvites = <A, E>(
    body: (harness: {
      readonly fake: FakeRelay;
      /** Set false to delete the thread locally. */
      readonly thread: { exists: boolean };
    }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeLayer>> | Scope.Scope>,
  ) =>
    Effect.gen(function* () {
      const thread = { exists: true };
      return yield* withRelay(
        { checkLevels: true, carol: true },
        (fake) => body({ fake, thread }),
        {
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
          getThreadShell: () =>
            Effect.sync(() =>
              thread.exists ? ({ title: "Fix the login bug", branch: "fix/login" } as never) : null,
            ),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.never,
          getTimelinePage: () =>
            Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
        },
      );
    });

  /** The newest invite message posted. */
  const lastInvite = (fake: FakeRelay) =>
    fake.events.findLast((e) => e.kind === KIND.chat && parseInvite(e) !== null)!;

  /** Someone's own server asking to join, as `redeemThreadInvite` sends it. */
  const asks = (fake: FakeRelay, key: Uint8Array, invite: NostrEvent, createdAt = NOW) =>
    Effect.gen(function* () {
      const connection = yield* bobConnection(fake, key);
      const request = signEvent(key, {
        kind: KIND.reaction,
        created_at: createdAt,
        tags: redeemTags(parseInvite(invite)!),
        content: "+",
      });
      yield* connection.publish(request);
      return request;
    });

  /** The owner's answer to a request, after its server catches up. */
  const answerTo = (fake: FakeRelay, request: NostrEvent) =>
    Effect.gen(function* () {
      yield* (yield* TeamRelayThreadInvites.TeamRelayThreadInvites).catchUp;
      const answer = fake.events.find(
        (e) =>
          e.kind === KIND.reaction && e.pubkey === ALICE && tagValues(e, "e").includes(request.id),
      );
      return answer?.tags.find((t) => t[0] === "t3_thread_invite_result")?.slice(2);
    });

  const channelWith = (members: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const chat = yield* TeamRelayChat.TeamRelayChat;
      const { groupId } = yield* chat.act({ _tag: "createChannel", name: "Eng", private: true });
      yield* chat.act({ _tag: "putUser", groupId: groupId!, people: [...members] });
      return groupId!;
    });

  it.effect("grants nothing until an invitee asks, then their level, never lowering one", () =>
    withInvites(({ fake }) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const invites = yield* TeamRelayThreadInvites.TeamRelayThreadInvites;
        const host = yield* TeamRelayHost.TeamRelayHost;
        const dm = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
        yield* invites.act({
          _tag: "invite",
          threadId,
          conversation: dm,
          level: "comment",
          project: "trusphere-api",
          note: "Come watch",
          expiresInSeconds: null,
        });
        const invite = lastInvite(fake);
        const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
        expect(invite.content).toBe(
          'Come watch\n\nInvited this conversation to the thread "Fix the login bug" in The Hub (View & comment). Join from Ping in The Hub.',
        );
        expect(fake.shares.get(groupId)?.size ?? 0).toBe(0);

        const request = yield* asks(fake, BOB_KEY, invite);
        expect(yield* answerTo(fake, request)).toEqual(["joined"]);
        expect(fake.shares.get(groupId)?.get("p-bob")).toBe("comment");

        const page = yield* chat.history({ conversation: { _tag: "group", groupId: dm } });
        expect(page.messages.at(-1)?.threadInvite).toMatchObject({
          groupId,
          level: "comment",
          scope: "conversation",
          title: "Fix the login bug",
          project: "trusphere-api · fix/login",
          note: "Come watch",
          threadId,
          state: "open",
          expiresAt: null,
          invitees: [BOB],
          redemptions: [{ pubkey: BOB, outcome: "joined" }],
        });
        // The request and answer aren't shown as reactions.
        expect(page.messages.at(-1)?.reactions).toBeUndefined();

        // A direct share above the invite's level survives asking again.
        yield* host.shareAction({
          _tag: "share",
          threadId,
          subjectType: "person",
          subjectId: "p-bob",
          level: "prompt",
        });
        yield* TestClock.adjust("1 second");
        const again = yield* asks(fake, BOB_KEY, invite, NOW + 1);
        expect(yield* answerTo(fake, again)).toEqual(["joined"]);
        expect(fake.shares.get(groupId)?.get("p-bob")).toBe("prompt");
        expect((yield* invites.list(threadId))[0]).toMatchObject({
          conversation: dm,
          invitees: 1,
          joined: 1,
          state: "open",
        });
      }),
    ),
  );

  it.effect("refuses a request after expiry, and any after the owner revokes the invite", () =>
    withInvites(({ fake }) =>
      Effect.gen(function* () {
        const invites = yield* TeamRelayThreadInvites.TeamRelayThreadInvites;
        const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
        const channel = yield* channelWith([BOB, CAROL]);
        yield* invites.act({
          _tag: "invite",
          threadId,
          conversation: channel,
          level: "view",
          expiresInSeconds: 3600,
        });
        const expiring = lastInvite(fake);
        yield* TestClock.adjust("2 hours");
        const late = yield* asks(fake, BOB_KEY, expiring, NOW + 7200);
        expect(yield* answerTo(fake, late)).toEqual(["refused", "the invite expired"]);

        yield* invites.act({
          _tag: "invite",
          threadId,
          conversation: channel,
          level: "view",
          expiresInSeconds: 3600,
        });
        const revoked = lastInvite(fake);
        yield* invites.act({ _tag: "revokeInvite", inviteId: parseInvite(revoked)!.inviteId });
        const after = yield* asks(fake, CAROL_KEY, revoked, NOW + 7200);
        expect(yield* answerTo(fake, after)).toEqual(["refused", "the invite was revoked"]);
        expect(fake.shares.get(groupId)?.size ?? 0).toBe(0);
        expect((yield* invites.list(threadId)).map((i) => i.state)).toEqual(["revoked", "open"]);
      }),
    ),
  );

  it.effect("freezes a channel invite to its members when sent", () =>
    withInvites(({ fake }) =>
      Effect.gen(function* () {
        const invites = yield* TeamRelayThreadInvites.TeamRelayThreadInvites;
        const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
        const channel = yield* channelWith([BOB]);
        yield* invites.act({
          _tag: "invite",
          threadId,
          conversation: channel,
          level: "view",
          expiresInSeconds: 3600,
        });
        const invite = lastInvite(fake);
        yield* fake.addMember(channel, "p-carol");
        const carol = yield* asks(fake, CAROL_KEY, invite);
        expect(yield* answerTo(fake, carol)).toEqual(["refused", "you weren't invited"]);
        const bob = yield* asks(fake, BOB_KEY, invite);
        expect(yield* answerTo(fake, bob)).toEqual(["joined"]);
        expect([...(fake.shares.get(groupId)?.keys() ?? [])]).toEqual(["p-bob"]);
      }),
    ),
  );

  it.effect("shows a subset invite's title only to its invitees and the owner", () =>
    withInvites(({ fake }) =>
      Effect.gen(function* () {
        const invites = yield* TeamRelayThreadInvites.TeamRelayThreadInvites;
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const channel = yield* channelWith([BOB, CAROL]);
        yield* invites.act({
          _tag: "invite",
          threadId,
          conversation: channel,
          people: [BOB],
          level: "prompt",
          expiresInSeconds: 3600,
        });
        const event = lastInvite(fake);
        expect(event.content).toBe(
          "Invited 1 person to a thread in The Hub (Can message agent). Join from Ping in The Hub.",
        );
        expect(JSON.stringify(event.tags)).not.toContain("login");
        const invite = parseInvite(event)!;
        expect(inviteMetaFor(invite, BOB_KEY, BOB)?.title).toBe("Fix the login bug");
        expect(inviteMetaFor(invite, CAROL_KEY, CAROL)).toBeUndefined();
        // Only the owner learns which local thread it is.
        expect(inviteThreadIdFor(invite, BOB_KEY, BOB)).toBeUndefined();
        expect(inviteThreadIdFor(invite, ALICE_KEY, ALICE)).toBe(threadId);
        const page = yield* chat.history({ conversation: { _tag: "group", groupId: channel } });
        expect(page.messages.at(-1)?.threadInvite).toMatchObject({
          scope: "people",
          title: "Fix the login bug",
          invitees: [BOB],
        });
        const carol = yield* asks(fake, CAROL_KEY, event);
        expect(yield* answerTo(fake, carol)).toEqual(["refused", "you weren't invited"]);
        // Inviting someone outside the conversation is refused outright.
        const refusal = yield* Effect.flip(
          invites.act({
            _tag: "invite",
            threadId,
            conversation: (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!,
            people: [CAROL],
            level: "view",
            expiresInSeconds: 3600,
          }),
        );
        expect(refusal.detail).toBe("Invite only people in this conversation.");
      }),
    ),
  );

  it.effect("keeps expiry rules: no-expiry only in a 1:1 DM, channel prompts within a day", () =>
    withInvites(() =>
      Effect.gen(function* () {
        const invites = yield* TeamRelayThreadInvites.TeamRelayThreadInvites;
        const channel = yield* channelWith([BOB, CAROL]);
        const forever = yield* Effect.flip(
          invites.act({
            _tag: "invite",
            threadId,
            conversation: channel,
            level: "view",
            expiresInSeconds: null,
          }),
        );
        expect(forever.detail).toContain("one-to-one DM");
        const prompt = yield* Effect.flip(
          invites.act({
            _tag: "invite",
            threadId,
            conversation: channel,
            level: "prompt",
            expiresInSeconds: 7 * 24 * 3600,
          }),
        );
        expect(prompt.detail).toContain("24 hours");
      }),
    ),
  );

  it.effect("lets a member leave and rejoin; a removed member can't rejoin", () =>
    withInvites(({ fake }) =>
      Effect.gen(function* () {
        const invites = yield* TeamRelayThreadInvites.TeamRelayThreadInvites;
        const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
        const channel = yield* channelWith([BOB, CAROL]);
        yield* invites.act({
          _tag: "invite",
          threadId,
          conversation: channel,
          level: "comment",
          expiresInSeconds: 3600,
        });
        const invite = lastInvite(fake);
        expect(yield* answerTo(fake, yield* asks(fake, BOB_KEY, invite))).toEqual(["joined"]);

        // Leave is a view action the host carries out for the owner.
        const bob = yield* bobConnection(fake);
        const leave = signEvent(BOB_KEY, {
          kind: KIND.threadAction,
          created_at: NOW,
          tags: [
            ["h", groupId],
            ["action", "view"],
          ],
          content: JSON.stringify({ leave: true }),
        });
        yield* bob.publish(leave);
        const result = yield* fake.next(
          (e) => e.kind === KIND.threadActivity && e.content.includes(leave.id),
        );
        expect(JSON.parse(result.content)).toMatchObject({ outcome: "done" });
        expect(fake.shares.get(groupId)?.has("p-bob")).toBe(false);

        yield* TestClock.adjust("1 second");
        const back = yield* asks(fake, BOB_KEY, invite, NOW + 1);
        expect(yield* answerTo(fake, back)).toEqual(["joined"]);

        yield* invites.act({ _tag: "removePerson", threadId, personId: "p-bob" });
        expect(fake.shares.get(groupId)?.has("p-bob")).toBe(false);
        yield* TestClock.adjust("1 second");
        const retry = yield* asks(fake, BOB_KEY, invite, NOW + 2);
        expect(yield* answerTo(fake, retry)).toEqual(["refused", "the owner removed your access"]);

        // Carol still can; stopping sharing ends her access and the invite.
        expect(yield* answerTo(fake, yield* asks(fake, CAROL_KEY, invite, NOW + 2))).toEqual([
          "joined",
        ]);
        yield* invites.act({ _tag: "stopSharing", threadId });
        expect(fake.shares.get(groupId)?.size).toBe(0);
        expect((yield* invites.list(threadId))[0]?.state).toBe("revoked");
      }),
    ),
  );

  it.effect("reports the host online, then the thread deleted, and closes its invites", () =>
    withInvites(({ fake, thread }) =>
      Effect.gen(function* () {
        const chat = yield* TeamRelayChat.TeamRelayChat;
        const invites = yield* TeamRelayThreadInvites.TeamRelayThreadInvites;
        const groupId = TeamRelayHost.threadGroupId(HOST, threadId);
        const dm = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
        yield* invites.act({
          _tag: "invite",
          threadId,
          conversation: dm,
          level: "view",
          expiresInSeconds: 3600,
        });
        const shared = (yield* chat.overview).channels.find((c) => c.groupId === groupId);
        expect(shared).toMatchObject({ kind: "t3_thread", hostOnline: true, threadId });
        expect(shared?.threadDeleted).toBeUndefined();
        // Heartbeats aren't activity: they don't move the thread or fill its history.
        expect(
          (yield* chat.history({ conversation: { _tag: "group", groupId } })).activity,
        ).toEqual([]);

        thread.exists = false;
        yield* TestClock.adjust("5 minutes");
        yield* fake.next(
          (e) => e.kind === KIND.threadActivity && tagValues(e, "t").includes("t3-thread-deleted"),
        );
        expect((yield* chat.overview).channels.find((c) => c.groupId === groupId)).toMatchObject({
          hostOnline: false,
          threadDeleted: true,
        });
        yield* invites.catchUp;
        expect((yield* invites.list(threadId))[0]?.state).toBe("deleted");
      }),
    ),
  );

  it.effect(
    "blocks Ping sharing and invites after a personal Slack read, and refuses Slack tools in threads already shared in Ping",
    () =>
      withInvites(({ fake }) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const chat = yield* TeamRelayChat.TeamRelayChat;
          const host = yield* TeamRelayHost.TeamRelayHost;
          const invites = yield* TeamRelayThreadInvites.TeamRelayThreadInvites;
          const providerId = ProviderInstanceId.make("claudeAgent");
          const botId = BotId.make("bot-ping-slack");
          const readThreadId = ThreadId.make("thread-ping-slack-read");
          const forkThreadId = ThreadId.make("thread-ping-slack-fork");
          const sharedThreadId = ThreadId.make("thread-ping-already-shared");
          const invitedThreadId = ThreadId.make("thread-ping-already-invited");
          const runId = RunId.make("run-ping-slack");
          const msgId = MessageId.make("msg-ping-slack");
          const nowIso = "2026-12-28T22:00:00.000Z";

          const seedBotThread = (
            targetThreadId: ThreadId,
            forkedFrom: {
              readonly type: "run";
              readonly threadId: ThreadId;
              readonly runId: RunId;
            } | null = null,
          ) =>
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO orchestration_v2_projection_threads (
                  thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                  payload_json, created_at, updated_at, archived_at, deleted_at
                ) VALUES (
                  ${targetThreadId}, ${ProjectId.make("proj-1")}, 'Inbox Triage', 'claudeAgent',
                  'approval-required', 'default',
                  ${JSON.stringify({
                    id: targetThreadId,
                    lineage: {
                      rootThreadId: targetThreadId,
                      parentThreadId: null,
                      relationshipToParent: null,
                    },
                    forkedFrom,
                    guestShare: null,
                  })},
                  ${nowIso}, ${nowIso}, NULL, NULL
                )
              `;
              yield* sql`
                INSERT OR IGNORE INTO bot (
                  bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
                  runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json,
                  enabled, created_at, updated_at
                ) VALUES (
                  ${botId}, 'Inbox Triage', 'personal', 'owner', '', 1, '{}', 'approval-required',
                  'proj-1', '{"type":"root"}', '{"mcpServers":[],"allow":["*"],"deny":[]}', '{}',
                  1, ${nowIso}, ${nowIso}
                )
              `;
              yield* sql`
                INSERT INTO bot_conversation (
                  bot_id, channel, conversation_key, thread_id, asker_json, created_at
                ) VALUES (
                  ${botId}, ${BOT_T3_CHANNEL}, ${`main:${targetThreadId}`}, ${targetThreadId},
                  ${JSON.stringify(BotThreads.T3_OWNER_ASKER)}, ${nowIso}
                )
              `;
            });

          yield* seedBotThread(readThreadId);
          yield* seedBotThread(forkThreadId, { type: "run", threadId: readThreadId, runId });
          yield* seedBotThread(sharedThreadId);
          yield* seedBotThread(invitedThreadId);

          const callSlackList = (targetThreadId: ThreadId) =>
            Effect.gen(function* () {
              const handlers = yield* PersonalSlackToolkit;
              return yield* handlers.handle("slack_list_conversations", {} as never).pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.map((parts) => parts.at(-1)!),
              );
            }).pipe(
              Effect.provide(
                McpToolAccess.HandlersLayer.layer(PersonalSlackHandlers.layer).pipe(
                  Layer.provideMerge(
                    Layer.mergeAll(
                      Layer.succeed(McpInvocationContext.McpInvocationContext, {
                        environmentId: EnvironmentId.make("env-local"),
                        requestNamespace: "session:ping-slack",
                        client: undefined,
                        capabilities: new Set(["bot"] as const),
                        bots: true,
                        issuedAt: 0,
                        thread: {
                          threadId: targetThreadId,
                          providerSessionId: "session:ping-slack",
                          providerInstanceId: providerId,
                          subagent: false,
                        },
                      }),
                      Layer.succeed(ThreadManagementService.ThreadManagementService, {
                        getThreadShell: () =>
                          Effect.succeed({
                            id: targetThreadId,
                            projectId: ProjectId.make("proj-1"),
                            providerInstanceId: providerId,
                            deletedAt: null,
                            archivedAt: null,
                            forkedFrom: null,
                            lineage: {
                              rootThreadId: targetThreadId,
                              parentThreadId: null,
                              relationshipToParent: null,
                            },
                            activeRunId: runId,
                          }),
                        getThreadRecords: () =>
                          Effect.succeed({
                            runs: [
                              {
                                id: runId,
                                providerInstanceId: providerId,
                                userMessageId: msgId,
                              },
                            ],
                            messages: [
                              {
                                id: msgId,
                                role: "user",
                                createdBy: "user",
                                creationSource: "web",
                              },
                            ],
                          }),
                      } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
                      Layer.succeed(BotThreads.BotThreads, {
                        askerForMessage: () => Effect.succeed(BotThreads.T3_OWNER_ASKER),
                      } as unknown as BotThreads.BotThreads["Service"]),
                      Layer.succeed(SignedHttpClient.SignedHttpClient, {
                        baseUrl: Effect.succeedSome("https://api-trusphere.trulyfreehome.com"),
                        json: () =>
                          Effect.succeed({
                            success: true,
                            data: { conversations: [], people: {}, nextCursor: null },
                          }),
                      } as unknown as SignedHttpClient.SignedHttpClient["Service"]),
                    ),
                  ),
                ),
              ),
            );

          // 1. Read personal Slack through the real handler path on readThreadId.
          const readOutcome = yield* callSlackList(readThreadId);
          expect(readOutcome.isFailure).toBe(false);

          // Sharing readThreadId or its fork in Ping must be refused (direct share & invite).
          const dm = (yield* chat.act({ _tag: "startDm", people: [BOB] })).groupId!;
          const shareErr = yield* Effect.flip(
            host.shareAction({
              _tag: "share",
              threadId: readThreadId,
              subjectType: "person",
              subjectId: "p-bob",
              level: "prompt",
            }),
          );
          expect(shareErr.reason).toBe("refused");

          const forkShareErr = yield* Effect.flip(
            host.shareAction({
              _tag: "share",
              threadId: forkThreadId,
              subjectType: "person",
              subjectId: "p-bob",
              level: "view",
            }),
          );
          expect(forkShareErr.reason).toBe("refused");

          const inviteErr = yield* Effect.flip(
            invites.act({
              _tag: "invite",
              threadId: readThreadId,
              conversation: dm,
              level: "view",
              expiresInSeconds: 3600,
            }),
          );
          expect(inviteErr.reason).toBe("refused");

          // 2. A thread already shared via Ping (direct share or invite) must refuse Slack tools.
          yield* host.shareAction({
            _tag: "share",
            threadId: sharedThreadId,
            subjectType: "person",
            subjectId: "p-bob",
            level: "prompt",
          });
          const sharedReadOutcome = yield* callSlackList(sharedThreadId);
          expect(sharedReadOutcome.isFailure).toBe(true);

          yield* invites.act({
            _tag: "invite",
            threadId: invitedThreadId,
            conversation: dm,
            level: "prompt",
            expiresInSeconds: 3600,
          });
          const invitedReadOutcome = yield* callSlackList(invitedThreadId);
          expect(invitedReadOutcome.isFailure).toBe(true);
          expect(fake.shares.get(TeamRelayHost.threadGroupId(HOST, readThreadId))).toBeUndefined();
        }),
      ),
  );

  it.effect(
    "closes the race between a first Ping share and a personal Slack read in both orders",
    () =>
      Effect.gen(function* () {
        // Order 1: share starts first, Slack read fires while ensureThread is mid-flight before
        // groupCreate / sharethread. The read and share must never both succeed.
        let triggerMidShareRead: (() => Effect.Effect<void>) | undefined;
        const raceThread1 = ThreadId.make("thread-race-share-then-read");
        const raceThread2 = ThreadId.make("thread-race-read-then-share");
        const botId = BotId.make("bot-race-slack");
        const providerId = ProviderInstanceId.make("claudeAgent");
        const runId = RunId.make("run-race-slack");
        const msgId = MessageId.make("msg-race-slack");
        const nowIso = "2026-12-28T22:00:00.000Z";

        yield* withRelay(
          { checkLevels: true },
          (fake) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const host = yield* TeamRelayHost.TeamRelayHost;

              const seedThread = (target: ThreadId) =>
                Effect.gen(function* () {
                  yield* sql`
                    INSERT INTO orchestration_v2_projection_threads (
                      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
                      payload_json, created_at, updated_at, archived_at, deleted_at
                    ) VALUES (
                      ${target}, ${ProjectId.make("proj-1")}, 'Race', 'claudeAgent',
                      'approval-required', 'default',
                      ${JSON.stringify({
                        id: target,
                        lineage: {
                          rootThreadId: target,
                          parentThreadId: null,
                          relationshipToParent: null,
                        },
                        forkedFrom: null,
                        guestShare: null,
                      })},
                      ${nowIso}, ${nowIso}, NULL, NULL
                    )
                  `;
                  yield* sql`
                    INSERT OR IGNORE INTO bot (
                      bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
                      runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json,
                      enabled, created_at, updated_at
                    ) VALUES (
                      ${botId}, 'Race Bot', 'personal', 'owner', '', 1, '{}', 'approval-required',
                      'proj-1', '{"type":"root"}', '{"mcpServers":[],"allow":["*"],"deny":[]}', '{}',
                      1, ${nowIso}, ${nowIso}
                    )
                  `;
                  yield* sql`
                    INSERT INTO bot_conversation (
                      bot_id, channel, conversation_key, thread_id, asker_json, created_at
                    ) VALUES (
                      ${botId}, ${BOT_T3_CHANNEL}, ${`main:${target}`}, ${target},
                      ${JSON.stringify(BotThreads.T3_OWNER_ASKER)}, ${nowIso}
                    )
                  `;
                });

              yield* seedThread(raceThread1);
              yield* seedThread(raceThread2);

              const relay = yield* TeamRelay.TeamRelay;
              const callSlackRead = (target: ThreadId, beforeReturn?: Effect.Effect<void>) =>
                Effect.gen(function* () {
                  const handlers = yield* PersonalSlackToolkit;
                  return yield* handlers.handle("slack_list_conversations", {} as never).pipe(
                    Stream.unwrap,
                    Stream.runCollect,
                    Effect.map((parts) => parts.at(-1)!),
                  );
                }).pipe(
                  Effect.provide(
                    McpToolAccess.HandlersLayer.layer(PersonalSlackHandlers.layer).pipe(
                      Layer.provideMerge(
                        Layer.mergeAll(
                          Layer.succeed(SqlClient.SqlClient, sql),
                          Layer.succeed(TeamRelay.TeamRelay, relay),
                          Layer.succeed(TeamRelayHost.TeamRelayHost, host),
                          Layer.succeed(McpInvocationContext.McpInvocationContext, {
                            environmentId: EnvironmentId.make("env-local"),
                            requestNamespace: "session:race-slack",
                            client: undefined,
                            capabilities: new Set(["bot"] as const),
                            bots: true,
                            issuedAt: 0,
                            thread: {
                              threadId: target,
                              providerSessionId: "session:race-slack",
                              providerInstanceId: providerId,
                              subagent: false,
                            },
                          }),
                          Layer.succeed(ThreadManagementService.ThreadManagementService, {
                            getThreadShell: () =>
                              Effect.succeed({
                                id: target,
                                projectId: ProjectId.make("proj-1"),
                                providerInstanceId: providerId,
                                deletedAt: null,
                                archivedAt: null,
                                forkedFrom: null,
                                lineage: {
                                  rootThreadId: target,
                                  parentThreadId: null,
                                  relationshipToParent: null,
                                },
                                activeRunId: runId,
                              }),
                            getThreadRecords: () =>
                              Effect.succeed({
                                runs: [
                                  {
                                    id: runId,
                                    providerInstanceId: providerId,
                                    userMessageId: msgId,
                                  },
                                ],
                                messages: [
                                  {
                                    id: msgId,
                                    runId,
                                    role: "user",
                                    createdBy: "user",
                                    creationSource: "web",
                                  },
                                ],
                              }),
                          } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
                          Layer.succeed(BotThreads.BotThreads, {
                            askerForMessage: () => Effect.succeed(BotThreads.T3_OWNER_ASKER),
                          } as unknown as BotThreads.BotThreads["Service"]),
                          Layer.succeed(SignedHttpClient.SignedHttpClient, {
                            baseUrl: Effect.succeedSome("https://api-trusphere.trulyfreehome.com"),
                            json: () =>
                              Effect.gen(function* () {
                                if (beforeReturn) yield* beforeReturn;
                                return {
                                  success: true,
                                  data: { conversations: [], people: {}, nextCursor: null },
                                };
                              }),
                          } as unknown as SignedHttpClient.SignedHttpClient["Service"]),
                        ),
                      ),
                    ),
                  ),
                );

              let midShareReadFailed: boolean | undefined;
              triggerMidShareRead = () =>
                Effect.gen(function* () {
                  const outcome = yield* Effect.exit(callSlackRead(raceThread1));
                  midShareReadFailed = Exit.isFailure(outcome) || outcome.value.isFailure;
                });

              const share1Exit = yield* Effect.exit(
                host.shareAction({
                  _tag: "share",
                  threadId: raceThread1,
                  subjectType: "person",
                  subjectId: "p-bob",
                  level: "prompt",
                }),
              );
              // The mid-share read was refused without tainting the thread, so the share succeeds.
              expect(midShareReadFailed).toBe(true);
              expect(Exit.isSuccess(share1Exit)).toBe(true);
              expect(
                fake.shares.get(TeamRelayHost.threadGroupId(HOST, raceThread1))?.has("p-bob"),
              ).toBe(true);
              expect(yield* isPersonalSlackThreadOrAncestor(sql, raceThread1)).toBe(false);

              // Order 2: read starts and guards the thread before contacting TruSphere; a share
              // attempting to slip in during the TruSphere request must be refused.
              let midReadShareRefused = false;
              const read2 = yield* callSlackRead(
                raceThread2,
                Effect.gen(function* () {
                  const err = yield* Effect.exit(
                    host.shareAction({
                      _tag: "share",
                      threadId: raceThread2,
                      subjectType: "person",
                      subjectId: "p-bob",
                      level: "view",
                    }),
                  );
                  midReadShareRefused = Exit.isFailure(err);
                }),
              );
              expect(read2.isFailure).toBe(false);
              expect(midReadShareRefused).toBe(true);
              expect(
                fake.shares.get(TeamRelayHost.threadGroupId(HOST, raceThread2)),
              ).toBeUndefined();
              expect(yield* isPersonalSlackThreadOrAncestor(sql, raceThread2)).toBe(true);
            }),
          {
            getThreadShell: (id) =>
              Effect.gen(function* () {
                if (id === raceThread1 && triggerMidShareRead) {
                  const fn = triggerMidShareRead;
                  triggerMidShareRead = undefined;
                  yield* fn();
                }
                return { title: "Race thread", branch: "main" } as never;
              }),
            getThreadEventSequence: () => Effect.succeed(0),
            streamStoredEventsFrom: () => Stream.never,
          },
        );
      }),
  );

  it.effect(
    "warns that the recipient may still have access when undoing a Ping share after a personal Slack read fails",
    () =>
      withRelay(
        { checkLevels: true },
        (fake) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const host = yield* TeamRelayHost.TeamRelayHost;
            const racedThread = ThreadId.make("thread-slack-undo-fail");
            fake.setOnShareThread(() =>
              markPersonalSlackThread(sql, racedThread).pipe(Effect.orDie),
            );
            fake.setFailUnshareThread(true);

            const error = yield* Effect.flip(
              host.shareAction({
                _tag: "share",
                threadId: racedThread,
                subjectType: "person",
                subjectId: "p-bob",
                level: "prompt",
              }),
            );
            expect(error.reason).toBe("failed");
            expect(error.detail).toContain("may still have access");
            expect(error.detail).toContain("Share in Ping");
            expect(error.detail).toContain("remove");
            expect(
              fake.shares.get(TeamRelayHost.threadGroupId(HOST, racedThread))?.has("p-bob"),
            ).toBe(true);
          }),
        {
          getThreadShell: () => Effect.succeed({ title: "Raced thread", branch: "main" } as never),
          getThreadEventSequence: () => Effect.succeed(0),
          streamStoredEventsFrom: () => Stream.never,
        },
      ),
  );
});
