// The live call between The Hub and the orchestrator on our cluster, through TruSphere. JSON text
// frames, plus binary audio frames from the client. TruSphere relays frames without reading or
// logging them. tandemCall.fixtures.json holds a sample of every frame for the Swift, Python and
// TruSphere ends to test against.
import * as Schema from "effect/Schema";

import {
  TandemApproval,
  TandemBubbleState,
  TandemDecision,
  TandemHeard,
  TandemListeningState,
} from "./tandemSession.ts";

/** @public */
export const TANDEM_CALL_PROTOCOL = 1;

/** Audio is signed 16-bit little-endian mono PCM at this rate, 20 to 100 ms a frame. @public */
export const TANDEM_CALL_SAMPLE_RATE = 16_000;

/** Each of these sends the session to the fallback, never an error to the user. */
export const TandemCallRefusal = Schema.Literals([
  "signed-out",
  "not-enabled",
  "busy",
  "offline",
  "revoked",
  "unsupported-protocol",
]);
export type TandemCallRefusal = typeof TandemCallRefusal.Type;

/** WebSocket close codes. Any other close is a dropped connection. @public */
export const TANDEM_CALL_CLOSE = {
  "unsupported-protocol": 4400,
  revoked: 4403,
  busy: 4429,
  offline: 4503,
} as const satisfies Partial<Record<TandemCallRefusal, number>>;

/** TruSphere's answer when The Hub asks for a call. The token opens one connection. */
export const TandemCallGrant = Schema.Union([
  Schema.Struct({
    granted: Schema.Literal(true),
    callId: Schema.String,
    /** The wss URL; the token goes in `Authorization: Bearer`, never the URL. */
    endpoint: Schema.String,
    token: Schema.String,
    /** When the token stops opening a connection. An open call outlives it. */
    expiresAt: Schema.String,
  }),
  Schema.Struct({ granted: Schema.Literal(false), reason: TandemCallRefusal }),
]);
export type TandemCallGrant = typeof TandemCallGrant.Type;

/** A bubble as the orchestrator reads it. */
export const TandemCallBubble = Schema.Struct({
  id: Schema.String,
  goal: Schema.String,
  state: TandemBubbleState,
  finding: Schema.optionalKey(Schema.String),
  approval: Schema.optionalKey(TandemApproval),
});
export type TandemCallBubble = typeof TandemCallBubble.Type;

export const TandemCallClientFrame = Schema.Union([
  /** First frame, and again after every reconnect: a new connection remembers nothing. */
  Schema.Struct({
    type: Schema.Literal("hello"),
    protocol: Schema.Int,
    /** The orchestrator's instructions. The fallback uses the same text. */
    rules: Schema.String,
    listening: TandemListeningState,
    bubbles: Schema.Array(TandemCallBubble),
    screen: Schema.optionalKey(Schema.String),
    /** The last ~30 s of transcript, after a reconnect. */
    recent: Schema.optionalKey(Schema.String),
  }),
  /** The bubbles that changed or left since the last frame. */
  Schema.Struct({
    type: Schema.Literal("board"),
    changed: Schema.Array(TandemCallBubble),
    removed: Schema.Array(Schema.String),
    /**
     * The user pressed Stop, and this is the board after it. Every question before it is closed, on
     * the board or in `recent`, and nothing said before it approves a step.
     */
    stopped: Schema.optionalKey(Schema.Literal(true)),
  }),
  /** Something a bubble found, needs or finished, for the orchestrator to judge. */
  Schema.Struct({
    type: Schema.Literal("report"),
    bubbleId: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("screen"), summary: Schema.String }),
  Schema.Struct({ type: Schema.Literal("listening"), state: TandemListeningState }),
  /**
   * The microphone opened or closed. `closed` ends push-to-talk: the call hears the last words out,
   * then sends a `final` transcript. Nothing else waits for it.
   */
  Schema.Struct({
    type: Schema.Literal("mic"),
    state: Schema.Literals(["open", "closed"]),
    pushToTalk: Schema.Boolean,
  }),
  /** What Tandem is about to say, sent as it starts, so the call knows its own voice from the first word. */
  Schema.Struct({ type: Schema.Literal("spoke"), text: Schema.String }),
]);
export type TandemCallClientFrame = typeof TandemCallClientFrame.Type;

export const TandemCallServerFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
    protocol: Schema.Int,
    /** For timing logs only; nothing may depend on which model answers. */
    model: Schema.String,
    speechModel: Schema.String,
  }),
  /**
   * The transcript now: the first `keep` settled words stand, `settled` follows them, and `tail`
   * can still change. `starts` and `ends` say where the recognizer heard each word of `settled`, then
   * of `tail`, begin and end, in ms of the call's audio like `audioMs`. They only count together, and
   * with a time for every word.
   */
  Schema.Struct({
    type: Schema.Literal("transcript"),
    rev: Schema.Int,
    keep: Schema.Int,
    settled: Schema.Array(Schema.String),
    tail: Schema.Array(Schema.String),
    audioMs: Schema.Int,
    starts: Schema.optionalKey(Schema.Array(Schema.Finite)),
    ends: Schema.optionalKey(Schema.Array(Schema.Finite)),
    final: Schema.optionalKey(Schema.Boolean),
  }),
  /**
   * An action's name, sent before its arguments are written. A `steer` cancels its bubble here. The
   * `decision` with the same id follows, or a newer one replaces it.
   */
  Schema.Struct({
    type: Schema.Literal("action"),
    decisionId: Schema.String,
    kind: Schema.String,
    bubbleId: Schema.optionalKey(Schema.String),
    heard: TandemHeard,
  }),
  Schema.Struct({ type: Schema.Literal("decision"), decision: TandemDecision }),
  /** Heard while sleeping: the user wants Tandem back. */
  Schema.Struct({ type: Schema.Literal("wake") }),
  /** Sent before the close with the matching TANDEM_CALL_CLOSE code. */
  Schema.Struct({ type: Schema.Literal("refused"), reason: TandemCallRefusal }),
]);
export type TandemCallServerFrame = typeof TandemCallServerFrame.Type;
