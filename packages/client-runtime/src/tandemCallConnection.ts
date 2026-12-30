// oxlint-disable effecttsgo/global-timers -- Plain callbacks: its owner is a window, not an Effect.
/**
 * The live connection to the orchestrator on our cluster, through TruSphere
 * (packages/contracts/src/tandemCall.ts), for an app that holds it. As in the Mac's helper
 * (native/desktop-control/TandemCall.swift), it carries the microphone's audio itself and hands
 * everything else between the call and The Hub's server. Nothing said is logged or stored.
 */
import {
  TANDEM_CALL_CLOSE,
  type TandemCallClientFrame,
  TandemCallServerFrame,
} from "@t3tools/contracts/tandemCall";
import type { TandemListeningState } from "@t3tools/contracts/tandemSession";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type CallUtterance,
  UnheardAudio,
  monotonicMs,
  pcmBytes,
  pcmMs,
  timed,
  TandemCallWords,
  WordTimes,
} from "./tandemCallHearing.ts";

export interface TandemCallSocket {
  readonly send: (data: string | Uint8Array) => void;
  readonly ping: () => void;
  readonly close: () => void;
}

/** After `close` it says nothing more. */
export type OpenTandemCallSocket = (
  grant: { readonly endpoint: string; readonly token: string },
  on: {
    readonly opened: () => void;
    readonly text: (text: string) => void;
    readonly pong: () => void;
    readonly closed: (code: number | undefined) => void;
  },
) => TandemCallSocket;

export type TandemCallEvent =
  /** The connection is up, and nothing was sent on it yet. */
  | { readonly kind: "opened" }
  /** The call listens and decides. */
  | { readonly kind: "live" }
  | {
      readonly kind: "words";
      readonly utterances: ReadonlyArray<CallUtterance>;
      readonly rev: number;
      readonly audioMs: number;
    }
  /** The microphone closed, and every word it heard is out. */
  | { readonly kind: "heard-out" }
  | { readonly kind: "frame"; readonly frame: TandemCallServerFrame }
  | { readonly kind: "ended"; readonly reason: string };

/** A connection that does not answer a ping within this is treated as dropped. */
const ANSWERS_WITHIN_MS = 5_000;
const READY_WITHIN_MS = 10_000;
const LONGEST_FRAME = pcmBytes(100);

const decodeFrame = Schema.decodeUnknownOption(Schema.fromJsonString(TandemCallServerFrame));
const reasonOf = (code: number | undefined) =>
  Object.entries(TANDEM_CALL_CLOSE).find(([, closes]) => closes === code)?.[0];

export class TandemCallConnection {
  readonly callId: string;
  isOpen = false;
  /** The call was told who is talking to it, so the microphone is its own. */
  joined = false;
  isLive = false;
  /** The account changed since, so what it heard is not for the next call. */
  otherAccount = false;
  /** Audio the call was sent that is in none of its words yet. */
  readonly unheard = new UnheardAudio();

  private readonly socket: TandemCallSocket;
  private readonly tell: (event: TandemCallEvent) => void;
  private readonly words: TandemCallWords;
  private readonly times = new WordTimes();
  private newest = { rev: 0, audioMs: 0 };
  /** How much audio the call was sent before `unheard` begins. */
  private before = 0;
  private sent = 0;
  private listening: TandemListeningState = "off";
  private microphoneOpen = false;
  /** Off sends nothing, so what the server says meanwhile waits here. */
  private later: TandemCallClientFrame[] = [];
  private refused: string | undefined;
  private over = false;
  private pinged = false;
  private readyBy: ReturnType<typeof setTimeout> | undefined;
  private watching: ReturnType<typeof setInterval> | undefined;

  constructor(
    grant: { readonly callId: string; readonly endpoint: string; readonly token: string },
    open: OpenTandemCallSocket,
    tell: (event: TandemCallEvent) => void,
  ) {
    this.callId = grant.callId;
    this.words = new TandemCallWords(grant.callId);
    this.tell = tell;
    const on: Parameters<OpenTandemCallSocket>[1] = {
      opened: () => {
        if (this.over) return;
        this.isOpen = true;
        this.watching = setInterval(() => this.watch(), ANSWERS_WITHIN_MS);
        tell({ kind: "opened" });
      },
      text: (text) => {
        if (!this.over) this.take(text);
      },
      pong: () => (this.pinged = false),
      closed: (code) => this.close(this.refused ?? reasonOf(code) ?? "dropped"),
    };
    try {
      this.socket = open(grant, on);
    } catch {
      this.socket = { send: () => {}, ping: () => {}, close: () => {} };
      // Its owner has it only once this returns.
      queueMicrotask(() => on.closed(undefined));
    }
  }

