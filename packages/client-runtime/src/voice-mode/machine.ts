import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import type { ReadAloudState } from "../readAloud.ts";
import type { VoiceInputErrorCode, VoiceInputPhase } from "../voice-input/controller.ts";
import {
  advanceEndpointer,
  INITIAL_ENDPOINTER,
  utteranceEnded,
  VOICE_MODE_SILENCE_TIMEOUT_MS,
  type EndpointerState,
} from "./endpointer.ts";

/** A send whose turn has not appeared this long after dictation finished did not go out. */
const VOICE_MODE_SEND_TIMEOUT_MS = 15_000;
/** A finished utterance whose recording has not stopped this long after the send was queued. */
const VOICE_MODE_SUBMIT_TIMEOUT_MS = 5_000;
// A recording this long can end in a stream failure that a fresh one avoids.
const VOICE_MODE_RESTART_AFTER_MS = 10_000;

// Failures another recording cannot fix.
const LASTING_FAILURES: ReadonlySet<VoiceInputErrorCode> = new Set([
  "microphone-blocked",
  "microphone-missing",
  "unavailable",
  "language-unsupported",
  "draft-unavailable",
  "already-recording",
]);

const ACTIVE_RUN: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/** The open thread's latest turn, as voice mode needs it. */
export type VoiceModeTurn = {
  readonly runId: string | null;
  readonly status: OrchestrationV2RunStatus | null;
  /** The turn waits on the person for an approval or an answer. */
  readonly request: "approval" | "input" | null;
};

/** The thread composer's dictation. */
export type VoiceModeDictation = {
  readonly phase: VoiceInputPhase;
  readonly errorCode: VoiceInputErrorCode | null;
  /** A send waits for this recording's transcript, queued by voice mode or by hand. */
  readonly sendQueued: boolean;
};

export type VoiceModePauseReason = "approval" | "input" | "failed" | "interrupted";

export type VoiceModeNotice =
  | { readonly kind: "silence" }
  | { readonly kind: "no-voice" }
  | { readonly kind: "not-sent" }
  | { readonly kind: "read-error"; readonly message: string | null };

type Context = {
  readonly threadKey: string;
  readonly turn: VoiceModeTurn;
  /** Numbers recordings, so a late result from an earlier one is dropped. */
  readonly attempt: number;
  /** The person was told once that replies cannot be read aloud here. */
  readonly noVoiceNoticeShown: boolean;
};

export type VoiceModeState =
  | { readonly phase: "off" }
  | (Context & {
      readonly phase: "listening";
      /** When this listening began; silence is measured from here. */
      readonly since: number;
      /** Starting the recording returned; one still opening then can end without ever recording. */
      readonly startSettled: boolean;
      readonly recordingSince: number | null;
      readonly endpointer: EndpointerState;
      /** When voice mode asked to send the finished utterance. */
      readonly submittedAt: number | null;
    })
  | (Context & {
      readonly phase: "sending";
      /** The latest run before this message, so its own run is recognised. */
      readonly previousRunId: string | null;
      readonly dictationIdleSince: number | null;
    })
  | (Context & {
      readonly phase: "working";
      readonly runId: string;
      /** Set once the run completed, while its reply is looked up. */
      readonly settled: boolean;
    })
  | (Context & {
      readonly phase: "speaking";
      readonly readId: string;
      /** Read Aloud began; its return to idle ends the reading. */
      readonly started: boolean;
    })
  | (Context & {
      readonly phase: "paused";
      readonly reason: VoiceModePauseReason;
      readonly runId: string;
    });

export type VoiceModeEvent =
  | {
      readonly type: "enable";
      readonly threadKey: string;
      readonly at: number;
      readonly turn: VoiceModeTurn;
    }
  | { readonly type: "disable" }
  /** The voice mode control: stops a reading, resumes a stopped turn, or ends voice mode. */
  | { readonly type: "toggle"; readonly at: number }
  | { readonly type: "escape"; readonly at: number }
  /** Send pressed by hand on a typed draft, before anything was said into the open recording. */
  | { readonly type: "send-typed"; readonly at: number }
  | { readonly type: "dictation"; readonly at: number; readonly dictation: VoiceModeDictation }
  /** Starting a recording finished, whether or not it records. */
  | {
      readonly type: "listen-settled";
      readonly at: number;
      readonly attempt: number;
      readonly dictation: VoiceModeDictation;
    }
  | {
      readonly type: "sample";
      readonly at: number;
      readonly level: number;
      readonly previewLength: number;
    }
  | { readonly type: "tick"; readonly at: number }
  | { readonly type: "turn"; readonly at: number; readonly turn: VoiceModeTurn }
  /** The completed run's final reply, or null when it has none to read. */
  | {
      readonly type: "reply";
      readonly at: number;
      readonly runId: string;
      readonly reply: { readonly readId: string; readonly markdown: string } | null;
      /** This device has a voice to read it with. */
      readonly voice: boolean;
    }
  | { readonly type: "reading"; readonly at: number; readonly reading: ReadAloudState }
  /** `start` on Read Aloud returned. */
  | {
      readonly type: "speak-settled";
      readonly at: number;
      readonly readId: string;
      readonly reading: ReadAloudState;
    };

