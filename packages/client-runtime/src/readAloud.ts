import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  SPEECH_SYNTHESIS_MAX_TEXT,
  speechSpeedAppliedByProvider,
  type ReadAloudSettings,
  type SpeechSynthesisCatalog,
  type SpeechSynthesisLevel,
  type SpeechSynthesisTimings,
  type SpeechSynthesisWord,
} from "@t3tools/contracts/readAloud";
import type * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import type { PreparedConnection } from "./connection/model.ts";
import {
  getSpeechSynthesisModels,
  getSpeechSynthesisTimings,
  prepareSpeechSynthesis,
  startSpeechSynthesis,
} from "./voice-input/index.ts";
import {
  READ_ALOUD_LEVEL_INTERVAL_MS,
  readAloudBlockFrom,
  readAloudPosition,
  readAloudSentenceStart,
  readAloudSpeech,
  smoothReadAloudLevel,
  splitReadAloudSpans,
  spokenWordAt,
  type ReadAloudSpeech,
  type ReadAloudPosition,
  type ReadAloudWords,
  type SpeakMath,
} from "@t3tools/shared/read-aloud";
import { prepareReadAloudEmoji } from "./readAloudEmoji.ts";
import { mSource, msg, type M } from "gt-i18n";

const WARM_INTERVAL_MS = 4 * 60_000;

/**
 * Scales playback speed above 1× for Apple WebKit (`0.5 + (rate - 1) * 0.5`) and `expo-speech` on
 * iOS (`0.5 * rate`), which both map `rate` straight onto `AVSpeechUtterance.rate` (~3× steeper
 * than linear above 0.5, matching Chromium's `1..4 -> 0.5..1.0` `tts_mac` curve).
 */
export function appleSystemSpeechRate(speed: number): number {
  return speed > 1 ? 1 + (Math.min(speed, 4) - 1) / 3 : speed;
}

/** Whether `userAgent` is Apple WebKit (Safari, WKWebView, or iOS browsers), excluding Blink/GTK. */
export function isAppleWebKit(userAgent: string): boolean {
  return (
    /AppleWebKit\//i.test(userAgent) &&
    !/Chrome\/|Chromium\/|Edg\/|OPR\/|Android/i.test(userAgent) &&
    /iPhone|iPad|iPod|Macintosh|Mac OS X/i.test(userAgent)
  );
}

/**
 * Asks an environment to load its local model before playback, at most once per interval for each
 * environment and model. A failed request is retried the next time.
 */
export function createReadAloudWarmup(
  warm: (environmentId: EnvironmentId, model: string) => Promise<unknown>,
  now: () => number = Date.now,
) {
  const requested = new Map<string, number>();
  return (settings: ReadAloudSettings) => {
    if (settings.provider !== "local" || !settings.environmentId) return;
    const key = JSON.stringify([settings.environmentId, settings.model]);
    const last = requested.get(key);
    if (last !== undefined && now() - last < WARM_INTERVAL_MS) return;
    requested.set(key, now());
    void warm(settings.environmentId, settings.model).catch(() => requested.delete(key));
  };
}

/**
 * A word as UTF-16 offsets in the text a playback speaks. An `estimated` one is a guess to show
 * while its time is unknown, and no place to read again from.
 */
export type SpokenWord = {
  readonly start: number;
  readonly end: number;
  readonly estimated?: true;
};

export type SpeechPlayback = {
  play: () => Promise<void>;
  pause: () => void;
  stop: () => void;
  finished: Promise<void>;
  /** Reports each word as it is spoken, and null when none is; returns the unsubscribe. */
  words?: (listener: (word: SpokenWord | null) => void) => () => void;
  /** Moves to the word at offset `at` of the text it speaks; false while its time is unknown. */
  seek?: (at: number) => boolean;
  /** Plays at `speed` from now on, for players that can change rate mid-speech. */
  setSpeed?: (speed: number) => void;
  /** Reports how loud what plays is, from 0 to 1, while it plays; returns the unsubscribe. */
  levels?: (listener: (level: number) => void) => () => void;
};

