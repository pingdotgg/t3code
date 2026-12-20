import type { MessageId, ScopedThreadRef } from "@t3tools/contracts";

import { isMicrophonePermissionError } from "../voice-input/controller.ts";
import { createSpeechEndpointer } from "./endpointing.ts";
import {
  findVoiceModeSpeech,
  VOICE_MODE_OPENING,
  voiceModeSentences,
  type VoiceModeReplyPart,
  type VoiceModeThread,
} from "./reply.ts";

export type VoiceModeTranscript = { readonly text: string; readonly final: boolean };

/** Why capture stopped without the controller asking. */
export type VoiceModeInterruption =
  | "microphone-disconnected"
  | "transcription-failed"
  /** Other speech started playing, which the microphone would hear as the person. */
  | "read-aloud-busy";

export interface VoiceModeMicrophone {
  readonly release: () => void;
  readonly onInterrupted: (listener: (reason: VoiceModeInterruption) => void) => () => void;
  /** Live text, then one final transcript once `finish` stops capture; an empty final heard no speech. */
  readonly onTranscript: (listener: (transcript: VoiceModeTranscript) => void) => () => void;
  /** Input loudness from 0 to 1 while capturing; without it, only a manual `finish` ends speech. */
  readonly onLevel?: ((listener: (level: number) => void) => () => void) | undefined;
  readonly finish: () => void;
}

export type VoiceModeSession = ScopedThreadRef & { readonly id: number };

/**
 * Part of a reply to read: `text` is the message's markdown up to where this part ends, read from
 * markdown offset `from`, or from the top without it.
 */
export type VoiceModeReply = {
  readonly messageId: MessageId;
  readonly text: string;
  readonly from?: number;
};

export type VoiceModeSubmission =
  /** The thread accepted the user message with this id. */
  | { readonly kind: "sent"; readonly messageId: MessageId }
  /** Nothing was sent. */
  | { readonly kind: "blocked" }
  /** The message may or may not have reached the thread. */
  | { readonly kind: "uncertain" };

/** Why voice cannot listen or send in the thread now; each needs the person before voice continues. */
export type VoiceModeBlocker =
  | "draft-in-use"
  | "thread-busy"
  /** A message sent now would answer the approval instead of the agent. */
  | "approval-pending"
  | "question-pending"
  /** A message sent now would wait in the outbox, and its reply could not be heard. */
  | "disconnected"
  | "unsupported"
  | "read-aloud-busy";

/** What took the person away from the session; capture, the turn and playback stop until resume. */
export type VoiceModeSuspension = "backgrounded" | "screen-left" | "disconnected";

/** How long a send may take to be accepted before its delivery counts as unknown. */
export const VOICE_MODE_SUBMIT_TIMEOUT_MS = 30_000;

export type VoiceModePauseReason =
  | VoiceModeBlocker
  | VoiceModeInterruption
  | VoiceModeSuspension
  | "muted"
  | "reading-stopped"
  | "microphone-blocked"
  | "microphone-failed"
  | "no-speech"
  | "send-blocked"
  | "send-uncertain"
  | "no-reply"
  | "playback-failed";

export type VoiceModeState =
  | { readonly phase: "off" }
  | {
      readonly phase: "starting" | "finalizing" | "submitting" | "waiting";
      readonly session: VoiceModeSession;
    }
  | { readonly phase: "listening"; readonly session: VoiceModeSession; readonly transcript: string }
  | {
      readonly phase: "speaking";
      readonly session: VoiceModeSession;
      readonly messageId: MessageId;
    }
  | {
      readonly phase: "paused";
      readonly session: VoiceModeSession;
      readonly reason: VoiceModePauseReason;
      /** A transcript that was not delivered, or whose delivery is unknown, for the person to review. */
      readonly transcript?: string;
    };