export type VoiceModeEffect =
  | { readonly type: "start-listening"; readonly attempt: number }
  | { readonly type: "submit" }
  | { readonly type: "cancel-listening" }
  | { readonly type: "find-reply"; readonly runId: string }
  | { readonly type: "speak"; readonly readId: string; readonly markdown: string }
  | { readonly type: "stop-speaking" }
  | { readonly type: "notice"; readonly notice: VoiceModeNotice };

export type VoiceModeTransition = {
  readonly state: VoiceModeState;
  readonly effects: ReadonlyArray<VoiceModeEffect>;
};

export const VOICE_MODE_OFF: VoiceModeState = { phase: "off" };

type OnState = Exclude<VoiceModeState, { phase: "off" }>;

const stay = (state: VoiceModeState): VoiceModeTransition => ({ state, effects: [] });

function contextOf(state: OnState): Context {
  return {
    threadKey: state.threadKey,
    turn: state.turn,
    attempt: state.attempt,
    noVoiceNoticeShown: state.noVoiceNoticeShown,
  };
}

function listen(
  context: Context,
  at: number,
  effects: ReadonlyArray<VoiceModeEffect> = [],
  since = at,
): VoiceModeTransition {
  const attempt = context.attempt + 1;
  return {
    state: {
      ...context,
      attempt,
      phase: "listening",
      since,
      startSettled: false,
      recordingSince: null,
      endpointer: INITIAL_ENDPOINTER,
      submittedAt: null,
    },
    effects: [...effects, { type: "start-listening", attempt }],
  };
}

function off(effects: ReadonlyArray<VoiceModeEffect> = []): VoiceModeTransition {
  return { state: VOICE_MODE_OFF, effects };
}

function withEffectsFirst(
  effects: ReadonlyArray<VoiceModeEffect>,
  transition: VoiceModeTransition,
): VoiceModeTransition {
  return { state: transition.state, effects: [...effects, ...transition.effects] };
}

const isActive = (turn: VoiceModeTurn) => turn.status !== null && ACTIVE_RUN.has(turn.status);

/** What a turn it watches means for voice mode: keep waiting, pause, read, or listen. */
function followRun(context: Context, runId: string, at: number): VoiceModeTransition {
  const { turn } = context;
  if (turn.runId !== runId) return stay({ ...context, phase: "working", runId, settled: false });
  if (turn.request) return stay({ ...context, phase: "paused", reason: turn.request, runId });
  switch (turn.status) {
    case "completed":
      return {
        state: { ...context, phase: "working", runId, settled: true },
        effects: [{ type: "find-reply", runId }],
      };
    case "failed":
      return stay({ ...context, phase: "paused", reason: "failed", runId });
    case "interrupted":
    case "cancelled":
      return stay({ ...context, phase: "paused", reason: "interrupted", runId });
    case "rolled_back":
      return listen(context, at);
    default:
      return stay({ ...context, phase: "working", runId, settled: false });
  }
}

/** A run that started without this loop sending it, such as one sent by hand or from another device. */
function newActiveRun(previous: VoiceModeTurn, next: VoiceModeTurn): string | null {
  return next.runId !== null && next.runId !== previous.runId && isActive(next) ? next.runId : null;
}

function onTurn(state: OnState, turn: VoiceModeTurn, at: number): VoiceModeTransition {
  const previous = state.turn;
  const context = { ...contextOf(state), turn };
  const started = newActiveRun(previous, turn);
  switch (state.phase) {
    case "listening":
      return started
        ? withEffectsFirst([{ type: "cancel-listening" }], followRun(context, started, at))
        : stay({ ...state, turn });
    case "sending":
      return turn.runId !== null && turn.runId !== state.previousRunId
        ? followRun(context, turn.runId, at)
        : stay({ ...state, turn });
    case "working":
      if (started) return followRun(context, started, at);
      // After a reconnect the latest run can be a newer one that already ended.
      if (state.settled && (turn.runId === null || turn.runId === state.runId))
        return stay({ ...state, turn });
      return followRun(context, turn.runId ?? state.runId, at);
    case "paused":
      if (started) return followRun(context, started, at);
      if (state.reason === "approval" || state.reason === "input")
        return turn.request === null
          ? followRun(context, turn.runId ?? state.runId, at)
          : stay({ ...state, turn, reason: turn.request });
      return stay({ ...state, turn });
    case "speaking":
      return started
        ? withEffectsFirst([{ type: "stop-speaking" }], followRun(context, started, at))
        : stay({ ...state, turn });
  }
}