/** What a read-aloud message is reading now, for clients to highlight. */
export type ReadAloudHighlight = ReadAloudPosition & { readonly id: string };

/** Index of the word being spoken at `seconds`: the last one started, or -1 before the first. */
// A seek to a word's start can land up to an MP3 frame before it; that still counts as the word.
const WORD_START_TOLERANCE_SECONDS = 0.06;

function wordIndexAt(words: ReadonlyArray<SpeechSynthesisWord>, seconds: number) {
  let low = 0;
  let high = words.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((words[middle]?.startSeconds ?? Infinity) <= seconds + WORD_START_TOLERANCE_SECONDS) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
}

/** How long a word takes to say next to others: its length, and a pause after punctuation. */
const wordWeight = (word: string) =>
  word.length + 1 + (/[.!?。！？]$/u.test(word) ? 4 : /[,;:，、；：]$/u.test(word) ? 2 : 0);

/** Spreads the words of `text` over its audio by length, with longer pauses after punctuation. */
function estimateWordTimings(text: string, durationSeconds: number): SpeechSynthesisWord[] {
  const matches = [...text.matchAll(/\S+/g)];
  const weights = matches.map(([word]) => wordWeight(word));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let elapsed = 0;
  return matches.map((match, index) => {
    const startSeconds = (elapsed / total) * durationSeconds;
    elapsed += weights[index] ?? 0;
    return {
      start: match.index,
      end: match.index + match[0].length,
      startSeconds,
      endSeconds: (elapsed / total) * durationSeconds,
    };
  });
}

export type PlaybackClock = {
  readonly seconds: number;
  readonly rate: number;
  readonly playing: boolean;
};

/** The loudness at `seconds`: the nearest level, or 0 past the levels that have arrived. */
function levelAt(levels: ReadonlyArray<SpeechSynthesisLevel>, seconds: number) {
  let low = 0;
  let high = levels.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (levels[middle]!.seconds <= seconds) low = middle + 1;
    else high = middle - 1;
  }
  const before = levels[high];
  const after = levels[low];
  if (!after) {
    // Past the last level by more than the spacing between levels, the audio is not measured yet.
    const spacing = before && levels[high - 1] ? before.seconds - levels[high - 1]!.seconds : 0;
    return before && seconds - before.seconds <= spacing ? before.level : 0;
  }
  return !before || after.seconds - seconds < seconds - before.seconds ? after.level : before.level;
}

// What a voice says in a second at 1×, in `spokenWeight` units, until timed words give its pace.
const ASSUMED_PACE = 16;
// The timed words a voice's pace is measured on, and the least speech that tells it.
const PACED_WORDS = 32;
const PACED_SECONDS = 2;
// How far past the timed words the text is estimated; the environment times a piece well within it.
const ESTIMATED_CHARACTERS = 2_000;
const WIDE_CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/** `wordWeight`, with Chinese, Japanese and Korean characters as long to say as two letters. */
const spokenWeight = (word: string) => wordWeight(word) + (word.match(WIDE_CHARACTER)?.length ?? 0);

/**
 * Guesses when the words after `timed` are spoken, at the pace of the last timed words or `pace`
 * when they say too little. The environment times a stretch of speech only once all of its audio
 * has arrived, which can be well after the stretch starts playing.
 */
