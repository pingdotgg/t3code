/**
 * Huddle signals on the relay (kind 20010, never stored): building them, reading them, and who is
 * in which huddle by what was heard. Nothing here connects or waits; PingHuddle.ts does.
 *
 * Who is there is plain JSON, which the channel's readers may see. How two sessions connect holds
 * network addresses, so it is encrypted for the other computer's key. Never log either.
 */
import * as NodeZlib from "node:zlib";

import {
  PING_HUDDLE_TIMEOUT_MS,
  PingHuddleMedia,
  PingHuddleRef,
  PingHuddleSignal,
  type PingHuddle,
  type PingHuddleParticipant,
} from "@t3tools/contracts/pingHuddle";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  KIND,
  nip44ConversationKey,
  nip44Decrypt,
  nip44Encrypt,
  signEvent,
  tagValue,
  tagValues,
  type NostrEvent,
} from "../nostr.ts";

/** The relay's limit on the whole event as JSON. */
export const MAX_SIGNAL_BYTES = 7_500;
/** Far more than any browser writes; a small payload must not unpack into a huge one. */
const MAX_UNPACKED_BYTES = 256 * 1_024;
const EXPIRES_AFTER_SECONDS = 30;
/** What fits in a heartbeat beside the rest. */
const MAX_LISTED_PEOPLE = 60;

/** What `join`, `heartbeat`, `leave`, `ring` and `decline` say. */
const Notice = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    huddle: PingHuddleRef,
    session: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/)),
    joinedAt: Schema.Number,
    media: PingHuddleMedia,
    /** Everyone who was in it so far, for the summary at the end. */
    people: Schema.Array(Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/))),
    /** On `leave`: nobody is left, and the sender writes the summary. */
    isLast: Schema.optionalKey(Schema.Boolean),
  }),
);
export type HuddleNotice = typeof Notice.Type;
export type HuddleNoticeType = "join" | "heartbeat" | "leave" | "ring" | "decline";

const Sealed = Schema.fromJsonString(
  Schema.Struct({ from: Schema.String, to: Schema.String, signal: PingHuddleSignal }),
);
type SealedSignal = typeof Sealed.Type;

const SIGNAL_TYPES = { offer: "offer", answer: "answer", candidates: "candidate" } as const;

const decodeNotice = Schema.decodeUnknownOption(Notice);
const encodeNotice = Schema.encodeSync(Notice);
const decodeSealed = Schema.decodeUnknownOption(Sealed);
const encodeSealed = Schema.encodeSync(Sealed);

interface Address {
  readonly secretKey: Uint8Array;
  readonly groupId: string;
  readonly huddleId: string;
  readonly nowMs: number;
}

const build = (
  { secretKey, groupId, huddleId, nowMs }: Address,
  type: string,
  to: string | null,
  content: string,
) => {
  const at = Math.floor(nowMs / 1_000);
  return signEvent(secretKey, {
    kind: KIND.huddleSignal,
    created_at: at,
    tags: [
      ["h", groupId],
      ["huddle", huddleId],
      ["type", type],
      ["expiration", String(at + EXPIRES_AFTER_SECONDS)],
      ...(to === null ? [] : [["p", to]]),
    ],
    content,
  });
};

const fits = (event: NostrEvent) => Buffer.byteLength(JSON.stringify(event)) <= MAX_SIGNAL_BYTES;

export const buildNotice = (
  address: Address,
  type: HuddleNoticeType,
  notice: Omit<HuddleNotice, "v">,
  to: string | null = null,
) =>
  build(
    address,
    type,
    to,
    encodeNotice({ v: 1, ...notice, people: notice.people.slice(0, MAX_LISTED_PEOPLE) }),
  );

/** The events that carry this signal, or null when it is too big. Candidates are split to fit. */
export const buildSignals = (
  address: Address,
  to: string,
  sealed: SealedSignal,
): ReadonlyArray<NostrEvent> | null => {
  const packed = NodeZlib.deflateRawSync(encodeSealed(sealed)).toString("base64");
  // Encryption only makes it longer, and takes no more than 64 KB.
  if (packed.length <= MAX_SIGNAL_BYTES) {
    const event = build(
      address,
      SIGNAL_TYPES[sealed.signal._tag],
      to,
      nip44Encrypt(packed, nip44ConversationKey(address.secretKey, to)),
    );
    if (fits(event)) return [event];
  }
  const { signal } = sealed;
  if (signal._tag === "candidates" && signal.candidates.length > 1) {
    const events: NostrEvent[] = [];
    const half = Math.ceil(signal.candidates.length / 2);
    for (const candidates of [signal.candidates.slice(0, half), signal.candidates.slice(half)]) {
      const part = buildSignals(address, to, { ...sealed, signal: { ...signal, candidates } });
      if (!part) return null;
      events.push(...part);
    }
    return events;
  }
  return null;
};

