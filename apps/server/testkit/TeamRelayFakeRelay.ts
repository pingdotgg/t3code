import { expect } from "@effect/vitest";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  asNostrEvent,
  decideThreadAction,
  hasValidSignature,
  KIND,
  publicKeyOf,
  signEvent,
  tagValue,
  tagValues,
  type NostrEvent,
} from "../src/teamRelay/nostr.ts";
import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import { refuseHuddleSignal } from "./TeamRelayFakeHuddles.ts";
import { authEvent, rpcBody } from "./TeamRelayFakeHttp.ts";
import { openRelayConnection } from "../src/teamRelay/relayConnection.ts";
import * as TeamRelaySocket from "../src/teamRelay/TeamRelaySocket.ts";

export const RELAY_URL = "wss://relay.example.test/";
export const NOW = 1_765_000_000;
const RELAY_KEY = new Uint8Array(32).fill(9);
export const ALICE_KEY = new Uint8Array(32).fill(1);
export const BOB_KEY = new Uint8Array(32).fill(2);
export const HOST_KEY = new Uint8Array(32).fill(5);
export const ALICE = publicKeyOf(ALICE_KEY);
export const BOB = publicKeyOf(BOB_KEY);
export const HOST = publicKeyOf(HOST_KEY);
export const ALICE_LAPTOP_KEY = new Uint8Array(32).fill(3);
export const BOB_LAPTOP_KEY = new Uint8Array(32).fill(4);
export const ALICE_LAPTOP = publicKeyOf(ALICE_LAPTOP_KEY);
export const BOB_LAPTOP = publicKeyOf(BOB_LAPTOP_KEY);
export const CAROL_KEY = new Uint8Array(32).fill(6);
export const CAROL = publicKeyOf(CAROL_KEY);