function onDictation(
  state: OnState,
  dictation: VoiceModeDictation,
  at: number,
): VoiceModeTransition {
  // A recording begun by hand while a reply is read: the reading stops and voice mode listens.
  if (
    state.phase === "speaking" &&
    (dictation.phase === "preparing" || dictation.phase === "recording")
  )
    return listen(contextOf(state), at, [{ type: "stop-speaking" }]);
  if (state.phase === "listening") {
    const context = contextOf(state);
    switch (dictation.phase) {
      case "recording":
        return state.recordingSince === null
          ? stay({ ...state, recordingSince: at, endpointer: INITIAL_ENDPOINTER })
          : stay(state);
      case "transcribing":
      case "post-processing":
        // Stopped by hand without a send: the transcript stays in the draft and voice mode ends.
        return dictation.sendQueued || state.submittedAt !== null
          ? stay({
              ...context,
              phase: "sending",
              previousRunId: state.turn.runId,
              dictationIdleSince: null,
            })
          : off();
      case "error": {
        if (dictation.errorCode === "no-speech") return listen(context, at, [], state.since);
        const lasting = dictation.errorCode !== null && LASTING_FAILURES.has(dictation.errorCode);
        const restart =
          !lasting &&
          state.endpointer.lastSpeechAt === null &&
          state.recordingSince !== null &&
          at - state.recordingSince >= VOICE_MODE_RESTART_AFTER_MS;
        // The error stays on the composer, which says what went wrong.
        return restart ? listen(context, at, [], state.since) : off();
      }
      case "idle":
        // Discarded by hand, such as with Escape, or starting ended without a recording: a setup
        // prompt, a model download, or a refusal took over.
        return state.recordingSince !== null || state.startSettled ? off() : stay(state);
      case "preparing":
        return stay(state);
    }
  }
  if (state.phase === "sending") {
    if (dictation.phase === "error")
      return dictation.errorCode === "no-speech" ? listen(contextOf(state), at) : off();
    if (dictation.phase === "idle")
      return state.dictationIdleSince === null
        ? stay({ ...state, dictationIdleSince: at })
        : stay(state);
    return stay({ ...state, dictationIdleSince: null });
  }
  return stay(state);
}

function onReading(state: OnState, reading: ReadAloudState, at: number): VoiceModeTransition {
  // A reply read by hand while listening: the microphone closes until the reading ends.
  if (
    state.phase === "listening" &&
    state.submittedAt === null &&
    reading.id !== null &&
    (reading.status === "loading" || reading.status === "playing")
  )
    return {
      state: { ...contextOf(state), phase: "speaking", readId: reading.id, started: true },
      effects: [{ type: "cancel-listening" }],
    };
  if (state.phase !== "speaking") return stay(state);
  if (reading.status === "error")
    return listen(contextOf(state), at, [
      { type: "notice", notice: { kind: "read-error", message: reading.error ?? null } },
    ]);
  if (reading.status === "idle") return state.started ? listen(contextOf(state), at) : stay(state);
  // Another reply read by hand also keeps the microphone closed until it ends.
  return state.started ? stay(state) : stay({ ...state, started: true });
}

