import * as Schema from "effect/Schema";

/**
 * Ping huddles: calls between browsers in a channel or DM, everyone connected to everyone. The
 * relay only carries who is there and how to connect (kind 20010, never stored); a client talks to
 * its own server, which signs, encrypts and sends. Every time here is epoch milliseconds.
 */
const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const GroupId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const EventId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
/** What the relay takes as a huddle id; sessions and connections use the same form. */
const HuddleToken = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/));
const Millis = Schema.Number;

/**
 * Everyone sends their media once per other person. With 6 people and everything on that is 5 times
 * about 940 kbps (40 audio, 400 camera, 500 screen), or 4.7 Mbps up: what an ordinary home line
 * has. A seventh person would need a media server that sends it on.
 */
export const PING_HUDDLE_MAX_PEOPLE = 6;
export const PING_HUDDLE_MAX_SCREENS = 2;
export const PING_HUDDLE_HEARTBEAT_MS = 10_000;
/** Three missed heartbeats. */
export const PING_HUDDLE_TIMEOUT_MS = 30_000;
export const PING_HUDDLE_RING_MS = 30_000;

export const PingHuddleMedia = Schema.Struct({
  audio: Schema.Boolean,
  video: Schema.Boolean,
  /** Since when they share their screen. The earliest sharers win when too many start at once. */
  screenSince: Schema.NullOr(Millis),
});
export type PingHuddleMedia = typeof PingHuddleMedia.Type;

/** One client in a huddle. A person on two devices is in it twice. */
export const PingHuddleParticipant = Schema.Struct({
  pubkey: Pubkey,
  sessionId: HuddleToken,
  joinedAt: Millis,
  media: PingHuddleMedia,
});
export type PingHuddleParticipant = typeof PingHuddleParticipant.Type;

export const PingHuddleRef = Schema.Struct({
  huddleId: HuddleToken,
  startedAt: Millis,
  startedBy: Pubkey,
  /** The message that announced it; its thread is the huddle's chat. */
  rootId: Schema.optionalKey(EventId),
});
export type PingHuddleRef = typeof PingHuddleRef.Type;

export const PingHuddle = Schema.Struct({
  groupId: GroupId,
  huddle: PingHuddleRef,
  participants: Schema.Array(PingHuddleParticipant),
});
export type PingHuddle = typeof PingHuddle.Type;

/** Someone asks this person to join a huddle. */
export const PingHuddleRing = Schema.Struct({
  groupId: GroupId,
  huddle: PingHuddleRef,
  from: Pubkey,
  at: Millis,
});
export type PingHuddleRing = typeof PingHuddleRing.Type;

/** What the relay said about huddles so far. Nobody knows before the first signal is sent. */
export const PingHuddlesState = Schema.Struct({
  /** This server's own key. */
  me: Schema.NullOr(Pubkey),
  /** The relay refused a huddle signal as something it doesn't know. */
  isUnsupported: Schema.Boolean,
  huddles: Schema.Array(PingHuddle),
  rings: Schema.Array(PingHuddleRing),
});
export type PingHuddlesState = typeof PingHuddlesState.Type;

export const PingHuddleCandidate = Schema.Struct({
  candidate: Schema.String.check(Schema.isMaxLength(1_024)),
  sdpMid: Schema.NullOr(Schema.String.check(Schema.isMaxLength(64))),
  sdpMLineIndex: Schema.NullOr(Schema.Number),
});
export type PingHuddleCandidate = typeof PingHuddleCandidate.Type;

const Sdp = Schema.String.check(Schema.isMaxLength(64 * 1_024));
/**
 * How two sessions connect. `connection` names one attempt: whoever offers makes it up, and what
 * belongs to an earlier attempt is ignored. Holds network addresses: never log or store it.
 */
export const PingHuddleSignal = Schema.Union([
  Schema.TaggedStruct("offer", { connection: HuddleToken, sdp: Sdp }),
  Schema.TaggedStruct("answer", { connection: HuddleToken, sdp: Sdp }),
  Schema.TaggedStruct("candidates", {
    connection: HuddleToken,
    candidates: Schema.Array(PingHuddleCandidate).check(Schema.isMaxLength(64)),
  }),
]);
export type PingHuddleSignal = typeof PingHuddleSignal.Type;

const PingHuddlePeer = Schema.Struct({ pubkey: Pubkey, sessionId: HuddleToken });
export type PingHuddlePeer = typeof PingHuddlePeer.Type;

/** A client is in the huddle for as long as it keeps this stream open. */
export const PingHuddleJoinInput = Schema.Struct({
  groupId: GroupId,
  /** Made up by the client for each time it joins, and kept when its connection comes back. */
  sessionId: HuddleToken,
  media: PingHuddleMedia,
  /** The huddle to join. Without one, or when it is over, a new one starts. */
  huddle: Schema.NullOr(PingHuddleRef),
  /** Set when a client that was in the huddle comes back to it. */
  joinedAt: Schema.NullOr(Millis),
});
export type PingHuddleJoinInput = typeof PingHuddleJoinInput.Type;

export const PingHuddleEvent = Schema.Union([
  /** Again when the huddle gets its message, or when two that started at once become one. */
  Schema.TaggedStruct("joined", { huddle: PingHuddleRef, joinedAt: Millis }),
  /** Everyone in it, this session included. */
  Schema.TaggedStruct("participants", { participants: Schema.Array(PingHuddleParticipant) }),
  /** Who is in the conversation. A client that is back hangs up on people who no longer are. */
  Schema.TaggedStruct("members", { members: Schema.Array(Pubkey) }),
  Schema.TaggedStruct("signal", { from: PingHuddlePeer, signal: PingHuddleSignal }),
  Schema.TaggedStruct("declined", { pubkey: Pubkey }),
]);
export type PingHuddleEvent = typeof PingHuddleEvent.Type;

export const PingHuddleAction = Schema.Union([
  Schema.TaggedStruct("media", { sessionId: HuddleToken, media: PingHuddleMedia }),
  Schema.TaggedStruct("signal", {
    sessionId: HuddleToken,
    to: PingHuddlePeer,
    signal: PingHuddleSignal,
  }),
  Schema.TaggedStruct("ring", {
    sessionId: HuddleToken,
    people: Schema.Array(Pubkey).check(Schema.isMaxLength(20)),
  }),
  Schema.TaggedStruct("decline", { groupId: GroupId, huddleId: HuddleToken }),
  Schema.TaggedStruct("leave", { sessionId: HuddleToken }),
]);
export type PingHuddleAction = typeof PingHuddleAction.Type;
