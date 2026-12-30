/**
 * What the cluster call has heard and the audio it hasn't, for an app that holds the call itself. The
 * Mac's helper has its own copy in Swift (native/desktop-control/TandemCallHearing.swift), which also
 * hands audio to the Mac's recognition. Held in memory only.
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

interface Span {
  readonly id: string;
  readonly start: number;
  /** Where it ended, once every word of it was settled. */
  end?: number | undefined;
}

/** Cuts the call's running transcript into utterances. */
export class TandemCallWords {
  private words: ReadonlyArray<string> = [];
  private settled = 0;
  private readonly spans: Span[] = [];
  private count = 0;
  private readonly callId: string;

  constructor(callId: string) {
    this.callId = callId;
  }

  take({ keep, settled, tail }: Pick<Transcript, "keep" | "settled" | "tail">) {
    const before = this.words;
    const kept = Math.min(keep, before.length);
    this.words = [...before.slice(0, kept), ...settled, ...tail];
    this.settled = kept + settled.length;
    const { words, spans } = this;
    const changedAt = words.findIndex((word, at) => word !== before[at]);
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

  private utterance({ id, start }: Span, final: boolean): CallUtterance {
    return {
      id,
      text: this.words.slice(start).join(" "),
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

/** Audio nobody has turned into words yet, the newest 30 seconds of it. */
export class UnheardAudio {
  private pieces: Uint8Array[] = [];
  private bytes = 0;

  /** Returns how much of the oldest had to go. */
  add(pcm: Uint8Array) {
    this.pieces.push(pcm);
    this.bytes += pcm.length;
    return this.dropFirst(this.bytes - pcmBytes(MOST_HELD_MS));
  }

  dropFirst(bytes: number) {
    const dropped = Math.min(Math.max(0, bytes), this.bytes);
    let left = dropped;
    while (left > 0) {
      const first = this.pieces[0]!;
      if (first.length > left) this.pieces[0] = first.subarray(left);
      else this.pieces.shift();
      left -= Math.min(first.length, left);
    }
    this.bytes -= dropped;
    return dropped;
  }

  take(): ReadonlyArray<Uint8Array> {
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

/** When each of these pieces ended, for pieces that followed each other and ended at `endedAt`. */
export const timed = (pieces: ReadonlyArray<Uint8Array>, endedAt: number) => {
  let after = pieces.reduce((ms, pcm) => ms + pcmMs(pcm.length), 0);
  return pieces.map((pcm) => {
    after -= pcmMs(pcm.length);
    return { pcm, heardAt: endedAt - after };
  });
};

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

const HEARD = 0.04;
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