export type VoiceModeControllerDependencies = {
  /** Asked before listening, and again with the `transcript` about to be sent, which the draft may hold. */
  readonly readBlocker: (session: VoiceModeSession, transcript?: string) => VoiceModeBlocker | null;
  readonly openMicrophone: (signal: AbortSignal) => Promise<VoiceModeMicrophone>;
  /** Sends through the thread's ordinary message path, settling once the thread accepted it or not. */
  readonly submit: (session: VoiceModeSession, text: string) => Promise<VoiceModeSubmission>;
  /** Calls `listener` with the thread as it is now, then on each change. */
  readonly watchThread: (
    session: VoiceModeSession,
    listener: (thread: VoiceModeThread) => void,
  ) => () => void;
  /**
   * Settles once the reply stopped playing: true when it played to the end, false when `signal`
   * or anything else, such as the reply's own Read aloud button, stopped it.
   */
  readonly speak: (
    session: VoiceModeSession,
    reply: VoiceModeReply,
    signal: AbortSignal,
  ) => Promise<boolean>;
  readonly onStateChange: (state: VoiceModeState) => void;
  /** How long silence lasts after speech before ending the utterance, in milliseconds. */
  readonly endOfSpeechMs?: () => number;
  readonly now?: () => number;
};

class Scope {
  private readonly abortController = new AbortController();
  private readonly cleanups = new Set<() => void>();

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get closed(): boolean {
    return this.signal.aborted;
  }

  own(cleanup: () => void): void {
    if (this.closed) cleanup();
    else this.cleanups.add(cleanup);
  }

  child(): Scope {
    const child = new Scope();
    const close = () => child.close();
    this.own(close);
    child.own(() => this.cleanups.delete(close));
    return child;
  }

  close(): void {
    if (this.closed) return;
    this.abortController.abort();
    for (const cleanup of [...this.cleanups].reverse()) {
      try {
        cleanup();
      } catch {}
    }
    this.cleanups.clear();
  }
}

const sameThread = (a: ScopedThreadRef, b: ScopedThreadRef) =>
  a.environmentId === b.environmentId && a.threadId === b.threadId;

type Sentences = ReturnType<typeof voiceModeSentences>;

const BREAK = /[.!?…:;。！？：；؟۔।॥\n]/u;

/**
 * Each message's sentences, parsed again only when they can have changed. Text streamed after
 * words that already follow the last break can settle no sentence until it holds a break itself.
 */
function sentenceCache() {
  const cached = new Map<
    MessageId,
    VoiceModeReplyPart & { readonly sentences: Sentences; readonly pastBreak: boolean }
  >();
  return (part: VoiceModeReplyPart): Sentences => {
    const hit = cached.get(part.messageId);
    if (hit && hit.settled === part.settled && part.text.startsWith(hit.text)) {
      const added = part.text.slice(hit.text.length);
      if (!added) return hit.sentences;
      const openingReady = hit.sentences.length === 0 && VOICE_MODE_OPENING.test(part.text);
      if (!openingReady && hit.pastBreak && !BREAK.test(added)) return hit.sentences;
    }
    const sentences = voiceModeSentences(part.text, part.settled);
    let lastBreak = part.text.length - 1;
    while (lastBreak >= 0 && !BREAK.test(part.text.charAt(lastBreak))) lastBreak--;
    const pastBreak = /\S/.test(part.text.slice(lastBreak + 1));
    cached.set(part.messageId, { ...part, sentences, pastBreak });
    return sentences;
  };
}

/**
 * Takes what to read next: every settled sentence of the first part with any unread, from the
 * first unread one. A later part waits until the parts before it settled. Sentences count as read
 * once taken, so a revision of one already read is not read again; the thread shows it.
 */
function takeReading(
  parts: ReadonlyArray<VoiceModeReplyPart>,
  read: Map<MessageId, number>,
  sentencesOf: (part: VoiceModeReplyPart) => Sentences,
): VoiceModeReply | null {
  for (const part of parts) {
    const sentences = sentencesOf(part);
    const done = read.get(part.messageId) ?? 0;
    const last = sentences.at(-1);
    if (last && sentences.length > done) {
      read.set(part.messageId, sentences.length);
      const text = part.text.slice(0, last.end);
      if (done === 0) return { messageId: part.messageId, text };
      return { messageId: part.messageId, text, from: sentences[done]!.start };
    }
    if (!part.settled) return null;
  }
  return null;
}

/**
 * Capture starts from `start` or `resume`, which callers wire to explicit user actions, and
 * again only after the session's own reply finished playing.
 */
export class VoiceModeController {
  private readonly dependencies: VoiceModeControllerDependencies;
  private current: VoiceModeState = { phase: "off" };
  private nextSessionId = 0;
  private session: { readonly value: VoiceModeSession; readonly scope: Scope } | null = null;
  /** The session's capture, turn or playback in progress. */
  private activity: Scope | null = null;
  private finishCapture: (() => void) | null = null;
  private suspendedSend: VoiceModeSuspension | null = null;

