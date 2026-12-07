import type { StreamingConfig } from "react-native-enriched-markdown";

// Halo paces streamed replies itself: the server sends whole paragraphs, and the native pacer
// pops a first paragraph at once, rushes the second, and slams the rest when the stream ends.

const HALO_STREAMING_CONFIG: StreamingConfig = {
  smooth: false,
  animation: { type: "fade", duration: 220 },
  codeBlockMode: "progressive",
  tableMode: "progressive",
  mediaMode: "progressive",
};

const HALO_REDUCED_MOTION_STREAMING_CONFIG: StreamingConfig = {
  smooth: false,
  animation: "none",
  codeBlockMode: "progressive",
  tableMode: "progressive",
  mediaMode: "progressive",
};

/** Native fade only: Halo's pacer owns the reveal cursor, so the native pacer stays off. */
export function resolveHaloMarkdownStreamingConfig(reduceMotion: boolean): StreamingConfig {
  return reduceMotion ? HALO_REDUCED_MOTION_STREAMING_CONFIG : HALO_STREAMING_CONFIG;
}

export interface RevealStop {
  readonly end: number;
  readonly inCode: boolean;
}

const EMPTY_STOPS: ReadonlyArray<RevealStop> = [];
const INLINE_CODE_MAX_LENGTH = 32;
const CODE_CHUNK_LENGTH = 40;

// Matches StreamingWords.hpp so each stop fades as the native words it holds.
function isSpace(code: number): boolean {
  return code <= 0x20 || code === 0xa0 || code === 0x2028 || code === 0x2029 || code === 0x3000;
}

function isOwnWord(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0xd840 && code <= 0xd87f) ||
    code === 0xfffc
  );
}

function lineEndOf(text: string, start: number): number {
  const newline = text.indexOf("\n", start);
  return newline === -1 ? text.length : newline;
}

const FENCE_PATTERN = /^[ \t]*(`{3,}|~{3,})(.*)$/;
const STRUCTURAL_PREFIX_PATTERN =
  /^[ \t]*(?:>[ \t]*)*(?:(?:#{1,6}|[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/;

interface Fence {
  readonly marker: string;
  readonly length: number;
}

function openingFence(line: string): Fence | null {
  const match = FENCE_PATTERN.exec(line);
  if (!match) return null;
  const run = match[1]!;
  if (run[0] === "`" && match[2]!.includes("`")) return null;
  return { marker: run[0]!, length: run.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) return false;
  for (const char of trimmed) if (char !== fence.marker) return false;
  return true;
}

function isTableRow(line: string): boolean {
  const trimmed = line.replace(/^[ \t]{0,3}/, "");
  return trimmed.startsWith("|") && !trimmed.startsWith("||");
}

/** Where a `[label](url)` or `![alt](url)` starting at `start` ends, or -1 if it doesn't close on its line. */
function inlineLinkEnd(text: string, start: number): number {
  let index = text[start] === "!" ? start + 1 : start;
  if (text[index] !== "[") return -1;
  let depth = 0;
  for (; index < text.length; index++) {
    const char = text[index];
    if (char === "\n") return -1;
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "[") depth++;
    else if (char === "]" && --depth === 0) break;
  }
  if (text[index] !== "]" || text[index + 1] !== "(") return -1;
  depth = 0;
  for (index += 1; index < text.length; index++) {
    const char = text[index];
    if (char === "\n") return -1;
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "(") depth++;
    else if (char === ")" && --depth === 0) return index + 1;
  }
  return -1;
}

/** Where a short backtick span starting at `start` closes on its line, or -1. */
function inlineCodeEnd(text: string, start: number): number {
  let run = 0;
  while (text[start + run] === "`") run++;
  const limit = Math.min(lineEndOf(text, start), start + run + INLINE_CODE_MAX_LENGTH + run);
  for (let index = start + run; index < limit; index++) {
    if (text[index] !== "`") continue;
    let closing = 0;
    while (text[index + closing] === "`") closing++;
    if (closing === run && index + closing <= limit) return index + closing;
    index += closing - 1;
  }
  return -1;
}