function estimateComingWords(
  text: string,
  timed: ReadonlyArray<SpeechSynthesisWord>,
  pace: number,
): SpeechSynthesisWord[] {
  const paced = timed.slice(-PACED_WORDS);
  const last = paced.at(-1);
  const spoken = last && paced[0] ? last.endSeconds - paced[0].startSeconds : 0;
  let rate = pace;
  if (spoken >= PACED_SECONDS) {
    let weight = 0;
    for (const word of paced) weight += spokenWeight(text.slice(word.start, word.end));
    rate = weight / spoken;
  }
  const coming: SpeechSynthesisWord[] = [];
  const from = last?.end ?? 0;
  const pattern = /\S+/g;
  pattern.lastIndex = from;
  let seconds = last?.endSeconds ?? 0;
  for (
    let match = pattern.exec(text);
    match && match.index < from + ESTIMATED_CHARACTERS;
    match = pattern.exec(text)
  ) {
    const endSeconds = seconds + spokenWeight(match[0]) / rate;
    coming.push({
      start: match.index,
      end: pattern.lastIndex,
      startSeconds: seconds,
      endSeconds,
    });
    seconds = endSeconds;
  }
  return coming;
}

/**
 * Follows a synthesis' word timings on its audio clock; players call `refresh` when the clock
 * moves. Untimed words are estimated: at `pace` until the environment times them, and over the
 * audio length when it never does. `levels` also follows the loudness it measured.
 */
export function createTimedWords(input: {
  readonly text: string;
  readonly load: (
    after: number,
    levelsAfter: number | undefined,
    signal: AbortSignal,
  ) => Promise<SpeechSynthesisTimings>;
  readonly clock: () => PlaybackClock;
  readonly levels?: boolean;
  /** How much faster than 1× the audio is spoken; absent when words arrive ahead of the audio. */
  readonly pace?: number | undefined;
}) {
  const loading = new AbortController();
  const listeners = new Set<(word: SpokenWord | null) => void>();
  // The environment's words, and after them the ones estimated until it has timed them. The
  // estimate exists before the first answer, which can take as long as the first stretch does.
  const received: SpeechSynthesisWord[] = [];
  const coming = () =>
    input.pace === undefined
      ? []
      : estimateComingWords(input.text, received, ASSUMED_PACE * input.pace);
  let words: ReadonlyArray<SpeechSynthesisWord> = coming();
  // How many of `words` lead it with times that are not such a guess.
  let confirmed = 0;
  const levels: SpeechSynthesisLevel[] = [];
  let current: SpokenWord | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const refresh = () => {
    clearTimeout(timer);
    timer = undefined;
    if (loading.signal.aborted) return;
    const clock = input.clock();
    const index = wordIndexAt(words, clock.seconds);
    const word = words[index];
    const estimated = index >= confirmed;
    if (
      word?.start !== current?.start ||
      word?.end !== current?.end ||
      (word !== undefined && estimated !== (current?.estimated ?? false))
    ) {
      current = word
        ? { start: word.start, end: word.end, ...(estimated ? { estimated } : {}) }
        : null;
      for (const listener of listeners) listener(current);
    }
    const next = words[index + 1];
    if (clock.playing && next)
      // oxlint-disable-next-line effecttsgo/global-timers -- Players call this outside an Effect runtime.
      timer = setTimeout(
        refresh,
        Math.max(
          0,
          ((next.startSeconds - WORD_START_TOLERANCE_SECONDS - clock.seconds) /
            Math.max(clock.rate, 0.1)) *
            1000,
        ),
      );
  };
  const load = async () => {
    for (;;) {
      const timings = await input.load(
        received.length,
        input.levels ? levels.length : undefined,
        loading.signal,
      );
      received.push(...timings.words);
      levels.push(...(timings.levels ?? []));
      if (timings.done) {
        words =
          received.length === 0 && timings.durationSeconds
            ? estimateWordTimings(input.text, timings.durationSeconds)
            : received;
        confirmed = words.length;
      } else if (timings.words.length) {
        words = [...received, ...coming()];
        confirmed = received.length;
      }
      refresh();
      if (timings.done) return;
    }
  };
  // Highlighting is best effort; the audio plays on without it.
  void load().catch(() => {});
  return {
    subscribe: (listener: (word: SpokenWord | null) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    /**
     * Reports the measured loudness at the playing position each meter interval, smoothed as a
     * player measuring its own audio would; returns the way to stop.
     */
    followLevels: (listener: (level: number) => void) => {
      let level = 0;
      // oxlint-disable-next-line effecttsgo/global-timers -- Players call this outside an Effect runtime.
      const timer = setInterval(() => {
        const clock = input.clock();
        const next = smoothReadAloudLevel(
          level,
          clock.playing ? levelAt(levels, clock.seconds) : 0,
        );
        if (next !== level) listener((level = next));
      }, READ_ALOUD_LEVEL_INTERVAL_MS);
      return () => {
        clearInterval(timer);
        listener(0);
      };
    },
    /** When the word holding offset `at` starts, once its timing has arrived. */
    secondsAt: (at: number) => {
      // An estimate can land words early or late, so seeking to one skips or repeats speech.
      const word = received.find((entry) => entry.end > at);
      // Timings group only at spaces, so one can span sentences that no space separates; its start
      // is an earlier sentence's.
      return word && word.start >= spokenWordAt(input.text, at).start
        ? word.startSeconds
        : undefined;
    },
    stop: () => {
      loading.abort();
      clearTimeout(timer);
      listeners.clear();
    },
  };
}

/** Runs an environment speech request in the client's connection runtime. */
export type RunEnvironmentSpeech = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  signal?: AbortSignal,
) => Promise<A>;