export type HeardSignal =
  | {
      readonly _tag: "notice";
      readonly type: HuddleNoticeType;
      readonly groupId: string;
      readonly from: string;
      readonly notice: HuddleNotice;
    }
  | {
      readonly _tag: "sealed";
      readonly groupId: string;
      readonly huddleId: string;
      readonly from: string;
      readonly sealed: SealedSignal;
    };

const unpack = (packed: string) => {
  try {
    return NodeZlib.inflateRawSync(Buffer.from(packed, "base64"), {
      maxOutputLength: MAX_UNPACKED_BYTES,
    }).toString();
  } catch {
    return null;
  }
};

/** What an event with a valid signature says, or null when it is malformed or not for `me`. */
export const readSignal = (
  event: NostrEvent,
  me: string,
  secretKey: Uint8Array,
): HeardSignal | null => {
  const [groupId, huddleId, type] = ["h", "huddle", "type"].map((name) => tagValue(event, name));
  if (event.kind !== KIND.huddleSignal || !groupId || !huddleId || !type) return null;
  switch (type) {
    case "join":
    case "heartbeat":
    case "leave":
    case "ring":
    case "decline": {
      const notice = Option.getOrNull(decodeNotice(event.content));
      return notice && notice.huddle.huddleId === huddleId
        ? { _tag: "notice", type, groupId, from: event.pubkey, notice }
        : null;
    }
    case "offer":
    case "answer":
    case "candidate": {
      if (tagValues(event, "p")[0] !== me) return null;
      const packed = nip44Decrypt(event.content, nip44ConversationKey(secretKey, event.pubkey));
      const json = packed === null ? null : unpack(packed);
      const sealed = json === null ? null : Option.getOrNull(decodeSealed(json));
      return sealed && SIGNAL_TYPES[sealed.signal._tag] === type
        ? { _tag: "sealed", groupId, huddleId, from: event.pubkey, sealed }
        : null;
    }
    default:
      return null;
  }
};

interface KnownHuddle {
  readonly groupId: string;
  huddle: PingHuddleRef;
  readonly sessions: Map<string, PingHuddleParticipant & { readonly heardAt: number }>;
  readonly people: Set<string>;
}

/** A huddle nobody is in any more. */
export interface EndedHuddle {
  readonly groupId: string;
  readonly huddle: PingHuddleRef;
  readonly people: ReadonlyArray<string>;
  /** Whoever left last writes the summary. */
  readonly isSummarized: boolean;
}

/** Of two huddles in one conversation, the one everybody ends up in. */
export const comesFirst = (a: PingHuddleRef, b: PingHuddleRef) =>
  a.startedAt === b.startedAt ? a.huddleId < b.huddleId : a.startedAt < b.startedAt;

/** The order in which people keep their place when too many joined at once. */
const byArrival = (a: PingHuddleParticipant, b: PingHuddleParticipant) =>
  a.joinedAt - b.joinedAt || (a.sessionId < b.sessionId ? -1 : 1);