/** Spaces after a word, through its line break and any blank lines, but not the next line's indent. */
function trailingSpaceEnd(text: string, start: number): number {
  let index = start;
  while (index < text.length && text[index] !== "\n" && isSpace(text.charCodeAt(index))) index++;
  if (text[index] !== "\n") return index;
  index++;
  for (;;) {
    let blank = index;
    while (
      blank < text.length &&
      (text[blank] === " " || text[blank] === "\t" || text[blank] === "\r")
    )
      blank++;
    if (text[blank] !== "\n") return index;
    index = blank + 1;
  }
}

function proseWordEnd(text: string, start: number): number {
  const first = text.charCodeAt(start);
  if (isOwnWord(first)) {
    const pair = first >= 0xd800 && first <= 0xdbff && start + 1 < text.length;
    return start + (pair ? 2 : 1);
  }
  let index = start;
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (isSpace(code) || isOwnWord(code)) break;
    const char = text[index];
    if (char === "[" || (char === "!" && text[index + 1] === "[")) {
      const end = inlineLinkEnd(text, index);
      if (end !== -1) {
        index = end;
        continue;
      }
    }
    if (char === "`") {
      const end = inlineCodeEnd(text, index);
      if (end !== -1) {
        index = end;
        continue;
      }
      while (text[index] === "`") index++;
      continue;
    }
    index++;
  }
  return index;
}

/**
 * Where the reveal may stop: after whole words, with line-leading markdown kept on its first word,
 * links, short inline code, and table rows whole, and code fences in faster line-sized chunks.
 */
export function computeRevealStops(text: string): ReadonlyArray<RevealStop> {
  if (text.length === 0) return EMPTY_STOPS;
  const stops: RevealStop[] = [];
  const push = (end: number, inCode: boolean) => {
    const last = stops.at(-1)?.end ?? 0;
    if (end > last) stops.push({ end, inCode });
  };
  let fence: Fence | null = null;
  let index = 0;
  while (index < text.length) {
    const lineEnd = lineEndOf(text, index);
    const nextLine = Math.min(lineEnd + 1, text.length);
    const line = text.slice(index, lineEnd).replace(/\r$/, "");
    if (fence) {
      if (closesFence(line, fence)) {
        push(nextLine, true);
        fence = null;
        index = nextLine;
        continue;
      }
      // Blank code lines go with the line after them.
      if (line.trim().length > 0) {
        let chunkStart = index;
        let cursor = index;
        while (cursor < nextLine) {
          while (cursor < nextLine && (text[cursor] === " " || text[cursor] === "\t")) cursor++;
          while (cursor < nextLine && !isSpace(text.charCodeAt(cursor))) cursor++;
          while (cursor < nextLine && isSpace(text.charCodeAt(cursor))) cursor++;
          if (cursor - chunkStart >= CODE_CHUNK_LENGTH || cursor >= nextLine) {
            push(cursor, true);
            chunkStart = cursor;
          }
        }
      }
      index = nextLine;
      continue;
    }
    const opening = openingFence(line);
    if (opening) {
      // The fence line shows with the first code line.
      fence = opening;
      index = nextLine;
      continue;
    }
    if (isTableRow(line)) {
      push(nextLine, false);
      index = nextLine;
      continue;
    }
    index += STRUCTURAL_PREFIX_PATTERN.exec(line)?.[0].length ?? 0;
    while (index < text.length) {
      const wordEnd = isSpace(text.charCodeAt(index)) ? index : proseWordEnd(text, index);
      const end = trailingSpaceEnd(text, wordEnd);
      if (end <= index) {
        index = Math.max(end, index + 1);
        continue;
      }
      push(end, false);
      index = end;
      if (text[end - 1] === "\n") break;
    }
  }
  push(text.length, fence !== null);
  return stops;
}

function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index++;
  return index;
}

function commonSuffixLength(a: string, b: string, limit: number): number {
  let length = 0;
  while (
    length < limit &&
    a.charCodeAt(a.length - 1 - length) === b.charCodeAt(b.length - 1 - length)
  )
    length++;
  return length;
}