/**
 * Speech made on the read-aloud environment, for clients to play with their own player.
 * `connection` finds a connected environment, or null.
 */
export function createEnvironmentReadAloud(options: {
  readonly connection: (environmentId: EnvironmentId) => PreparedConnection | null;
  readonly run: RunEnvironmentSpeech;
}) {
  // A reply read in chunks asks for the catalog once, keyed by the reading's signal.
  const catalogs = new WeakMap<AbortSignal, Promise<SpeechSynthesisCatalog>>();
  const connected = (environmentId: EnvironmentId | null) => {
    const prepared = environmentId ? options.connection(environmentId) : null;
    if (!prepared)
      throw new Error("Connect to the read-aloud environment selected in Settings → Voice.");
    return prepared;
  };
  const resolveModel = async (settings: ReadAloudSettings, signal: AbortSignal) => {
    const { provider } = settings;
    if (provider === "off") throw new Error("Enable read aloud in Settings → Voice.");
    if (provider === "system") throw new Error("System voices are read on this device.");
    const prepared = connected(settings.environmentId);
    let pending = catalogs.get(signal);
    if (!pending) {
      pending = options.run(getSpeechSynthesisModels(prepared, provider), signal);
      catalogs.set(signal, pending);
    }
    const catalog = await pending;
    signal.throwIfAborted();
    if (catalog.error) throw new Error(catalog.error);
    const model = settings.model || catalog.defaultModel;
    return { prepared, provider, model, catalog };
  };
  return {
    usesPlayerSpeed: async (settings: ReadAloudSettings, signal: AbortSignal) => {
      const { catalog, model } = await resolveModel(settings, signal);
      return !speechSpeedAppliedByProvider(catalog, model);
    },
    warm: createReadAloudWarmup(async (environmentId, model) => {
      const prepared = options.connection(environmentId);
      if (!prepared) throw new Error("The read-aloud environment is not connected.");
      await options.run(prepareSpeechSynthesis(prepared, model));
    }),
    /** Starts speech for `text` from offset `from`; the player plays `url` at `rate(speed)`. */
    start: async (
      text: string,
      settings: ReadAloudSettings,
      signal: AbortSignal,
      from: number | undefined,
    ) => {
      const { prepared, provider, model, catalog } = await resolveModel(settings, signal);
      signal.throwIfAborted();
      const { url, token } = await options.run(
        startSpeechSynthesis(prepared, provider, {
          text,
          model,
          voice: settings.voice,
          speed: settings.speed,
          language: settings.language,
          ...(from === undefined ? {} : { from }),
        }),
        signal,
      );
      signal.throwIfAborted();
      // Audio a provider already sped up plays at 1×; later speed changes are relative to it.
      const synthesizedSpeed = speechSpeedAppliedByProvider(catalog, model) ? settings.speed : 1;
      return {
        url,
        rate: (speed: number) => speed / synthesizedSpeed,
        /** The audio from `seconds` on, for players that cannot seek a stream of unknown length. */
        urlAt: (seconds: number) => {
          const at = new URL(url);
          at.searchParams.set("at", String(seconds));
          return at.toString();
        },
        /** Follows the speech's word timings, and with `levels` its loudness, on `clock`. */
        timedWords: (clock: () => PlaybackClock, levels: boolean) =>
          createTimedWords({
            text,
            load: (after, levelsAfter, loading) =>
              options.run(getSpeechSynthesisTimings(prepared, token, after, levelsAfter), loading),
            clock,
            levels,
            // A provider's own timings come with the audio. Speech picked up at a word starts
            // where the environment decides, so nothing says which word its first audio speaks.
            pace:
              catalog.wordTimings === "provider" || from !== undefined
                ? undefined
                : synthesizedSpeed,
          }),
      };
    },
  };
}