/** Who is in which huddle, by the signals heard so far. */
export const makeHuddleRegistry = () => {
  const huddles = new Map<string, KnownHuddle>();
  /** Sessions that left, until they join again: a heartbeat may still be on its way. */
  const gone = new Set<string>();
  const keyOf = (groupId: string, huddleId: string) => `${groupId}/${huddleId}`;

  const remove = (key: string, sessionId: string, isSummarized: boolean): EndedHuddle | null => {
    const known = huddles.get(key);
    if (!known?.sessions.delete(sessionId) || known.sessions.size > 0) return null;
    huddles.delete(key);
    const { groupId, huddle, people } = known;
    return { groupId, huddle, people: [...people], isSummarized };
  };

  return {
    /** Takes in a `join`, `heartbeat` or `leave`, and answers with the huddle if that ended it. */
    hear: (signal: Extract<HeardSignal, { _tag: "notice" }>, nowMs: number): EndedHuddle | null => {
      const { type, groupId, from, notice } = signal;
      const { session: sessionId, huddle } = notice;
      const key = keyOf(groupId, huddle.huddleId);
      for (const known of huddles.values()) {
        const held = known.sessions.get(sessionId);
        // A session belongs to the computer that first used its id.
        if (held && held.pubkey !== from) return null;
      }
      if (type === "leave") {
        gone.add(sessionId);
        return remove(key, sessionId, notice.isLast === true);
      }
      if (type === "join") gone.delete(sessionId);
      if (gone.has(sessionId)) return null;
      // It moved here from another huddle; that one didn't end, it became this one.
      for (const other of huddles.keys()) if (other !== key) remove(other, sessionId, true);
      const known: KnownHuddle = huddles.get(key) ?? {
        groupId,
        huddle: { ...huddle, startedAt: Math.min(huddle.startedAt, nowMs) },
        sessions: new Map(),
        people: new Set(),
      };
      huddles.set(key, known);
      // Only whoever started it can say which message is theirs.
      if (huddle.rootId && (from === known.huddle.startedBy || !known.huddle.rootId))
        known.huddle = { ...known.huddle, rootId: huddle.rootId };
      known.sessions.set(sessionId, {
        pubkey: from,
        sessionId,
        joinedAt: notice.joinedAt,
        media: notice.media,
        heardAt: nowMs,
      });
      for (const person of [from, ...notice.people]) known.people.add(person);
      return null;
    },
    /** Takes a session out that didn't leave by itself, so it may be heard again. */
    drop: (groupId: string, huddleId: string, sessionId: string) =>
      remove(keyOf(groupId, huddleId), sessionId, false),
    /** Drops sessions whose heartbeats stopped, except this server's own. */
    expire: (nowMs: number, isOwn: (sessionId: string) => boolean) => {
      const ended: EndedHuddle[] = [];
      for (const [key, known] of huddles)
        for (const { sessionId, heardAt } of known.sessions.values()) {
          if (isOwn(sessionId) || nowMs < heardAt + PING_HUDDLE_TIMEOUT_MS) continue;
          const over = remove(key, sessionId, false);
          if (over) ended.push(over);
        }
      return ended;
    },
    /** When `expire` next has something to do. */
    nextExpiry: (isOwn: (sessionId: string) => boolean) =>
      Math.min(
        Number.POSITIVE_INFINITY,
        ...[...huddles.values()].flatMap(({ sessions }) =>
          [...sessions.values()]
            .filter(({ sessionId }) => !isOwn(sessionId))
            .map(({ heardAt }) => heardAt + PING_HUDDLE_TIMEOUT_MS),
        ),
      ),
    /** After a gap on the relay connection: everyone gets a full timeout to be heard again. */
    restartClock: (nowMs: number) => {
      for (const { sessions } of huddles.values())
        for (const [id, session] of sessions) sessions.set(id, { ...session, heardAt: nowMs });
    },
    find: (groupId: string, huddleId: string) => huddles.get(keyOf(groupId, huddleId)) ?? null,
    /** The computer a session in this conversation belongs to. */
    ownerOf: (groupId: string, sessionId: string) =>
      [...huddles.values()]
        .find((known) => known.groupId === groupId && known.sessions.has(sessionId))
        ?.sessions.get(sessionId)?.pubkey ?? null,
    /** The conversation's huddle; two only exist until the later one joins the first. */
    current: (groupId: string) =>
      [...huddles.values()]
        .filter((known) => known.groupId === groupId)
        .sort((a, b) => (comesFirst(a.huddle, b.huddle) ? -1 : 1))[0] ?? null,
    list: (): ReadonlyArray<PingHuddle> =>
      [...huddles.values()].map(({ groupId, huddle, sessions }) => ({
        groupId,
        huddle,
        participants: [...sessions.values()]
          .map(({ heardAt: _, ...participant }) => participant)
          .sort(byArrival),
      })),
    clear: () => huddles.clear(),
  };
};
export type HuddleRegistry = ReturnType<typeof makeHuddleRegistry>;

/** "It ended after 12 minutes. Alice, Bob and Carol joined." */
export const huddleSummary = (durationMs: number, names: ReadonlyArray<string>) => {
  const minutes = Math.max(1, Math.round(durationMs / 60_000));
  const hours = Math.floor(minutes / 60);
  const count = (value: number, unit: string) => `${value} ${unit}${value === 1 ? "" : "s"}`;
  const lasted = [
    ...(hours > 0 ? [count(hours, "hour")] : []),
    ...(minutes % 60 > 0 ? [count(minutes % 60, "minute")] : []),
  ].join(" ");
  const joined =
    names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join();
  return `The huddle ended after ${lasted}. ${joined} joined.`;
};