  constructor(dependencies: VoiceModeControllerDependencies) {
    this.dependencies = dependencies;
  }

  get state(): VoiceModeState {
    return this.current;
  }

  /** Revalidate a deferred composer send after native input has flushed. */
  canDispatch(pending: VoiceModeState, text: string): boolean {
    return (
      pending === this.current &&
      pending.phase === "submitting" &&
      this.suspendedSend === null &&
      this.dependencies.readBlocker(pending.session, text) === null
    );
  }

  start(target: ScopedThreadRef): Promise<void> {
    if (this.session && sameThread(this.session.value, target)) return this.resume();
    this.end();
    const scope = new Scope();
    this.session = {
      value: {
        environmentId: target.environmentId,
        threadId: target.threadId,
        id: ++this.nextSessionId,
      },
      scope,
    };
    return this.listen(this.session.value, scope.child());
  }

  resume(): Promise<void> {
    if (!this.session || this.current.phase !== "paused") return Promise.resolve();
    return this.listen(this.session.value, this.session.scope.child());
  }

  /** Ends the utterance; it is sent once its final transcript arrives. */
  finish(): void {
    if (this.current.phase !== "listening" || !this.finishCapture) return;
    const finish = this.finishCapture;
    this.finishCapture = null;
    this.setState({ phase: "finalizing", session: this.current.session });
    finish();
  }

  /** Drops the utterance in progress, unsent, and stops listening until `resume`. */
  mute(): void {
    const { phase } = this.current;
    if (phase === "starting" || phase === "listening" || phase === "finalizing")
      this.pause("muted");
  }

  /** Stops reading the reply aloud; the agent's work and the thread are untouched. */
  stopReading(): void {
    if (this.current.phase === "speaking") this.pause("reading-stopped");
  }

  /**
   * Stops capture, the turn and playback, sending and reading nothing more, until `resume`. A send
   * already in flight settles first, so the pause still says whether it was delivered.
   */
  suspend(reason: VoiceModeSuspension): void {
    const { phase } = this.current;
    if (phase === "off" || phase === "paused") return;
    if (phase === "submitting") this.suspendedSend = reason;
    else this.pause(reason);
  }

  targetChanged(target: ScopedThreadRef): void {
    if (this.session && !sameThread(this.session.value, target)) this.end();
  }

  end(): void {
    if (!this.session) return;
    this.session.scope.close();
    this.session = null;
    this.setState({ phase: "off" });
  }

  private pause(reason: VoiceModePauseReason): void {
    if (!this.session) return;
    this.activity?.close();
    this.setState({ phase: "paused", session: this.session.value, reason });
  }

  private async listen(session: VoiceModeSession, capture: Scope): Promise<void> {
    this.activity = capture;
    const blocker = this.dependencies.readBlocker(session);
    if (blocker) {
      capture.close();
      this.setState({ phase: "paused", session, reason: blocker });
      return;
    }
    this.setState({ phase: "starting", session });
    if (capture.closed) return;
    let microphone: VoiceModeMicrophone;
    try {
      microphone = await this.dependencies.openMicrophone(capture.signal);
    } catch (error) {
      if (capture.closed) return;
      capture.close();
      this.setState({
        phase: "paused",
        session,
        reason: isMicrophonePermissionError(error) ? "microphone-blocked" : "microphone-failed",
      });
      return;
    }
    capture.own(() => microphone.release());
    if (capture.closed) return;
    capture.own(
      microphone.onInterrupted((reason) => {
        if (capture.closed) return;
        capture.close();
        this.setState({ phase: "paused", session, reason });
      }),
    );
    if (capture.closed) return;
    if (microphone.onLevel) {
      const ends = createSpeechEndpointer(
        this.dependencies.now ?? Date.now,
        this.dependencies.endOfSpeechMs?.(),
      );
      capture.own(
        microphone.onLevel((level) => {
          if (!capture.closed && ends(level)) this.finish();
        }),
      );
    }
    capture.own(
      microphone.onTranscript(({ text, final }) => {
        if (capture.closed) return;
        if (!final) {
          if (this.current.phase === "listening")
            this.setState({ phase: "listening", session, transcript: text });
          return;
        }
        capture.close();
        this.submit(session, text);
      }),
    );
    this.finishCapture = microphone.finish;
    capture.own(() => {
      if (this.finishCapture === microphone.finish) this.finishCapture = null;
    });
    this.setState({ phase: "listening", session, transcript: "" });
  }