const RECONCILE_ANCHOR_LENGTH = 32;
const RECONCILE_MIN_ANCHOR_LENGTH = 4;
const RECONCILE_RELATED_SHARE = 0.45;

/**
 * Keeps the reader's place when the text changes before it, as when a thread link's label
 * resolves, instead of showing the rest at once. Only unrelated text shows whole.
 */
export function reconcileRevealOffset(
  previousText: string,
  nextText: string,
  revealedOffset: number,
): number {
  if (nextText === previousText) return Math.min(revealedOffset, nextText.length);
  if (previousText.length > 0 && nextText.startsWith(previousText)) {
    return Math.min(revealedOffset, nextText.length);
  }
  const prefix = commonPrefixLength(previousText, nextText);
  if (prefix >= revealedOffset) return revealedOffset;
  const shorter = Math.min(previousText.length, nextText.length);
  const suffix = commonSuffixLength(previousText, nextText, shorter - prefix);
  const clamp = (offset: number) => Math.min(Math.max(offset, prefix), nextText.length);
  // An edit wholly inside the shown text moves the place by its change in length.
  if (suffix > 0 && previousText.length - suffix <= revealedOffset) {
    return clamp(revealedOffset + nextText.length - previousText.length);
  }
  // An edit that came with more text: find the words just before the place.
  const anchorStart = Math.max(prefix, revealedOffset - RECONCILE_ANCHOR_LENGTH);
  if (revealedOffset - anchorStart >= RECONCILE_MIN_ANCHOR_LENGTH) {
    const anchor = previousText.slice(anchorStart, revealedOffset);
    const found = nextText.indexOf(anchor, prefix);
    if (found !== -1) return clamp(found + anchor.length);
  }
  if (prefix + suffix >= shorter * RECONCILE_RELATED_SHARE) return clamp(revealedOffset);
  return nextText.length;
}

export const REVEAL_TICK_MS = 33;
const STREAM_MIN_WPS = 16;
const STREAM_BASE_WPS = 16;
const STREAM_CATCHUP_PER_WORD = 1.35;
const STREAM_MAX_WPS = 90;
const DRAIN_MIN_WPS = 28;
const DRAIN_BASE_WPS = 28;
const DRAIN_CATCHUP_PER_WORD = 2.0;
const DRAIN_MAX_WPS = 150;
export const MAX_DRAIN_SECONDS = 2.0;
const CODE_SPEED_MULTIPLIER = 2.5;
const RATE_SMOOTHING_HZ = 8;
const MAX_DT_MS = 100;

export interface RevealState {
  readonly target: string;
  /** Empty while everything is shown; computed when there is text left to reveal. */
  readonly stops: ReadonlyArray<RevealStop>;
  /** Stops already shown: those ending at or before `revealedOffset`. */
  readonly stopIndex: number;
  readonly revealedOffset: number;
  /** Smoothed words per second. */
  readonly rate: number;
  /** Fractional stops owed to the next tick. */
  readonly carry: number;
  readonly streaming: boolean;
  /** The stream ended with text still to reveal. */
  readonly draining: boolean;
  readonly drainElapsedMs: number;
}

