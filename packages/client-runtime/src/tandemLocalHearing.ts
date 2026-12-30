/**
 * The live session's hearing without the cluster call, for an app whose server has the speech model
 * (apps/server/src/desktopControl/TandemLocalHearing.ts). Cuts the microphone's audio into streams at
 * the pauses, and their words into utterances, as `RealtimeVoiceEndpointer` does on the Mac
 * (native/desktop-control/VoiceEndpointing.swift). Its clock is the audio itself. Held in memory only.
 */
import type { TandemSurfaceEvent } from "@t3tools/contracts/tandemSurface";

import type { CallRest } from "./tandemCallConnection.ts";
import {
  HEARD,
  type HeardAudio,
  isMeaningfulUtterance,
  loudness,
  pcmBytes,
  pcmMs,
  UnheardAudio,
  WordTimes,
} from "./tandemCallHearing.ts";

/** Quiet for this long ends a stream, which brings its last words. Where a finished sentence ends. */
const PAUSE_MS = 600;
const UTTERANCE_PAUSE_MS = 800;
/** After words that sound unfinished. */
const TRAILING_PAUSE_MS = 1_500;
/** Speech has words within this, a model's loading included, so what goes on without any is noise. */
const WORDLESS_MS = 10_000;
/** Recognition misses a first word without about 400 ms before it, and it begins quieter than that. */
const LEAD_MS = 600;
/** The call can take over once nobody has spoken for this long. */
const BREATH_MS = 400;

const FILLERS = ["um", "uh", "er", "erm", "hmm", "mm"];
const UNFINISHED = new Set(
  `a an the and or but so because for to of with in on at from about like is was are if that which my
  your`
    .split(/\s+/)
    .concat(FILLERS),
);