  private submit(session: VoiceModeSession, text: string): void {
    const owner = this.session;
    if (owner?.value !== session) return;
    if (!text.trim()) {
      this.setState({ phase: "paused", session, reason: "no-speech" });
      return;
    }
    // The thread may have changed while the person spoke; an automatic send must not land in it.
    const blocker = this.dependencies.readBlocker(session, text);
    if (blocker) {
      this.setState({ phase: "paused", session, reason: blocker, transcript: text });
      return;
    }
    const turn = owner.scope.child();
    this.activity = turn;
    const pause = (reason: VoiceModePauseReason) => this.pauseTurn(turn, session, reason, text);
    this.suspendedSend = null;
    this.setState({ phase: "submitting", session });
    // oxlint-disable-next-line effecttsgo/global-timers -- the controller runs in the client, outside an Effect runtime.
    const timeout = setTimeout(() => pause("send-uncertain"), VOICE_MODE_SUBMIT_TIMEOUT_MS);
    turn.own(() => clearTimeout(timeout));
    this.dependencies.submit(session, text).then(
      (result) => {
        clearTimeout(timeout);
        if (turn.closed) return;
        if (result.kind === "blocked") return pause("send-blocked");
        if (result.kind === "uncertain") return pause("send-uncertain");
        // Delivered: the thread shows the message and its reply.
        if (this.suspendedSend) return this.pauseTurn(turn, session, this.suspendedSend);
        this.setState({ phase: "waiting", session });
        this.readReply(session, turn, result.messageId, text);
      },
      () => pause("send-uncertain"),
    );
  }

  /**
   * Reads the answer of the run `userMessageId` started as its sentences settle, one reading at a
   * time, and listens again once the run completed and all of it was read. Capture stays off
   * until then, so the microphone never hears the reply.
   */
  private readReply(
    session: VoiceModeSession,
    turn: Scope,
    userMessageId: MessageId,
    transcript: string,
  ): void {
    const owner = this.session;
    if (owner?.value !== session) return;
    const watching = turn.child();
    const sentences = sentenceCache();
    const read = new Map<MessageId, number>();
    let thread: VoiceModeThread | null = null;
    let reading = false;
    const next = () => {
      if (turn.closed || !thread) return;
      // Only the message this send created identifies the reply; equal text from elsewhere does not.
      const speech = findVoiceModeSpeech(thread, userMessageId);
      if (speech.kind === "none") return this.pauseTurn(turn, session, "no-reply", transcript);
      if (reading) return;
      const reply = takeReading(speech.parts, read, sentences);
      if (reply) {
        if (speech.kind === "complete" && !takeReading(speech.parts, read, sentences))
          watching.close();
        return play(reply);
      }
      if (speech.kind !== "complete") {
        if (this.current.phase === "speaking") this.setState({ phase: "waiting", session });
        return;
      }
      turn.close();
      void this.listen(session, owner.scope.child());
    };
    const play = (reply: VoiceModeReply) => {
      reading = true;
      const playback = turn.child();
      this.setState({ phase: "speaking", session, messageId: reply.messageId });
      this.dependencies.speak(session, reply, playback.signal).then(
        (finished) => {
          if (playback.closed) return;
          playback.close();
          reading = false;
          if (finished) return next();
          const replaced = this.dependencies.readBlocker(session) === "read-aloud-busy";
          this.pauseTurn(turn, session, replaced ? "read-aloud-busy" : "reading-stopped");
        },
        () => {
          if (!playback.closed) this.pauseTurn(turn, session, "playback-failed");
        },
      );
    };
    watching.own(
      this.dependencies.watchThread(session, (latest) => {
        thread = latest;
        next();
      }),
    );
  }

  private pauseTurn(
    turn: Scope,
    session: VoiceModeSession,
    reason: VoiceModePauseReason,
    transcript?: string,
  ): void {
    if (turn.closed) return;
    turn.close();
    this.setState({
      phase: "paused",
      session,
      reason,
      ...(transcript === undefined ? {} : { transcript }),
    });
  }

  private setState(state: VoiceModeState): void {
    this.current = state;
    this.dependencies.onStateChange(state);
  }
}