/** Where in the speech the word at or after markdown offset `from` starts. */
function spokenWordStart(speech: ReadAloudSpeech, from: number, resumeAt?: number) {
  // A hard chunk split can fall inside a word. Looking it up in the whole reply would
  // replay the previous chunk. Reuse the boundary if it still maps to the same source.
  if (resumeAt !== undefined && speech.sources[resumeAt] === from) return resumeAt;
  const at = speech.sources.findIndex((source) => source >= from);
  return at === -1 ? undefined : spokenWordAt(speech.text, at).start;
}

/** What a reply's host does that changes how the reply shows, and so how it is read. */
export interface ReadAloudHost {
  /** The host's `windowsDrivePaths` capability; on `false` a `C:\x` in prose is read as written. */
  readonly windowsDrivePaths?: boolean | undefined;
  /** Origins whose thread routes the reply shows as the thread's title, not as an address. */
  readonly appOrigins?: ReadonlyArray<string> | undefined;
}

/** Whether a reading is idle, making speech, playing, paused, or failed, and for which message. */
export type ReadAloudState = {
  readonly id: string | null;
  readonly status: "idle" | "loading" | "playing" | "paused" | "error";
  readonly error?: string;
};

/**
 * What message `id`'s read-aloud button does now: read it, resume it, stop it, or cancel the
 * speech still being made for it.
 */
export function readAloudButtonAction(state: ReadAloudState, id: string) {
  if (state.id !== id) return "read" as const;
  if (state.status === "loading") return "cancel" as const;
  if (state.status === "playing") return "stop" as const;
  return state.status === "paused" ? ("resume" as const) : ("read" as const);
}

