// Tandem's pill, cards and microphone where the desktop app has them instead of the desktop helper: on
// Windows, whose helper has no windows of its own and no sound. Newline-delimited JSON over its own pair of file descriptors.
import * as Schema from "effect/Schema";

import { TandemCallClientFrame, TandemCallRefusal } from "./tandemCall.ts";
import {
  TandemCard,
  TandemListeningState,
  TandemReplyOver,
  TandemSessionHelperEvent,
} from "./tandemSession.ts";

/** A gesture made with the Control key alone (native/desktop-control-win/src/gesture.rs). */
export const TandemControlKey = Schema.Literals([
  /** The second press began, which is a hold or a double press. */
  "pressed",
  /** It was neither. */
  "abandoned",
  "double-press",
  "hold",
  "hold-ended",
]);
export type TandemControlKey = typeof TandemControlKey.Type;

/** One line about the cluster call, whose connection the app holds, or its microphone. */
export const TandemCallLine = Schema.Union([
  /** What the session decided about a microphone that is on. It never turns one on. */
  Schema.Struct({ microphone: TandemListeningState }),
  Schema.Struct({
    /** The token opens the connection, and goes no further than the app's main process. */
    connect: Schema.Struct({
      callId: Schema.String,
      endpoint: Schema.String,
      token: Schema.String,
    }),
  }),
  /** What was heard so far, and any call, were another account's. */
  Schema.Struct({ accountChanged: Schema.Literal(true) }),
  /** There is no call for now. */
  Schema.Struct({ refused: TandemCallRefusal }),
  Schema.Struct({ callId: Schema.String, hello: TandemCallClientFrame }),
  /** Not yet: the fallback still decides on earlier words. */
  Schema.Struct({ callId: Schema.String, stay: Schema.Literal(true) }),
  Schema.Struct({ callId: Schema.String, frame: TandemCallClientFrame }),
  Schema.Struct({ callId: Schema.String, close: Schema.Literal(true) }),
]);
export type TandemCallLine = typeof TandemCallLine.Type;

/** The helper's ops of the same names (docs/internals/19_desktop-control.md#helper-contract). */
export const TandemSurfaceOp = Schema.Union([
  /** The live session begins or ends, and the pill with it. */
  Schema.Struct({ op: Schema.Literal("voice"), session: Schema.Boolean }),
  /** The desktop helper ended, and with it what the server knew of the call and the cards. */
  Schema.Struct({ op: Schema.Literal("helper-gone") }),
  Schema.Struct({
    op: Schema.Literal("session-pill"),
    asking: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literal("status"), working: Schema.Boolean, text: Schema.String }),
  Schema.Struct({ op: Schema.Literal("card"), card: TandemCard }),
  Schema.Struct({ op: Schema.Literal("card-clear"), cardId: Schema.String }),
  /** Empty `text` closes it. */
  Schema.Struct({ op: Schema.Literal("reader"), title: Schema.String, text: Schema.String }),
  /** In one, so that no word is taken between the microphone going on and falling asleep. */
  Schema.Struct({
    op: Schema.Literal("listening"),
    on: Schema.Boolean,
    sleeping: Schema.Boolean,
  }),
  Schema.Struct({ op: Schema.Literal("control-key"), action: TandemControlKey }),
  Schema.Struct({ op: Schema.Literal("call"), line: TandemCallLine }),
  /** Whether this server can turn `local-audio` into words, which takes a downloaded model. */
  Schema.Struct({ op: Schema.Literal("local-hearing"), ready: Schema.Boolean }),
  /**
   * All the words of one stream of `local-audio` so far, which are in its first `audioMs`. Nothing
   * follows `done`.
   */
  Schema.Struct({
    op: Schema.Literal("local-words"),
    stream: Schema.Int,
    text: Schema.String,
    audioMs: Schema.Number,
    done: Schema.Boolean,
  }),
  /** Queues 16-bit mono PCM on the speaker; `first` cuts off what it was saying. */
  Schema.Struct({
    op: Schema.Literal("play"),
    pcm: Schema.Uint8ArrayFromBase64,
    rate: Schema.Number,
    first: Schema.Boolean,
    /** With `first`: names the reply for `reply-end` and `reply-over`. */
    turn: Schema.optionalKey(Schema.Int),
  }),
  /** Nothing more of this reply comes; `cut` also silences it. A `reply-over` always follows. */
  Schema.Struct({ op: Schema.Literal("reply-end"), turn: Schema.Int, cut: Schema.Boolean }),
  /** Opens the pill's composer. */
  Schema.Struct({ op: Schema.Literal("launcher") }),
  /** The agent has the pointer, so its clicks must go to what is under the pill. */
  Schema.Struct({ op: Schema.Literal("pointer-passthrough"), on: Schema.Boolean }),
  /** The agent types, so the keyboard goes to the user's app while the user types to Tandem. */
  Schema.Struct({ op: Schema.Literal("keyboard-passthrough"), on: Schema.Boolean }),
]);
export type TandemSurfaceOp = typeof TandemSurfaceOp.Type;