export function transitionVoiceMode(
  state: VoiceModeState,
  event: VoiceModeEvent,
): VoiceModeTransition {
  if (state.phase === "off") {
    if (event.type !== "enable") return stay(state);
    const context: Context = {
      threadKey: event.threadKey,
      turn: event.turn,
      attempt: 0,
      noVoiceNoticeShown: false,
    };
    // A reading or a recording begun by hand would otherwise run into the loop's own.
    return event.turn.runId !== null && (isActive(event.turn) || event.turn.request !== null)
      ? withEffectsFirst(
          [{ type: "cancel-listening" }],
          followRun(context, event.turn.runId, event.at),
        )
      : listen(context, event.at, [{ type: "stop-speaking" }]);
  }
  switch (event.type) {
    case "enable":
      return event.threadKey === state.threadKey
        ? stay(state)
        : transitionVoiceMode(transitionVoiceMode(state, { type: "disable" }).state, event);
    case "disable":
      return off(
        state.phase === "listening"
          ? [{ type: "cancel-listening" }]
          : state.phase === "speaking"
            ? [{ type: "stop-speaking" }]
            : [],
      );
    case "toggle":
      if (state.phase === "speaking")
        return listen(contextOf(state), event.at, [{ type: "stop-speaking" }]);
      if (state.phase === "paused" && (state.reason === "failed" || state.reason === "interrupted"))
        return listen(contextOf(state), event.at);
      return transitionVoiceMode(state, { type: "disable" });
    case "escape":
      return state.phase === "speaking"
        ? listen(contextOf(state), event.at, [{ type: "stop-speaking" }])
        : stay(state);
    case "send-typed":
      // A recording with nothing said sends nothing, so the draft goes out without it.
      return state.phase === "listening" &&
        state.endpointer.lastSpeechAt === null &&
        state.submittedAt === null
        ? {
            state: {
              ...contextOf(state),
              phase: "sending",
              previousRunId: state.turn.runId,
              dictationIdleSince: event.at,
            },
            effects: [{ type: "cancel-listening" }],
          }
        : stay(state);
    case "dictation":
      return onDictation(state, event.dictation, event.at);
    case "listen-settled":
      if (state.phase !== "listening" || event.attempt !== state.attempt) return stay(state);
      return onDictation({ ...state, startSettled: true }, event.dictation, event.at);
    case "sample": {
      if (
        state.phase !== "listening" ||
        state.recordingSince === null ||
        state.submittedAt !== null
      )
        return stay(state);
      const endpointer = advanceEndpointer(state.endpointer, event);
      return utteranceEnded(endpointer, event.at)
        ? { state: { ...state, endpointer, submittedAt: event.at }, effects: [{ type: "submit" }] }
        : stay({ ...state, endpointer });
    }
    case "tick":
      if (state.phase === "listening") {
        if (state.submittedAt !== null)
          return event.at - state.submittedAt >= VOICE_MODE_SUBMIT_TIMEOUT_MS
            ? off([{ type: "cancel-listening" }, { type: "notice", notice: { kind: "not-sent" } }])
            : stay(state);
        if (state.recordingSince !== null && utteranceEnded(state.endpointer, event.at))
          return {
            state: { ...state, submittedAt: event.at },
            effects: [{ type: "submit" }],
          };
        return state.endpointer.lastSpeechAt === null &&
          event.at - state.since >= VOICE_MODE_SILENCE_TIMEOUT_MS
          ? off([{ type: "cancel-listening" }, { type: "notice", notice: { kind: "silence" } }])
          : stay(state);
      }
      if (state.phase === "sending" && state.dictationIdleSince !== null)
        return event.at - state.dictationIdleSince >= VOICE_MODE_SEND_TIMEOUT_MS
          ? off([{ type: "notice", notice: { kind: "not-sent" } }])
          : stay(state);
      return stay(state);
    case "turn":
      return onTurn(state, event.turn, event.at);
    case "reply": {
      if (state.phase !== "working" || !state.settled || state.runId !== event.runId)
        return stay(state);
      const context = contextOf(state);
      if (event.reply === null) return listen(context, event.at);
      if (!event.voice) {
        return context.noVoiceNoticeShown
          ? listen(context, event.at)
          : listen({ ...context, noVoiceNoticeShown: true }, event.at, [
              { type: "notice", notice: { kind: "no-voice" } },
            ]);
      }
      return {
        state: { ...context, phase: "speaking", readId: event.reply.readId, started: false },
        effects: [{ type: "speak", ...event.reply }],
      };
    }
    case "reading":
      return onReading(state, event.reading, event.at);
    case "speak-settled":
      if (state.phase !== "speaking" || state.readId !== event.readId || state.started)
        return stay(state);
      // Nothing in the reply was speakable, so Read Aloud never started.
      return event.reading.status === "idle" || event.reading.status === "error"
        ? onReading({ ...state, started: true }, event.reading, event.at)
        : stay(state);
  }
}

/** What voice mode shows: its phase, with a queued send shown as sending. */
export type VoiceModeView =
  | { readonly phase: "off" }
  | { readonly phase: "listening" | "sending" | "working" | "speaking"; readonly threadKey: string }
  | { readonly phase: "paused"; readonly threadKey: string; readonly reason: VoiceModePauseReason };

export function voiceModeView(state: VoiceModeState): VoiceModeView {
  switch (state.phase) {
    case "off":
      return { phase: "off" };
    case "listening":
      return {
        phase: state.submittedAt === null ? "listening" : "sending",
        threadKey: state.threadKey,
      };
    case "paused":
      return { phase: "paused", threadKey: state.threadKey, reason: state.reason };
    default:
      return { phase: state.phase, threadKey: state.threadKey };
  }
}

/** Voice mode samples the microphone and the clock only while it listens or waits for a send. */
export function voiceModeNeedsClock(state: VoiceModeState): boolean {
  return state.phase === "listening" || state.phase === "sending";
}