  /** How long ago the microphone heard the last of these words. */
  quietMs(utterance: CallUtterance) {
    return Math.round(monotonicMs() - this.times.of(utterance, this.newest.audioMs));
  }

  /** What was being said when the call ended. */
  get unfinished() {
    const utterance = this.words.unfinished;
    return utterance && { utterance, ...this.newest };
  }

  /** Gives the call the microphone, and first the audio held for it, which ended at `heardAt`. */
  join(
    hello: TandemCallClientFrame,
    listening: TandemListeningState,
    pushToTalk: boolean,
    held: ReadonlyArray<Uint8Array>,
    heardAt: number,
  ) {
    if (this.over || this.joined || hello.type !== "hello") return;
    this.joined = true;
    this.readyBy = setTimeout(() => this.close("slow"), READY_WITHIN_MS);
    this.listening = listening;
    this.microphoneOpen = true;
    this.send({ ...hello, listening });
    this.send({ type: "mic", state: "open", pushToTalk });
    for (const piece of timed(held, heardAt)) this.hears(piece.pcm, piece.heardAt);
  }

  /** What the microphone does now; `held` is what it heard as it opened, up to `heardAt`. */
  listens(
    state: TandemListeningState,
    pushToTalk: boolean,
    held: ReadonlyArray<Uint8Array>,
    heardAt: number,
  ) {
    if (this.over || !this.joined || state === this.listening) return;
    if (state === "off") this.closeMicrophone(pushToTalk);
    const before = this.listening;
    this.listening = state;
    if (before === "off") {
      this.microphoneOpen = true;
      this.send({ type: "mic", state: "open", pushToTalk });
    }
    this.send({ type: "listening", state });
    this.unheard.clear();
    this.before = this.sent;
    if (state === "off") return;
    for (const piece of timed(held, heardAt)) this.hears(piece.pcm, piece.heardAt);
    const waiting = this.later;
    this.later = [];
    for (const frame of waiting) this.send(frame);
  }

  /** The key was let go: `heard-out` follows once the last words are in. */
  letGo(pushToTalk: boolean) {
    if (!this.over && this.joined) this.closeMicrophone(pushToTalk);
  }

  /** A frame from the server. */
  pass(frame: TandemCallClientFrame) {
    if (this.over || !this.joined) return;
    if (this.listening !== "off") this.send(frame);
    else if (frame.type !== "spoke") this.later.push(frame);
  }

  hears(pcm: Uint8Array, heardAt: number) {
    if (this.over || !this.microphoneOpen) return;
    this.times.add(pcmMs(this.sent), heardAt);
    for (let at = 0; at < pcm.length; at += LONGEST_FRAME) {
      this.socket.send(pcm.subarray(at, at + LONGEST_FRAME));
    }
    this.sent += pcm.length;
    if (this.listening === "listening") this.before += this.unheard.add(pcm);
  }

  close(reason: string) {
    if (this.over) return;
    this.over = true;
    clearInterval(this.watching);
    clearTimeout(this.readyBy);
    this.socket.close();
    this.tell({ kind: "ended", reason });
  }

  private closeMicrophone(pushToTalk: boolean) {
    if (!this.microphoneOpen) return;
    this.microphoneOpen = false;
    this.send({ type: "mic", state: "closed", pushToTalk });
  }

  private send(frame: TandemCallClientFrame) {
    this.socket.send(JSON.stringify(frame));
  }

  private take(text: string) {
    const frame = Option.getOrUndefined(decodeFrame(text));
    if (frame === undefined) return;
    switch (frame.type) {
      case "ready":
        clearTimeout(this.readyBy);
        this.isLive = true;
        return this.tell({ kind: "live" });
      case "transcript": {
        const { rev, audioMs } = frame;
        this.newest = { rev, audioMs };
        const utterances = this.words.take(frame);
        this.before += this.unheard.dropFirst(pcmBytes(audioMs) - this.before);
        this.tell({ kind: "words", utterances, rev, audioMs });
        if (frame.final === true) this.tell({ kind: "heard-out" });
        return;
      }
      case "refused":
        this.refused = frame.reason;
        return;
      default:
        return this.tell({ kind: "frame", frame });
    }
  }

  private watch() {
    if (this.pinged) return this.close("dropped");
    this.pinged = true;
    this.socket.ping();
  }
}