export const TandemSurfaceRequest = Schema.Struct({ id: Schema.Int, request: TandemSurfaceOp });
export type TandemSurfaceRequest = typeof TandemSurfaceRequest.Type;

export const TandemSurfaceReply = Schema.Struct({
  id: Schema.Int,
  ok: Schema.Boolean,
  /** Why not, in words for the agent and the user. */
  error: Schema.optionalKey(Schema.String),
  /** For `listening`: what the microphone does now. */
  listening: Schema.optionalKey(Schema.Boolean),
});
export type TandemSurfaceReply = typeof TandemSurfaceReply.Type;

/** Which words of the cluster call an utterance is; `settled` of its words can no longer change. */
const HeardByCall = Schema.Struct({
  callId: Schema.String,
  rev: Schema.Int,
  settled: Schema.Int,
  audioMs: Schema.Int,
});

export const TandemSurfaceEvent = Schema.Union([
  Schema.Struct({ event: Schema.Literal("listening"), state: TandemListeningState }),
  Schema.Struct({ event: Schema.Literal("opened") }),
  Schema.Struct({ event: Schema.Literal("closed") }),
  Schema.Struct({
    event: Schema.Literal("prompt"),
    text: Schema.String,
    /** Counts the user's requests. */
    generation: Schema.Int,
  }),
  /** All of an utterance so far, or once it is finished. */
  Schema.Struct({
    event: Schema.Literals(["transcript", "utterance"]),
    id: Schema.String,
    text: Schema.String,
    /** How long ago the microphone heard the last of these words, as recognition runs behind. */
    quietMs: Schema.Number,
    /** Some of it was said before the last `accountChanged` line. */
    otherAccount: Schema.optionalKey(Schema.Boolean),
    /** Absent when it was heard on this PC, where an utterance is finished once. */
    call: Schema.optionalKey(HeardByCall),
  }),
  /** 16 kHz mono PCM16 to hear on this PC. A new number begins a new stream of it. */
  Schema.Struct({
    event: Schema.Literal("local-audio"),
    stream: Schema.Int,
    pcm: Schema.Uint8ArrayFromBase64,
  }),
  /** No more audio is coming: `finish` wants its last words, and otherwise nobody wants any. */
  Schema.Struct({
    event: Schema.Literal("local-end"),
    stream: Schema.Int,
    finish: Schema.Boolean,
  }),
  /** The helper's event of the same name (`HelperCall` in the server's TandemCallSource.ts). */
  Schema.Struct({
    event: Schema.Literal("call"),
    callId: Schema.optionalKey(Schema.String),
    state: Schema.optionalKey(Schema.Literals(["wanted", "idle", "live", "ended"])),
    reason: Schema.optionalKey(Schema.String),
    frame: Schema.optionalKey(Schema.Unknown),
  }),
  /** The pill's Stop. */
  Schema.Struct({ event: Schema.Literal("stop") }),
  TandemReplyOver,
  TandemSessionHelperEvent,
]);
export type TandemSurfaceEvent = typeof TandemSurfaceEvent.Type;

export const TandemSurfaceLine = Schema.Union([TandemSurfaceReply, TandemSurfaceEvent]);
export type TandemSurfaceLine = typeof TandemSurfaceLine.Type;