export function createReadAloudController(
  /** `from` is the offset in `text` where the audio should start, after a spoken lead-in. */
  prepare: (
    text: string,
    settings: ReadAloudSettings,
    signal: AbortSignal,
    from?: number,
  ) => Promise<SpeechPlayback>,
  getMessages: () => Promise<M> = async () => mSource,
  /** Words for the reply's formulas when replies render them, so they are not read as TeX. */
  prepareMath: (markdown: string) => SpeakMath | undefined | Promise<SpeakMath | undefined> = () =>
    undefined,
  platform: {
    /** Called during the original gesture, before math, emoji, or synthesis can suspend. */
    primeAudio?: () => void;
    /** Players that require a complete file prepare short pieces one ahead. */
    bufferedChunkSize?: (
      settings: ReadAloudSettings,
      signal: AbortSignal,
    ) => Promise<number | undefined>;
  } = {},
) {
  let state: ReadAloudState = { id: null, status: "idle" };
  let active: AbortController | null = null;
  let playback: SpeechPlayback | null = null;
  let disposing = false;
  const dispose = (current: SpeechPlayback) => {
    disposing = true;
    try {
      current.stop();
    } finally {
      disposing = false;
    }
  };
  let paused = false;
  let starting = false;
  // The spoken range of the chunk `playback` speaks, and the word it is on, for seeking. Its
  // audio begins at `chunkFrom`, after any lead-in that was spoken only for context.
  let chunkStart = 0;
  let chunkFrom = 0;
  let chunkEnd = 0;
  let spokenAt = 0;
  const levelListeners = new Set<(level: number) => void>();
  let unlevel: (() => void) | null = null;
  let resumePending: (() => void) | null = null;
  const waitForResume = async () => {
    if (paused)
      await new Promise<void>((resolve) => {
        resumePending = resolve;
      });
  };
  const listeners = new Set<() => void>();
  const publish = (next: ReadAloudState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  // Separate from `state` so a new word re-renders only the message being read.
  let highlight: ReadAloudHighlight | null = null;
  let unfollow: (() => void) | null = null;
  const highlightListeners = new Set<() => void>();
  const publishHighlight = (next: ReadAloudHighlight | null) => {
    if (next === highlight) return;
    highlight = next;
    for (const listener of highlightListeners) listener();
  };
  // Players measure loudness only while something shows it.
  const followLevels = () => {
    unlevel?.();
    unlevel =
      playback?.levels?.((level) => {
        for (const listener of levelListeners) listener(level);
      }) ?? null;
  };
  const stopLevels = () => {
    unlevel?.();
    unlevel = null;
    for (const listener of levelListeners) listener(0);
  };
  const stopFollowing = () => {
    stopLevels();
    unfollow?.();
    unfollow = null;
    publishHighlight(null);
  };
  // What `start` reads, so a jump within the same reply reads it again with the same settings.
  let reading: {
    readonly id: string;
    readonly markdown: string;
    readonly settings: ReadAloudSettings;
    readonly words: ReadAloudWords;
    readonly speech: ReadAloudSpeech;
  } | null = null;
  // Counts starts and user stops, so a start still waiting for its words knows it was superseded.
  let requests = 0;
  const release = () => {
    reading = null;
    stopFollowing();
    active?.abort();
    active = null;
    paused = false;
    starting = false;
    resumePending?.();
    resumePending = null;
    if (playback) dispose(playback);
    playback = null;
    publish({ id: null, status: "idle" });
  };
  const stop = () => {
    requests++;
    release();
  };
  /**
   * Reads `markdown` aloud from the top, or from the first block that ends after markdown offset
   * `from`, such as the paragraph a user picks.
   * Speech is made only from that block on, so a jump does not wait for what comes before it.
   * On a speed change, `resumeAt` keeps the spoken offset and preserves the current pause state.
   */
  const start = async (
    id: string,
    markdown: string,
    settings: ReadAloudSettings,
    from?: number,
    fromWord = false,
    resumeAt?: number,
    host: ReadAloudHost = {},
  ) => {
    const request = ++requests;
    if (settings.provider !== "off" && settings.provider !== "system") platform.primeAudio?.();
    // Only replies with formulas or emoji wait for their words, so others start in the same turn.
    const pendingMath = prepareMath(markdown);
    const pendingEmoji = prepareReadAloudEmoji(markdown);
    const words: ReadAloudWords = {
      math: pendingMath instanceof Promise ? await pendingMath.catch(() => undefined) : pendingMath,
      emoji: pendingEmoji && (await pendingEmoji.catch(() => undefined)),
      windowsDrivePaths: host.windowsDrivePaths,
      appOrigins: host.appOrigins,
    };
    if (request !== requests) return;
    const speech = readAloudSpeech(markdown, settings.skipCodeBlocks, words);
    const offset =
      from === undefined
        ? 0
        : fromWord
          ? spokenWordStart(speech, from, resumeAt)
          : readAloudBlockFrom(speech, from)?.spokenStart;
    // Nothing is read after `from`, such as in a skipped closing code block: keep reading.
    if (offset === undefined) return;
    // Read after the wait, so a pause or resume made meanwhile is kept.
    const startPaused = resumeAt !== undefined && paused;
    release();
    if (settings.provider === "off" || !speech.text.slice(offset).trim()) return;
    reading = { id, markdown, settings, words, speech };
    // Environments make speech picked up mid-sentence from the sentence's start, for context.
    // Platform engines cannot start partway into their audio, so they start at the word.
    const leadIn =
      fromWord && settings.provider !== "system"
        ? readAloudSentenceStart(speech.text, offset)
        : offset;
    spokenAt = offset;
    paused = startPaused;
    const owner = new AbortController();
    active = owner;
    let ahead: Promise<SpeechPlayback> | undefined;
    try {
      let bufferedSize: number | undefined;
      if (platform.bufferedChunkSize && settings.provider !== "system" && settings.speed !== 1) {
        publish({ id, status: paused ? "paused" : "loading" });
        bufferedSize = await platform.bufferedChunkSize(settings, owner.signal);
        if (active !== owner) return;
      }
      const limit =
        settings.provider === "system" ? undefined : (bufferedSize ?? SPEECH_SYNTHESIS_MAX_TEXT);
      const chunks = splitReadAloudSpans(speech.text.slice(leadIn), limit)
        .map((chunk) => ({ ...chunk, start: leadIn + chunk.start }))
        .filter((chunk) => chunk.start + chunk.text.length > offset);
      for (const [index, chunk] of chunks.entries()) {
        publish({ id, status: paused ? "paused" : "loading" });
        const from = Math.max(0, offset - chunk.start);
        spokenAt = chunk.start + from;
        const pending = ahead;
        ahead = undefined;
        const next = await (pending ??
          prepare(
            chunk.text,
            reading?.settings ?? settings,
            owner.signal,
            from > 0 ? from : undefined,
          ));
        if (active !== owner) {
          dispose(next);
          return;
        }
        playback = next;
        if (pending && reading) next.setSpeed?.(reading.settings.speed);
        chunkStart = chunk.start;
        chunkFrom = chunk.start + from;
        chunkEnd = chunk.start + chunk.text.length;
        if (next.words)
          unfollow = next.words((word) => {
            if (word && !word.estimated) spokenAt = chunk.start + word.start;
            const position =
              word && readAloudPosition(speech, chunk.start + word.start, chunk.start + word.end);
            publishHighlight(position ? { id, ...position } : null);
          });
        if (levelListeners.size) followLevels();
        // Playback can fail while the platform is still activating its audio session.
        void next.finished.catch(() => {});
        await waitForResume();
        if (active !== owner) return;
        do {
          starting = true;
          await next.play();
          if (active !== owner) return;
          starting = false;
          if (paused) {
            next.pause();
            await waitForResume();
            if (active !== owner) return;
          } else break;
        } while (active === owner);
        publish({ id, status: "playing" });
        const following = chunks[index + 1];
        if (
          bufferedSize &&
          following &&
          reading &&
          reading.settings.speed !== 1 &&
          active === owner
        ) {
          ahead = prepare(following.text, reading.settings, owner.signal);
          // A failed prefetch is reported when playback reaches that piece.
          void ahead.then((piece) => piece.finished).catch(() => {});
        }
        await next.finished;
        if (active !== owner) return;
        stopFollowing();
        dispose(next);
        playback = null;
      }
      if (active === owner) release();
    } catch (error) {
      if (active !== owner) return;
      const message =
        error instanceof Error
          ? error.message
          : (await getMessages())(msg("Could not read this response."));
      if (active !== owner) return;
      release();
      publish({ id, status: "error", error: message });
    } finally {
      if (ahead) void ahead.then(dispose, () => {});
    }
  };
  const isReading = (id: string) =>
    reading?.id === id && state.status !== "idle" && state.status !== "error";
  const controller = {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getHighlight: () => highlight,
    getReadingMarkdown: (id: string) => (reading?.id === id ? reading.markdown : undefined),
    subscribeHighlight: (listener: () => void) => {
      highlightListeners.add(listener);
      return () => {
        highlightListeners.delete(listener);
      };
    },
    stop,
    pause() {
      if (disposing || !active || (state.status !== "playing" && state.status !== "loading"))
        return;
      paused = true;
      publish({ ...state, status: "paused" });
      if (!starting) playback?.pause();
    },
    async resume() {
      if (state.status !== "paused" || !active) return;
      paused = false;
      if (resumePending) {
        const resume = resumePending;
        resumePending = null;
        publish({ ...state, status: "loading" });
        resume();
        return;
      }
      if (starting || !playback) {
        publish({ ...state, status: "loading" });
        return;
      }
      const owner = active;
      const id = state.id;
      try {
        starting = true;
        publish({ ...state, status: "loading" });
        await playback.play();
        if (active === owner) {
          starting = false;
          if (paused) playback.pause();
          else publish({ ...state, status: "playing" });
        }
      } catch {
        if (active !== owner) return;
        const resolve = await getMessages();
        if (active === owner) {
          release();
          publish({ id, status: "error", error: resolve(msg("Could not resume speech.")) });
        }
      }
    },
    start,
    /** What message `id`'s read-aloud button does; see `readAloudButtonAction`. */
    async toggle(id: string, markdown: string, settings: ReadAloudSettings, host?: ReadAloudHost) {
      const action = readAloudButtonAction(state, id);
      if (action === "stop" || action === "cancel") stop();
      else if (action === "resume") await controller.resume();
      else await start(id, markdown, settings, undefined, false, undefined, host);
    },
    /** Whether message `id` is being read, paused, or made into speech. */
    isReading,
    /**
     * While message `id` is being read, reads it again from markdown offset `from` with the same
     * settings; null when it is not being read.
     */
    jump(id: string, from: number) {
      return reading && isReading(id)
        ? start(id, reading.markdown, reading.settings, from, false, undefined, reading.words)
        : null;
    },
    /**
     * While message `id` is being read, moves to the word at markdown offset `from`: within the
     * audio when its time is known, otherwise by reading again from that word. Null when `id` is
     * not being read.
     */
    seek(id: string, from: number) {
      if (!reading || !isReading(id)) return null;
      const at = spokenWordStart(reading.speech, from);
      if (at === undefined) return null;
      if (at >= chunkFrom && at < chunkEnd && playback?.seek?.(at - chunkStart))
        return Promise.resolve();
      return start(id, reading.markdown, reading.settings, from, true, undefined, reading.words);
    },
    /** Reads on at `speed`; players that cannot change rate read again from the current word. */
    setSpeed(speed: number) {
      if (!reading) return null;
      const current = reading;
      reading = { ...current, settings: { ...current.settings, speed } };
      if (playback?.setSpeed) {
        playback.setSpeed(speed);
        return Promise.resolve();
      }
      const from = current.speech.sources.slice(spokenAt).find((source) => source >= 0);
      return from === undefined
        ? null
        : start(
            current.id,
            current.markdown,
            reading.settings,
            from,
            true,
            spokenAt,
            current.words,
          );
    },
    /** How loud the reply being read is, from 0 to 1, while it plays. */
    subscribeLevel(listener: (level: number) => void) {
      levelListeners.add(listener);
      if (levelListeners.size === 1) followLevels();
      return () => {
        levelListeners.delete(listener);
        if (levelListeners.size) return;
        unlevel?.();
        unlevel = null;
      };
    },
  };
  return controller;
}
