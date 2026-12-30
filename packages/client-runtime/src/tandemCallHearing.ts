/**
 * What the cluster call has heard and the audio it hasn't, for an app that holds the call itself. The
 * Mac's helper has its own copy in Swift (native/desktop-control/TandemCallHearing.swift).
 * Held in memory only.
 */
import type { TandemCallServerFrame } from "@t3tools/contracts/tandemCall";

type Transcript = Extract<TandemCallServerFrame, { readonly type: "transcript" }>;

export interface CallUtterance {
  readonly id: string;
  /** All of it so far; empty when the call took it back. */
  readonly text: string;
  /** How many of its words can no longer change. */
  readonly settled: number;
  readonly final: boolean;
}

/**
 * The least there has to be between two words, by the call's times, to go on in between. Below it the
 * two mostly turn out to touch. Measured on the cluster, as is how early it can say a word ended.
 */
const GAP_MS = 240;
const ENDS_EARLY_MS = 400;

interface Word {
  readonly text: string;
  /** Where it is in the call's audio, if the call said. */
  readonly at?: { readonly startMs: number; readonly endMs: number } | undefined;
}

interface Span {
  readonly id: string;
  readonly start: number;
  /** How many words there were when it ended, once every word of it was settled. */
  end?: number | undefined;
}

/** Cuts the call's running transcript into utterances. */
export class TandemCallWords {
  private words: ReadonlyArray<Word> = [];
  private settled = 0;
  private readonly spans: Span[] = [];
  private count = 0;
  private audioMs = 0;
  private readonly callId: string;

  constructor(callId: string) {
    this.callId = callId;
  }

  take({
    keep,
    settled,
    tail,
    audioMs,
    starts = [],
    ends = [],
  }: Pick<Transcript, "keep" | "settled" | "tail" | "audioMs" | "starts" | "ends">) {
    const before = this.words;
    const kept = Math.min(keep, before.length);
    const added = [...settled, ...tail];
    const timed = before.slice(0, kept).findLast(({ at }) => at !== undefined)?.at;
    const neverBack = (times: ReadonlyArray<number>, from = 0) =>
      times.every((ms, at) => ms >= (times[at - 1] ?? from));
    // Times that go backwards are wrong somewhere, and nothing says where.
    const isTimed =
      starts.length === added.length &&
      ends.length === added.length &&
      neverBack(starts, timed?.startMs) &&
      neverBack(ends, timed?.endMs) &&
      starts.every((ms, at) => ms <= ends[at]!);
    this.words = [
      ...before.slice(0, kept),
      ...added.map((text, at) => ({
        text,
        at:
          isTimed && ends[at]! <= audioMs
            ? { startMs: Math.trunc(starts[at]!), endMs: Math.trunc(ends[at]!) }
            : undefined,
      })),
    ];
    this.settled = kept + settled.length;
    this.audioMs = audioMs;
    const { words, spans } = this;
    const changedAt = words.findIndex(({ text }, at) => text !== before[at]?.text);
    const same = changedAt === -1 ? words.length : changedAt;

    const changed: CallUtterance[] = [];
    while (spans.length > 1) {
      const last = spans.at(-1)!;
      if (last.start <= same && last.start < words.length) break;
      changed.push({ id: last.id, text: "", settled: 0, final: true });
      spans.pop();
    }
    const last = spans.at(-1);
    if (last === undefined) {
      if (words.length === 0) return changed;
      this.begin(0);
    } else if (last.end !== undefined) {
      if (same < last.end) last.end = undefined;
      else if (words.length > last.end) this.begin(last.end);
      else return changed;
    }
    const now = spans.at(-1)!;
    const final = tail.length === 0 && words.length > now.start;
    if (final) now.end = words.length;
    changed.push(this.utterance(now, final));
    return changed;
  }

  /** What was being said, for when the call ends in the middle of it. */
  get unfinished(): CallUtterance | undefined {
    const last = this.spans.at(-1);
    if (last === undefined || last.end !== undefined || last.start >= this.words.length) {
      return undefined;
    }
    return this.utterance(last, true);
  }

  /**
   * Where to begin to hear all of what was being said again, in audio that is kept from `keptMs` on:
   * in the gap before its first word. Without one the call's words have to stand, and also while that
   * word isn't settled, as its time still moves.
   */
  unfinishedFromMs(keptMs: number) {
    if (this.unfinished === undefined) return undefined;
    const { start } = this.spans.at(-1)!;
    if (start === 0 && keptMs === 0) return 0;
    const endedMs = start === 0 ? 0 : this.words[start - 1]!.at?.endMs;
    const beginsMs = this.words[start]!.at?.startMs;
    if (start >= this.settled || endedMs === undefined || beginsMs === undefined) return undefined;
    const gapFromMs = Math.max(endedMs, keptMs);
    const gapMs = beginsMs - gapFromMs;
    return gapMs < GAP_MS ? undefined : gapFromMs + Math.min(gapMs / 2, ENDS_EARLY_MS);
  }

  /** Nothing before this has to be heard again. */
  get finishedMs() {
    const end = this.spans.findLast((span) => span.end !== undefined)?.end;
    return (end !== undefined && this.words[end - 1]?.at?.endMs) || 0;
  }