function stopsShownThrough(stops: ReadonlyArray<RevealStop>, offset: number): number {
  let low = 0;
  let high = stops.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (stops[middle]!.end <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function revealStateAt(
  target: string,
  offset: number,
  streaming: boolean,
  previous?: RevealState,
): RevealState {
  const revealedOffset = Math.min(Math.max(offset, 0), target.length);
  const complete = revealedOffset >= target.length;
  const stops = complete
    ? EMPTY_STOPS
    : previous && previous.target === target && previous.stops.length > 0
      ? previous.stops
      : computeRevealStops(target);
  const draining = !streaming && !complete;
  return {
    target,
    stops,
    stopIndex: complete ? 0 : stopsShownThrough(stops, revealedOffset),
    revealedOffset,
    rate: previous?.rate ?? 0,
    carry: complete ? 0 : (previous?.carry ?? 0),
    streaming,
    draining,
    drainElapsedMs: draining && previous?.draining ? previous.drainElapsedMs : 0,
  };
}

export function createRevealState(input: {
  readonly target: string;
  readonly streaming: boolean;
  readonly animateInitial: boolean;
  readonly reduceMotion: boolean;
  readonly resumeOffset?: number | undefined;
}): RevealState {
  const offset = input.reduceMotion
    ? input.target.length
    : input.resumeOffset !== undefined
      ? input.resumeOffset
      : input.animateInitial
        ? 0
        : input.target.length;
  return revealStateAt(input.target, offset, input.streaming);
}

/** Moves the reveal to new text or a stream that ended, keeping the reader's place. */
export function syncRevealTarget(
  state: RevealState,
  input: { readonly target: string; readonly streaming: boolean; readonly reduceMotion: boolean },
): RevealState {
  if (input.reduceMotion) {
    return state.target === input.target &&
      state.streaming === input.streaming &&
      state.revealedOffset >= state.target.length
      ? state
      : revealStateAt(input.target, input.target.length, input.streaming);
  }
  if (state.target === input.target && state.streaming === input.streaming) return state;
  return revealStateAt(
    input.target,
    reconcileRevealOffset(state.target, input.target, state.revealedOffset),
    input.streaming,
    state,
  );
}

function targetRevealRate(state: RevealState, backlog: number): number {
  if (state.streaming) {
    return Math.min(
      STREAM_MAX_WPS,
      Math.max(STREAM_MIN_WPS, STREAM_BASE_WPS + backlog * STREAM_CATCHUP_PER_WORD),
    );
  }
  return Math.min(
    DRAIN_MAX_WPS,
    Math.max(DRAIN_MIN_WPS, DRAIN_BASE_WPS + backlog * DRAIN_CATCHUP_PER_WORD),
  );
}

export function advanceRevealState(state: RevealState, dtMs: number): RevealState {
  if (state.revealedOffset >= state.target.length) {
    return state.draining || state.carry !== 0 ? { ...state, draining: false, carry: 0 } : state;
  }
  const dt = Math.min(Math.max(dtMs, 0), MAX_DT_MS);
  const dtSec = dt / 1000;
  const backlog = state.stops.length - state.stopIndex;
  const targetRate = targetRevealRate(state, backlog);
  const smoothed =
    state.rate === 0
      ? targetRate
      : state.rate + (targetRate - state.rate) * Math.min(1, dtSec * RATE_SMOOTHING_HZ);
  const drainElapsedMs = state.draining ? state.drainElapsedMs + dt : 0;
  // However long the last reply, it finishes within MAX_DRAIN_SECONDS of the stream ending.
  const rate = state.draining
    ? Math.max(smoothed, backlog / Math.max(MAX_DRAIN_SECONDS - drainElapsedMs / 1000, dtSec))
    : smoothed;
  const multiplier = state.stops[state.stopIndex]?.inCode ? CODE_SPEED_MULTIPLIER : 1;
  let carry = state.carry + rate * dtSec * multiplier;
  // The first word shows on the first frame, fading in rather than waiting a tick.
  let steps = Math.floor(carry);
  if (steps === 0 && state.revealedOffset === 0) {
    steps = 1;
    carry = 1;
  }
  if (steps === 0) return { ...state, rate, carry, drainElapsedMs };
  const stopIndex = Math.min(state.stops.length, state.stopIndex + steps);
  const revealedOffset = Math.max(state.revealedOffset, state.stops[stopIndex - 1]!.end);
  const caughtUp = stopIndex >= state.stops.length || revealedOffset >= state.target.length;
  return {
    ...state,
    stopIndex,
    revealedOffset,
    rate,
    carry: caughtUp ? 0 : carry - steps,
    draining: caughtUp ? false : state.draining,
    drainElapsedMs: caughtUp ? 0 : drainElapsedMs,
  };
}

export interface RevealProgress {
  readonly revealedOffset: number;
  readonly completed: boolean;
}

export interface RevealProgressCache {
  readonly get: (key: string) => RevealProgress | undefined;
  readonly set: (key: string, progress: RevealProgress) => void;
  readonly has: (key: string) => boolean;
}

/** Remembers live reveals so a list row that remounts resumes instead of replaying. */
export function createRevealProgressCache(capacity = 200): RevealProgressCache {
  const entries = new Map<string, RevealProgress>();
  return {
    get: (key) => entries.get(key),
    has: (key) => entries.has(key),
    set: (key, progress) => {
      entries.delete(key);
      entries.set(key, progress);
      if (entries.size > capacity) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
    },
  };
}

export const haloRevealProgressCache = createRevealProgressCache();

const LIVE_REVEAL_FRESH_WINDOW_MS = 3_000;

export interface LiveRevealMessage {
  readonly id: string;
  readonly role: string;
  readonly createdAt: string;
}

/** The messages a thread showed when it opened; later assistant messages arrived live. */
export interface LiveRevealBaseline {
  readonly threadKey: string | null;
  readonly seeded: boolean;
  readonly initialIds: ReadonlySet<string>;
  readonly latestCreatedAtMs: number | null;
  readonly threadStartedEmpty: boolean;
}

export const EMPTY_LIVE_REVEAL_BASELINE: LiveRevealBaseline = {
  threadKey: null,
  seeded: false,
  initialIds: new Set(),
  latestCreatedAtMs: null,
  threadStartedEmpty: false,
};

function latestCreatedAt(messages: ReadonlyArray<LiveRevealMessage>): number | null {
  let latest: number | null = null;
  for (const message of messages) {
    const time = Date.parse(message.createdAt);
    if (Number.isFinite(time) && (latest === null || time > latest)) latest = time;
  }
  return latest;
}

/**
 * Seeds the baseline from the first messages a thread shows. A feed that loads empty first waits
 * for its messages; only a brand-new exchange leaves its assistant reply out, so it animates.
 * Returns `previous` when nothing changes.
 */
export function updateLiveRevealBaseline(
  previous: LiveRevealBaseline,
  threadKey: string,
  messages: () => ReadonlyArray<LiveRevealMessage>,
  nowMs: number = Date.now(),
): LiveRevealBaseline {
  if (previous.threadKey === threadKey && previous.seeded) return previous;
  const current =
    previous.threadKey === threadKey
      ? previous
      : { ...EMPTY_LIVE_REVEAL_BASELINE, threadKey, initialIds: new Set<string>() };
  const shown = messages();
  if (shown.length === 0) return current;
  const history =
    shown.length > 2 ||
    shown.some((message) => {
      const time = Date.parse(message.createdAt);
      return !Number.isFinite(time) || nowMs - time >= LIVE_REVEAL_FRESH_WINDOW_MS;
    });
  if (history) {
    return {
      threadKey,
      seeded: true,
      initialIds: new Set(shown.map((message) => message.id)),
      latestCreatedAtMs: latestCreatedAt(shown),
      threadStartedEmpty: false,
    };
  }
  // No time floor: a new thread has no earlier history to load, and the user's message can carry
  // the device clock while the reply carries the server's.
  return {
    threadKey,
    seeded: true,
    initialIds: new Set(
      shown.filter((message) => message.role === "user").map((message) => message.id),
    ),
    latestCreatedAtMs: null,
    threadStartedEmpty: true,
  };
}

export function shouldAnimateLiveMessageReveal(input: {
  readonly messageId: string;
  readonly createdAt: string;
  readonly streaming?: boolean | undefined;
  readonly initialMessageIds: ReadonlySet<string>;
  readonly initialLatestCreatedAtMs: number | null;
  readonly threadStartedEmpty: boolean;
}): boolean {
  if (input.initialMessageIds.has(input.messageId)) return false;
  if (input.streaming === true) return true;
  const createdAtMs = Date.parse(input.createdAt);
  if (!Number.isFinite(createdAtMs)) return false;
  if (input.initialLatestCreatedAtMs !== null) {
    return createdAtMs >= input.initialLatestCreatedAtMs;
  }
  return input.threadStartedEmpty;
}