export type Level = "view" | "comment" | "suggest" | "prompt" | "full";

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
export const makeFakeRelay = Effect.fn("test.makeFakeRelay")(function* (options: {
  readonly checkLevels: boolean;
  /** Alice and Bob each have a second key, a laptop. */
  readonly laptops?: boolean;
  readonly appData?: boolean;
  readonly unscopedSearch?: boolean;
  /** A third person, Carol. */
  readonly carol?: boolean;
  /** Accepts presence and typing (relayed, never stored), read receipts and statuses (stored). */
  readonly presence?: boolean;
  /** Answers `teamrelay.listcontacts`, which the deployed relay doesn't have (unknown method). */
  readonly contacts?: boolean;
  /** `teamrelay.listbots` as an Admin gets it: every bot, whoever owns it. */
  readonly adminSeesAllBots?: boolean;
  /** Takes huddle signals (relayed, never stored), which the deployed relay refuses. */
  readonly huddles?: boolean;
  /** User groups by name, with their members' person ids, for an Admin's `teamrelay.listgroups`. */
  readonly groups?: Readonly<Record<string, ReadonlyArray<string>>>;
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
  let refuseChat: ((event: NostrEvent) => string | null) | undefined;
  let refuseAppData: ((event: NostrEvent) => string | null) | undefined;
  /** Refuses app data the hook names a reason for, as `rate-limited: slow down` would. */
  const setRefuseAppData = (refuse: typeof refuseAppData) => {
    refuseAppData = refuse;
  };
  let refuseQuery: ((filters: ReadonlyArray<Record<string, unknown>>) => string | null) | undefined;
  /** Closes a request the hook names a reason for, as an overloaded relay would. */
  const setRefuseQuery = (refuse: typeof refuseQuery) => {
    refuseQuery = refuse;
  };
  let unreachable = false;
  /** No new connection opens until this is false again. */
  const setUnreachable = (away: boolean) => {
    unreachable = away;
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
    // Any key of the author's person reads it.
    if (event.kind === KIND.appData)
      return personOf(pubkey) !== undefined && personOf(pubkey)?.id === personOf(event.pubkey)?.id;
    if (bots.has(pubkey)) {
      const channel = channels.get(tagValue(event, "h") ?? "");
      return (
        isLiveBot(pubkey) && channel?.kind !== "t3_thread" && channel?.members.has(pubkey) === true
      );
    }
    if (event.kind === KIND.giftWrap) return tagValue(event, "p") === pubkey;
    const channel = channels.get(tagValue(event, "h") ?? "");
    if (!channel) return false;
    const signalTo = event.kind === KIND.huddleSignal ? tagValue(event, "p") : undefined;
    if (signalTo) return personOf(signalTo)?.id === personOf(pubkey)?.id;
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

  /** The relay answers with one version of a replaceable event: the newest, a tie to the lowest id. */
  const isSuperseded = (event: NostrEvent) => {
    const { kind } = event;
    const addressable = kind >= 30_000 && kind < 40_000;
    if (!addressable && kind !== KIND.profile && !(kind >= 10_000 && kind < 20_000)) return false;
    return events.some(
      (other) =>
        other.kind === kind &&
        other.pubkey === event.pubkey &&
        (!addressable || tagValue(other, "d") === tagValue(event, "d")) &&
        (other.created_at > event.created_at ||
          (other.created_at === event.created_at && other.id < event.id)),
    );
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
      if (event.kind === KIND.huddleSignal) {
        const channel = channels.get(groupId ?? "");
        const refusal = options.huddles
          ? refuseHuddleSignal(event, (key) => channel?.members.has(memberIdOf(key) ?? "") === true)
          : "invalid: kind 20010 is not accepted";
        if (refusal) return refusal;
        yield* relay(event);
        return null;
      }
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
        if (!options.appData || host || groupId || tagValues(event, "d").length !== 1)
          return "invalid: events need an h tag naming the channel";
        const refusal = refuseAppData?.(event);
        if (refusal) return refusal;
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
          tagValue(event, "relay")?.startsWith(RELAY_URL) === true;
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
        const refusal = refuseQuery?.(filters);
        if (refusal) return yield* send(conn, ["CLOSED", a, refusal]);
        conn.subs.set(a as string, filters);
        const seen = new Set<string>();
        for (const filter of filters) {
          const found = events
            .filter(
              (e) =>
                !hidden.has(e.id) &&
                matches(filter, e) &&
                !isSuperseded(e) &&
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
        const refusal =
          event.kind === KIND.chat && refuseChat
            ? refuseChat(event)
            : hasValidSignature(event)
              ? yield* ingest(conn, event)
              : "invalid: bad signature";
        return yield* send(conn, ["OK", event.id, refusal === null, refusal ?? ""]);
      }
    });

  let counter = 0;
  const socket = Layer.succeed(TeamRelaySocket.TeamRelaySocket, {
    open: (url) =>
      Effect.gen(function* () {
        // Any path, so a test can change the address.
        expect(url.startsWith(RELAY_URL)).toBe(true);
        counter++;
        if (unreachable)
          return yield* new TeamRelayError({ reason: "unreachable", detail: "No answer." });
        const conn: Conn = {
          challenge: `challenge-${counter}`,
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
          const blossom = authEvent(request);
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
        const auth = authEvent(request);
        const caller = personOf(auth.pubkey);
        const { method, params } = rpcBody(request);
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
                orgRole: caller.orgRole ?? "member",
                pubkeys: keysOf(caller.id),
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
            if (!options.contacts) return reply({ error: `unknown method ${method}` }, 400);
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
          case "teamrelay.listgroups":
            if (caller.orgRole !== "admin") return reply({ error: "admins only" }, 403);
            return reply({
              result: Object.entries(options.groups ?? {}).map(([name, memberIds]) => ({
                id: `group-${name.length}`,
                name,
                memberIds,
                createdAt: "2026-01-01T00:00:00Z",
              })),
            });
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

  /** Ends a key's live subscriptions whose id starts so, as a relay short of memory would. */
  const closeSubscriptions = (pubkey: string, prefix: string) =>
    Effect.gen(function* () {
      for (const conn of conns) {
        if (conn.pubkey !== pubkey) continue;
        for (const id of [...conn.subs.keys()].filter((name) => name.startsWith(prefix))) {
          conn.subs.delete(id);
          yield* send(conn, ["CLOSED", id, "error: shutting down idle subscription"]);
        }
      }
    });

  return {
    people,
    events,
    blobs,
    relayed,
    /** Sends everyone who may read it an event again, late or out of order. */
    relay,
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
    closeSubscriptions,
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
    setRefuseChat: (hook: typeof refuseChat) => {
      refuseChat = hook;
    },
    setRefuseAppData,
    setRefuseQuery,
    setUnreachable,
    /** How often a connection was tried, by anyone. */
    connectionAttempts: () => counter,
    /** The ids of a key's live subscriptions. */
    subscriptionsOf: (pubkey: string) =>
      [...conns].flatMap((conn) => (conn.pubkey === pubkey ? [...conn.subs.keys()] : [])),
    /** Open shares by thread, then person id. */
    shares,
  };
});

export type FakeRelay = Effect.Success<ReturnType<typeof makeFakeRelay>>;

/** Bob's own client (or another key's), straight on the relay. */
export const bobConnection = (fake: FakeRelay, secretKey: Uint8Array = BOB_KEY) =>
  Effect.gen(function* () {
    const sockets = yield* TeamRelaySocket.TeamRelaySocket;
    const wire = yield* sockets.open(RELAY_URL);
    return yield* openRelayConnection(wire, RELAY_URL, secretKey);
  }).pipe(Effect.provide(fake.socket));

/** One computer's saved secrets, in memory; pass the same map again to restart that computer. */
export const memorySecrets = (
  files: Map<string, Uint8Array>,
  /** Asked before each write, which fails when this says so. */
  isDiskFull: () => boolean = () => false,
) => {
  const set = (name: string, value: Uint8Array) =>
    Effect.suspend(() =>
      isDiskFull()
        ? Effect.fail(
            new ServerSecretStore.SecretStorePersistError({
              resource: name,
              cause: new Error("No space left on device"),
            }),
          )
        : Effect.sync(() => void files.set(name, value)),
    );
  return Layer.succeed(ServerSecretStore.ServerSecretStore, {
    get: (name) => Effect.sync(() => Option.fromNullishOr(files.get(name))),
    set,
    create: set,
    getOrCreateRandom: (name, bytes) =>
      Effect.sync(() => {
        const secret = files.get(name) ?? new Uint8Array(bytes).fill(20 + files.size);
        files.set(name, secret);
        return secret;
      }),
    remove: (name) => Effect.sync(() => void files.delete(name)),
  });
};
