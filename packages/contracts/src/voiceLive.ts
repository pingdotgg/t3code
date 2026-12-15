import * as Schema from "effect/Schema";

import { ThreadId } from "./baseSchemas.ts";

/**
 * Live voice talks to a local speech-to-speech model on the environment, which hands real work
 * to the agent of the chat on screen, or to a new chat started from the home composer. Audio frames are binary: the client sends 16 kHz mono PCM16, the
 * environment sends back 24 kHz mono PCM16.
 */
export const VOICE_LIVE_PATH = "/ws/voice-live";
export const VOICE_LIVE_INPUT_SAMPLE_RATE = 16_000;
export const VOICE_LIVE_OUTPUT_SAMPLE_RATE = 24_000;
export const VOICE_LIVE_MAX_CHUNK_BYTES = VOICE_LIVE_INPUT_SAMPLE_RATE * 2;

export const VoiceLiveCommand = Schema.Union([
  /** `threadId` is the chat on screen; null on the home screen. */
  Schema.Struct({ type: Schema.Literal("start"), threadId: Schema.NullOr(ThreadId) }),
  /** The chat on screen changed. */
  Schema.Struct({ type: Schema.Literal("focus"), threadId: Schema.NullOr(ThreadId) }),
  /** The user stopped talking: answer what was heard since the last commit. */
  Schema.Struct({ type: Schema.Literal("commit") }),
  /** The user talked over the reply: drop the rest of it. */
  Schema.Struct({ type: Schema.Literal("interrupt") }),
]);
export type VoiceLiveCommand = typeof VoiceLiveCommand.Type;

export const VoiceLiveEvent = Schema.Union([
  /** A first start is downloading the voice model; sent until it is ready. */
  Schema.Struct({
    type: Schema.Literal("preparing"),
    downloaded: Schema.Number,
    total: Schema.Number,
  }),
  Schema.Struct({ type: Schema.Literal("ready") }),
  /** Text of the spoken reply, as it streams. */
  Schema.Struct({ type: Schema.Literal("say"), delta: Schema.String }),
  Schema.Struct({ type: Schema.Literal("reply-done") }),
  Schema.Struct({
    type: Schema.Literal("task"),
    task: Schema.String,
    status: Schema.Literals(["working", "done", "failed"]),
  }),
  /** No chat is open: send this as a new chat from the home composer, then focus it. */
  Schema.Struct({ type: Schema.Literal("start-thread"), task: Schema.String }),
  Schema.Struct({ type: Schema.Literal("error"), message: Schema.String }),
]);
export type VoiceLiveEvent = typeof VoiceLiveEvent.Type;