/** The recognizer puts a period at every pause, so the last word outranks it. */
const pauseAfter = (text: string) => {
  const last = /([\p{L}']+)[^\p{L}']*$/u.exec(text.toLowerCase())?.[1] ?? "";
  if (UNFINISHED.has(last) || /[,…]$/.test(text)) return TRAILING_PAUSE_MS;
  return /[.?!]$/.test(text) ? PAUSE_MS : UTTERANCE_PAUSE_MS;
};

interface Stream {
  readonly id: number;
  readonly startedAt: number;
  text: string;
  /** When its words last changed. */
  changedAt: number;
  /** How much of it was sent. */
  sentMs: number;
  readonly times: WordTimes;
  /** When its words were said. */
  heardAt: number;
  /** How much of it the call had heard before, and how much of it is in words now. */
  againMs: number;
  toldMs: number;
  done: boolean;
}

interface Utterance {
  readonly id: string;
  /** What the call showed of it, which stands until its audio was heard again, or if nothing is in there. */
  readonly call: NonNullable<CallRest["again"]> | undefined;
  readonly streams: Stream[];
  /** Whatever is said next is another one. */
  over: boolean;
  /** Some of it was said before the account changed. */
  otherAccount: boolean;
  told: string;
}

export interface TandemLocalHearingPorts {
  readonly emit: (
    event: Extract<TandemSurfaceEvent, { readonly event: "local-audio" | "local-end" }>,
  ) => void;
  readonly say: (utterance: {
    readonly id: string;
    readonly text: string;
    readonly final: boolean;
    /** When the last of these words were said. */
    readonly heardAt: number;
    readonly otherAccount: boolean;
  }) => void;
  /** Every word of what was heard is out. */
  readonly heardOut: () => void;
}

export class TandemLocalHearing {
  private readonly ports: TandemLocalHearingPorts;
  /** Oldest first; only the last can still go on. */
  private utterances: Utterance[] = [];
  private stream: Stream | undefined;
  private streams = 0;
  private count = 0;
  private now = 0;
  private spokeAt = -Infinity;
  private readonly lead = new UnheardAudio();
  private resuming = false;

  constructor(ports: TandemLocalHearingPorts) {
    this.ports = ports;
  }

  /** Nobody is speaking, and every word is out. */
  get paused() {
    return this.utterances.length === 0 && this.now - this.spokeAt > BREATH_MS;
  }

  get isHeardOut() {
    return this.utterances.length === 0;
  }

  hears(piece: HeardAudio) {
    const { pcm, heardAt } = piece;
    this.now += pcmMs(pcm.length);
    if (loudness(pcm) > HEARD) this.spokeAt = this.now;
    if (this.stream === undefined) {
      this.lead.add(piece);
      if (this.spokeAt < this.now) {
        this.lead.keepLast(pcmBytes(LEAD_MS));
        return this.settle();
      }
      this.begin(heardAt);
      for (const before of this.lead.take()) this.send(before);
    } else {
      this.send(piece);
    }
    const stream = this.stream!;
    if (this.now - this.spokeAt >= PAUSE_MS) this.endStream();
    else if (
      !this.resuming &&
      this.now - Math.max(stream.startedAt, stream.changedAt) >= WORDLESS_MS
    ) {
      this.endStream();
      this.last!.over = true;
    }
    this.settle();
  }

  /** What the server heard, in the first `audioMs` of the stream. */
  words(id: number, text: string, done: boolean, audioMs: number) {
    const utterance = this.utterances.find((one) => one.streams.some((stream) => stream.id === id));
    const stream = utterance?.streams.find((one) => one.id === id);
    if (utterance === undefined || stream === undefined) return;
    if (text !== stream.text) stream.changedAt = this.now;
    stream.text = text;
    if (text !== "") stream.heardAt = stream.times.of({ id: "", text }, audioMs);
    stream.toldMs = audioMs;
    stream.done = done;
    // It ends one by itself only when it failed. The next sound starts another.
    if (done && this.stream === stream) this.stream = undefined;
    this.settle();
  }

  /** Goes on where the call stopped. */
  resume({ audio, again }: CallRest, otherAccount: boolean) {
    this.lead.clear();
    const utterance = again && this.addUtterance(again.id, again);
    if (again !== undefined) this.spokeAt = this.now;
    // Pauses in what the call heard as one utterance don't cut it.
    const saidAt = this.now + (again?.saidMs ?? 0);
    this.resuming = true;
    for (const piece of audio) {
      this.hears(piece);
      const paused = this.now >= saidAt && this.now - this.spokeAt >= UTTERANCE_PAUSE_MS;
      if (paused && this.last !== undefined) this.last.over = true;
    }
    this.resuming = false;
    // Its words had no chance to come yet.
    if (this.stream !== undefined) this.stream.changedAt = this.now;
    for (const stream of utterance?.streams ?? []) stream.againMs = stream.sentMs;
    if (otherAccount) this.accountChanged();
    this.settle();
  }

  /** Whatever was said so far is for no call after this. */
  accountChanged() {
    this.lead.clear();
    for (const utterance of this.utterances) utterance.otherAccount = true;
  }

  /** No more audio is coming, and what was said is wanted. */
  finish() {
    if (this.stream !== undefined) this.endStream();
    this.lead.clear();
    if (this.last !== undefined) this.last.over = true;
    this.settle();
  }

  /** The speech model is gone. What the call showed and was to be heard again stands. */
  fail() {
    for (const { id, call, told, otherAccount } of this.utterances) {
      if (call === undefined) continue;
      this.ports.say({ id, text: told, final: true, heardAt: call.heardAt, otherAccount });
    }
    this.drop();
  }

  /** What was said is for nobody. */
  drop() {
    for (const { streams } of this.utterances) {
      for (const { id, done } of streams) {
        if (!done) this.ports.emit({ event: "local-end", stream: id, finish: false });
      }
    }
    this.utterances = [];
    this.stream = undefined;
    this.lead.clear();
    this.spokeAt = -Infinity;
  }

  /** What it kept of the quiet since the last word, for the call that takes over in a pause. */
  takeLead() {
    this.lead.keepLast(pcmBytes(Math.min(LEAD_MS, this.now - this.spokeAt)));
    return this.lead.take();
  }

  private get last() {
    return this.utterances.at(-1);
  }

  private addUtterance(id: string, call?: CallRest["again"]) {
    const told = call?.shown ?? "";
    const utterance: Utterance = {
      id,
      call,
      streams: [],
      over: false,
      otherAccount: false,
      told,
    };
    this.utterances.push(utterance);
    return utterance;
  }

  private begin(heardAt: number) {
    this.streams += 1;
    const stream: Stream = {
      id: this.streams,
      startedAt: this.now,
      text: "",
      changedAt: this.now,
      sentMs: 0,
      times: new WordTimes(),
      heardAt,
      againMs: 0,
      toldMs: 0,
      done: false,
    };
    const utterance =
      this.last?.over === false ? this.last : this.addUtterance(`pc:${(this.count += 1)}`);
    utterance.streams.push(stream);
    this.stream = stream;
  }

  private send({ pcm, heardAt }: HeardAudio) {
    const stream = this.stream!;
    // Words are as old as their sound, whatever quiet came after it.
    if (stream.sentMs === 0 || loudness(pcm) > HEARD) stream.times.add(stream.sentMs, heardAt);
    stream.sentMs += pcmMs(pcm.length);
    this.ports.emit({ event: "local-audio", stream: stream.id, pcm });
  }

  private endStream() {
    this.ports.emit({ event: "local-end", stream: this.stream!.id, finish: true });
    this.stream = undefined;
  }

  /** Tells what is new, and finishes what is over, oldest first. */
  private settle() {
    if (this.resuming) return;
    const waited = this.utterances.length > 0;
    for (;;) {
      const [utterance] = this.utterances;
      if (utterance === undefined) break;
      const { id, call, streams, otherAccount } = utterance;
      if (streams.some(({ done, toldMs, againMs }) => !done && toldMs < againMs)) return;
      if (
        call !== undefined &&
        !streams.some(({ againMs, text }) => againMs > 0 && isMeaningfulUtterance(text))
      ) {
        // A word still being said has none yet.
        if (streams.some(({ done, againMs }) => !done && againMs > 0)) return;
        this.ports.say({ id, text: call.shown, final: true, heardAt: call.heardAt, otherAccount });
        this.utterances.shift();
        // What was said since is another one.
        const since = streams.filter(({ done, text }) => !done || text !== "");
        if (since.length > 0) {
          this.count += 1;
          const next = { ...utterance, id: `pc:${this.count}`, call: undefined, told: "" };
          this.utterances.unshift({ ...next, streams: since });
        }
        continue;
      }
      const text = streams.flatMap((stream) => (stream.text === "" ? [] : [stream.text])).join(" ");
      const newest = streams.findLast((stream) => stream.text !== "") ?? streams.at(-1)!;
      const { heardAt } = newest;
      const done = streams.every((stream) => stream.done);
      const final = done && (utterance.over || this.now - this.spokeAt >= pauseAfter(text));
      if (final) {
        this.utterances.shift();
        const said = isMeaningfulUtterance(text) ? text : "";
        // Nothing was said after all.
        if (said !== "" || utterance.told !== "") {
          this.ports.say({ id, text: said, final, heardAt, otherAccount });
        }
      } else {
        if (text !== utterance.told && isMeaningfulUtterance(text)) {
          utterance.told = text;
          this.ports.say({ id, text, final, heardAt, otherAccount });
        }
        return;
      }
    }
    if (waited && this.utterances.length === 0) this.ports.heardOut();
  }
}