  /** Where the audio after every word it told begins. */
  get untoldFromMs() {
    const last = this.words.at(-1);
    return last === undefined ? 0 : (last.at?.endMs ?? this.audioMs);
  }

  private utterance({ id, start }: Span, final: boolean): CallUtterance {
    return {
      id,
      text: this.words
        .slice(start)
        .map(({ text }) => text)
        .join(" "),
      settled: Math.max(0, this.settled - start),
      final,
    };
  }

  private begin(start: number) {
    this.count += 1;
    this.spans.push({ id: `${this.callId}:${this.count}`, start });
    // A re-read reaches back a few utterances at most.
    if (this.spans.length > 8) this.spans.shift();
  }
}

/** 16 kHz mono PCM16, as a call takes it. */
const BYTES_PER_MS = 32;
const MOST_HELD_MS = 30_000;

export const pcmBytes = (ms: number) => ms * BYTES_PER_MS;
export const pcmMs = (bytes: number) => bytes / BYTES_PER_MS;

/** A piece of the microphone's audio, and when its last sound was made. */
export interface HeardAudio {
  readonly pcm: Uint8Array;
  readonly heardAt: number;
}

/** Audio nobody has turned into words yet, the newest 30 seconds of it. */
export class UnheardAudio {
  private pieces: HeardAudio[] = [];
  private bytes = 0;

  keepLast(bytes: number) {
    this.dropFirst(this.bytes - bytes);
  }

  /** Returns how much of the oldest had to go. */
  add(piece: HeardAudio) {
    this.pieces.push(piece);
    this.bytes += piece.pcm.length;
    return this.dropFirst(this.bytes - pcmBytes(MOST_HELD_MS));
  }

  dropFirst(bytes: number) {
    const dropped = Math.min(Math.max(0, bytes), this.bytes);
    let left = dropped;
    while (left > 0) {
      const { pcm, heardAt } = this.pieces[0]!;
      if (pcm.length > left) this.pieces[0] = { pcm: pcm.subarray(left), heardAt };
      else this.pieces.shift();
      left -= Math.min(pcm.length, left);
    }
    this.bytes -= dropped;
    return dropped;
  }

  take(): ReadonlyArray<HeardAudio> {
    const { pieces } = this;
    this.clear();
    return pieces;
  }

  clear() {
    this.pieces = [];
    this.bytes = 0;
  }
}

/** A clock that a change of the PC's time doesn't move. */
export const monotonicMs = () => performance.now();

const keyOf = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** When the words of some audio were heard, which is before they come and before newer audio. */
export class WordTimes {
  private readonly pieces: Array<{ readonly from: number; readonly heardAt: number }> = [];
  /** The newest utterances as they were told. */
  private told: Array<{ readonly id: string; readonly key: string; readonly heardAt: number }> = [];

  add(from: number, heardAt: number) {
    this.pieces.push({ from, heardAt });
    // Words can still be taken back this far.
    while (this.pieces[1] !== undefined && this.pieces[1].from < from - MOST_HELD_MS) {
      this.pieces.shift();
    }
  }

  /** `toMs`: how much of the audio had been heard when the utterance became this. */
  of(utterance: { readonly id: string; readonly text: string }, toMs: number) {
    const { id } = utterance;
    const key = keyOf(utterance.text);
    const before = this.told.find((one) => one.id === id);
    const piece = this.pieces.findLast(({ from }) => from < toMs) ?? this.pieces[0];
    let heardAt = piece?.heardAt ?? monotonicMs();
    // The same words again, now that they can't change, are no newer.
    if (before?.key === key) heardAt = Math.min(heardAt, before.heardAt);
    this.told = [...this.told.filter((one) => one !== before).slice(-8), { id, key, heardAt }];
    return heardAt;
  }
}

/** From 0 to 1, on the scale the Mac measures talking over a reply by. */
export function loudness(pcm: Uint8Array): number {
  const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const count = pcm.byteLength >> 1;
  if (count === 0) return 0;
  let squares = 0;
  for (let at = 0; at < count; at += 1) squares += (samples.getInt16(at * 2, true) / 32_768) ** 2;
  return Math.min(1, Math.sqrt(squares / count) * 3.5);
}

const TALKING = 0.14;
const TALKING_MS = 120;

/** Tells the user talking over Tandem from a click or a cough: loud for about 120 ms in a row. */
export class TalkOver {
  private loudMs = 0;

  hears(level: number, ms: number): boolean {
    if (level < TALKING) {
      if (level < TALKING * 0.6) this.loudMs = 0;
      return false;
    }
    const before = this.loudMs;
    this.loudMs += ms;
    return before < TALKING_MS && this.loudMs >= TALKING_MS;
  }
}

/** The level of someone speaking, over the quiet a microphone's noise suppression leaves. */
export const HEARD = 0.04;
const HEARD_FOR_MS = 600;

/** Whether the user is heard right now, holding steady through the short gaps between words. */
export class HearingGate {
  private quietMs = HEARD_FOR_MS;

  hears(level: number, ms: number): boolean {
    this.quietMs = level > HEARD ? 0 : this.quietMs + ms;
    return this.quietMs < HEARD_FOR_MS;
  }
}

/** Speech recognition can turn noise into a lone dot or dash. */
export const isMeaningfulUtterance = (text: string) => /[^\s\p{P}]/u.test(text);
