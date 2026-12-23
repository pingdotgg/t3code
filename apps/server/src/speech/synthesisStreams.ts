import {
  SPEECH_SYNTHESIS_AUDIO_PATH,
  SPEECH_SYNTHESIS_PLAYLIST_PATH,
  SpeechSynthesisError,
  type ServerSettingsError,
  type SpeechSynthesisLevel,
  type SpeechSynthesisProvider,
  type SpeechSynthesisRequest,
  type SpeechSynthesisTimings,
  type SpeechSynthesisWord,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as CloudSpeech from "./CloudSpeech.ts";
import * as LocalSpeechSynthesis from "./LocalSpeechSynthesis.ts";
import * as SpeechAligner from "./SpeechAligner.ts";
import {
  speechPlaylist,
  speechSegmentCount,
  speechSegmentStart,
  speechSegmentTag,
  speechSilence,
} from "./synthesisPlaylist.ts";
import {
  MP3_ENCODER_DELAY_SAMPLES,
  mp3Duration,
  mp3FrameAt,
  speechLevels,
} from "./synthesisTimings.ts";

// A started stream nobody opens is abandoned.
const UNREAD_GRACE: Duration.Input = "30 seconds";
// Players reconnect, such as Safari probing a byte range before the real request.
const RECONNECT_GRACE: Duration.Input = "5 seconds";
// Finished audio stays for players that re-request it after playing.
const FINISHED_RETENTION: Duration.Input = "2 minutes";
// A timings read answers by then even when nothing changed, so a lost client is not held.
const TIMINGS_WAIT: Duration.Input = "10 seconds";

const round = (seconds: number) => Math.round(seconds * 1000) / 1000;

function joined(chunks: ReadonlyArray<Uint8Array>) {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

/** The bytes from `start` to `end` of the stream that `chunks` make up. */
function bytesBetween(chunks: ReadonlyArray<Uint8Array>, start: number, end: number) {
  const parts: Uint8Array[] = [];
  let at = 0;
  for (const chunk of chunks) {
    if (at >= end) break;
    const part = chunk.subarray(Math.max(0, start - at), end - at);
    if (part.byteLength) parts.push(part);
    at += chunk.byteLength;
  }
  return parts;
}

type Job = {
  readonly chunks: Uint8Array[];
  /** Where each playlist segment made so far starts, and its first frame. */
  readonly segments: Array<{
    readonly offset: number;
    readonly seconds: number;
    readonly frame: { readonly length: number; readonly seconds: number };
  }>;
  readonly segmentCount: number;
  readonly words: SpeechSynthesisWord[];
  readonly levels: SpeechSynthesisLevel[];
  readonly duration: ReturnType<typeof mp3Duration>;
  readonly progress: SubscriptionRef.SubscriptionRef<{
    readonly count: number;
    readonly words: number;
    readonly levels: number;
    readonly done: boolean;
    /** Every word is timed; can trail `done` while the last audio is aligned. */
    readonly timed: boolean;
  }>;
  fiber?: Fiber.Fiber<void>;
  alignment?: Fiber.Fiber<void>;
  failed: boolean;
  readers: number;
  everRead: boolean;
  idle: number;
};

export class SpeechSynthesisStreams extends Context.Service<
  SpeechSynthesisStreams,
  {
    /** Resolves with a token once the first audio exists, so provider errors surface here. */
    readonly start: (
      provider: SpeechSynthesisProvider,
      request: SpeechSynthesisRequest,
    ) => Effect.Effect<string, SpeechSynthesisError | ServerSettingsError>;
    /**
     * The audio from its start, or from the frame playing at `at` seconds, then live as it is
     * produced; `undefined` once expired or before that audio exists.
     */
    readonly read: (
      token: string,
      at?: number,
    ) => Effect.Effect<Stream.Stream<Uint8Array> | undefined>;
    /** An HLS playlist of the audio's segments; `undefined` once expired. */
    readonly playlist: (token: string) => Effect.Effect<string | undefined>;
    /** One segment of the playlist, as it is produced; `undefined` once expired or not listed. */
    readonly segment: (
      token: string,
      index: number,
    ) => Effect.Effect<Stream.Stream<Uint8Array> | undefined>;
    /**
     * Words after the first `after`, once there are any or synthesis ends; with `levelsAfter`,
     * levels after that many too, and new levels answer as well.
     */
    readonly timings: (
      token: string,
      after: number,
      levelsAfter?: number,
    ) => Effect.Effect<SpeechSynthesisTimings>;
  }
>()("t3/speech/synthesisStreams/SpeechSynthesisStreams") {}

const make = Effect.gen(function* () {
  const cloud = yield* CloudSpeech.CloudSpeech;
  const local = yield* LocalSpeechSynthesis.LocalSpeechSynthesis;
  const aligner = yield* SpeechAligner.SpeechAligner;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const jobs = new Map<string, Job>();

  // A later reader or idle period supersedes this one through `job.idle`.
  const expireWhenIdle = Effect.fnUntraced(function* (token: string, job: Job) {
    const generation = ++job.idle;
    const { done } = yield* SubscriptionRef.get(job.progress);
    yield* Effect.sleep(done ? FINISHED_RETENTION : job.everRead ? RECONNECT_GRACE : UNREAD_GRACE);
    if (job.idle !== generation || job.readers > 0) return;
    jobs.delete(token);
    if (job.fiber) yield* Fiber.interrupt(job.fiber);
    if (job.alignment) yield* Fiber.interrupt(job.alignment);
  });

  const start = Effect.fn("SpeechSynthesisStreams.start")(function* (
    provider: SpeechSynthesisProvider,
    request: SpeechSynthesisRequest,
  ) {
    const source: Stream.Stream<
      CloudSpeech.SpeechSynthesisPart,
      SpeechSynthesisError | ServerSettingsError
    > = provider === "local" ? local.stream(request) : cloud.stream(provider, request);
    const first = yield* Deferred.make<void, SpeechSynthesisError | ServerSettingsError>();
    const segments: Job["segments"] = [];
    const job: Job = {
      chunks: [],
      segments,
      segmentCount: speechSegmentCount(request.text),
      words: [],
      levels: [],
      duration: mp3Duration((offset, seconds, frame) => {
        if (seconds >= speechSegmentStart(segments.length))
          segments.push({ offset, seconds, frame });
      }),
      progress: yield* SubscriptionRef.make({
        count: 0,
        words: 0,
        levels: 0,
        done: false,
        timed: false,
      }),
      failed: false,
      readers: 0,
      everRead: false,
      idle: 0,
    };
    const publishWords = (words: ReadonlyArray<SpeechSynthesisWord>) =>
      words.length
        ? Effect.sync(() => job.words.push(...words)).pipe(
            Effect.andThen(
              SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                words: job.words.length,
              })),
            ),
          )
        : Effect.void;
    const publishLevels = (levels: ReadonlyArray<SpeechSynthesisLevel>) =>
      levels.length
        ? Effect.sync(() => job.levels.push(...levels)).pipe(
            Effect.andThen(
              SubscriptionRef.update(job.progress, (progress) => ({
                ...progress,
                levels: job.levels.length,
              })),
            ),
          )
        : Effect.void;
    const publishChunk = (chunk: Uint8Array) =>
      Effect.sync(() => {
        job.chunks.push(chunk);
        job.duration.push(chunk);
      }).pipe(
        Effect.andThen(
          SubscriptionRef.update(job.progress, (progress) => ({
            ...progress,
            count: job.chunks.length,
          })),
        ),
        Effect.andThen(
          Effect.suspend(() => (job.failed ? Effect.void : Deferred.succeed(first, undefined))),
        ),
      );
    // Speech that starts at a word is made from its sentence's start for context. Its audio is
    // held until that word is timed, then released from the frame it starts in, with the
    // earlier words dropped and later ones shifted to the released audio's clock.
    const from =
      request.from !== undefined && request.from < request.text.length ? request.from : 0;
    const lead =
      from > 0
        ? {
            held: [] as Uint8Array[],
            words: [] as SpeechSynthesisWord[],
            levels: [] as SpeechSynthesisLevel[],
            cut: -1,
            // The whole synthesis, lead-in included, which its PCM and timings are measured on.
            total: mp3Duration(),
          }
        : undefined;
    const shifted = (words: ReadonlyArray<SpeechSynthesisWord>, cut: number) =>
      words
        .filter((word) => word.end > from)
        .map((word) => ({
          ...word,
          startSeconds: round(Math.max(0, word.startSeconds - cut)),
          endSeconds: round(Math.max(0, word.endSeconds - cut)),
        }));
    const shiftedLevels = (levels: ReadonlyArray<SpeechSynthesisLevel>, cut: number) =>
      levels
        .filter((level) => level.seconds >= cut)
        .map((level) => ({ ...level, seconds: round(level.seconds - cut) }));
    // `force` releases what is held once no more timings can come, from the start if need be.
    const release = (force: boolean) =>
      Effect.suspend(() => {
        if (!lead || lead.cut >= 0 || job.failed) return Effect.void;
        const target = lead.words.find((word) => word.end > from)?.startSeconds;
        if (target === undefined && !force) return Effect.void;
        const bytes = joined(lead.held);
        const frame =
          (target === undefined ? undefined : mp3FrameAt(bytes, target)) ??
          (force ? { offset: 0, seconds: 0 } : undefined);
        if (!frame) return Effect.void;
        lead.cut = frame.seconds;
        const words = shifted(lead.words, frame.seconds);
        const levels = shiftedLevels(lead.levels, frame.seconds);
        lead.held = [];
        lead.words = [];
        lead.levels = [];
        const audio = bytes.subarray(frame.offset);
        return (audio.length ? publishChunk(audio) : Effect.void).pipe(
          Effect.andThen(publishWords(words)),
          Effect.andThen(publishLevels(levels)),
        );
      });
    const addWords = (words: ReadonlyArray<SpeechSynthesisWord>) => {
      if (!lead) return publishWords(words);
      if (lead.cut >= 0) return publishWords(shifted(words, lead.cut));
      lead.words.push(...words);
      return release(false);
    };
    // Loudness is measured on the PCM, which is what the MP3 holds after its encoder delay.
    const addLevels = (audio: SpeechAligner.AlignmentAudio) => {
      const levels = speechLevels(
        audio.pcm,
        audio.rate,
        audio.startSeconds + MP3_ENCODER_DELAY_SAMPLES / audio.rate,
      );
      if (!lead) return publishLevels(levels);
      if (lead.cut >= 0) return publishLevels(shiftedLevels(levels, lead.cut));
      lead.levels.push(...levels);
      return Effect.void;
    };
    const addChunk = (chunk: Uint8Array) => {
      if (!lead) return publishChunk(chunk);
      lead.total.push(chunk);
      if (lead.cut >= 0) return publishChunk(chunk);
      lead.held.push(chunk);
      return release(false);
    };
    // Audio that comes without word timings is timed from its PCM, off the audio's own path.
    const pcm = yield* Queue.unbounded<SpeechAligner.AlignmentAudio, Cause.Done>();
    job.alignment = yield* Effect.gen(function* () {
      // Opened on the first PCM, so providers with their own timings never load a model.
      const opened: { session?: SpeechAligner.AlignmentSession | undefined } = {};
      yield* Stream.fromQueue(pcm).pipe(
        Stream.runForEach((part) =>
          Effect.gen(function* () {
            if (!("session" in opened)) {
              opened.session = yield* aligner.session(request.text, request.language);
              // Without a timing model the word is never timed; play from the lead-in instead.
              if (!opened.session) yield* release(true);
            }
            if (opened.session) yield* addWords(yield* opened.session.push(part));
          }),
        ),
      );
      if (opened.session && !job.failed) yield* addWords(yield* opened.session.finish);
      yield* release(true);
    }).pipe(
      Effect.ensuring(
        SubscriptionRef.update(job.progress, (progress) => ({ ...progress, timed: true })),
      ),
      Effect.forkIn(scope),
    );
    job.fiber = yield* source.pipe(
      Stream.runForEach((part) => {
        if ("pcm" in part) return addLevels(part).pipe(Effect.andThen(Queue.offer(pcm, part)));
        if (!(part instanceof Uint8Array)) return addWords(part.words);
        return addChunk(part);
      }),
      Effect.onExit((exit) => {
        job.failed = Exit.isFailure(exit);
        Queue.endUnsafe(pcm);
        const alignment = job.alignment;
        const failFirst = Exit.isFailure(exit)
          ? Deferred.failCause(first, exit.cause)
          : Effect.void;
        // Held audio is released by the alignment once it has timed the last of it.
        return failFirst.pipe(
          Effect.andThen(lead && alignment ? Fiber.await(alignment) : Effect.void),
          Effect.andThen(release(true)),
          Effect.andThen(
            SubscriptionRef.update(job.progress, (progress) => ({
              ...progress,
              count: job.chunks.length,
              done: true,
            })).pipe(
              Effect.andThen(
                Exit.isFailure(exit)
                  ? Effect.void
                  : job.chunks.length
                    ? Effect.void
                    : Effect.logWarning("Speech synthesis produced no audio.", { provider }).pipe(
                        Effect.andThen(
                          Deferred.fail(
                            first,
                            new SpeechSynthesisError({ provider, reason: "unavailable" }),
                          ),
                        ),
                      ),
              ),
            ),
          ),
        );
      }),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const synthesis = job.fiber;
    yield* Deferred.await(first).pipe(Effect.onInterrupt(() => Fiber.interrupt(synthesis)));
    const token = yield* random.uuidV4();
    jobs.set(token, job);
    yield* expireWhenIdle(token, job).pipe(Effect.forkIn(scope));
    return token;
  });

  // Audio is kept while someone reads it.
  const tracked = (token: string, job: Job) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        job.readers++;
        job.everRead = true;
        job.idle++;
      }),
      () =>
        Effect.suspend(() =>
          --job.readers === 0
            ? expireWhenIdle(token, job).pipe(Effect.forkIn(scope), Effect.asVoid)
            : Effect.void,
        ),
    );

  const read = (token: string, at?: number) =>
    Effect.sync(() => {
      const job = jobs.get(token);
      if (!job) return undefined;
      // Players that cannot seek a stream of unknown length open it again where they want to be.
      const served = at === undefined ? 0 : job.chunks.length;
      let head: Stream.Stream<Uint8Array> = Stream.empty;
      if (at !== undefined) {
        const bytes = joined(job.chunks);
        const frame = mp3FrameAt(bytes, at);
        if (!frame) return undefined;
        head = Stream.make(bytes.subarray(frame.offset));
      }
      return Stream.unwrap(
        tracked(token, job).pipe(
          Effect.as(
            SubscriptionRef.changes(job.progress).pipe(
              Stream.takeUntil((progress) => progress.done),
              Stream.mapAccum(
                () => served,
                (sent, progress) => [progress.count, job.chunks.slice(sent, progress.count)],
              ),
              // A cut-off stream must fail the player rather than end as if complete.
              Stream.concat(
                Stream.suspend(() =>
                  job.failed ? Stream.die(new Error("Speech synthesis failed.")) : Stream.empty,
                ),
              ),
              (live) => Stream.concat(head, live),
            ),
          ),
        ),
      );
    });

  const playlist = (token: string) =>
    Effect.sync(() => {
      const job = jobs.get(token);
      return job && speechPlaylist(token, job.segmentCount);
    });

  const segment = (token: string, index: number) =>
    Effect.sync(() => {
      const job = jobs.get(token);
      if (!job || index >= job.segmentCount) return undefined;
      const complete = () => job.segments[index + 1] !== undefined;
      return Stream.unwrap(
        tracked(token, job).pipe(
          Effect.as(
            SubscriptionRef.changes(job.progress).pipe(
              Stream.takeUntil((progress) => progress.done || complete()),
              Stream.mapAccum(
                () => -1,
                (sent, progress): readonly [number, ReadonlyArray<Uint8Array>] => {
                  const first = job.segments[index];
                  const parts: Uint8Array[] = [];
                  if (first) {
                    const end = job.segments[index + 1]?.offset ?? job.duration.offset;
                    if (sent < 0) parts.push(speechSegmentTag(first.seconds));
                    parts.push(...bytesBetween(job.chunks, Math.max(sent, first.offset), end));
                    sent = end;
                  }
                  const [start] = job.segments;
                  if (progress.done && !job.failed && !complete() && start) {
                    const silence = speechSilence(
                      {
                        ...start.frame,
                        header: joined(bytesBetween(job.chunks, start.offset, start.offset + 4)),
                      },
                      job.duration.seconds,
                      speechSegmentStart(index),
                      speechSegmentStart(index + 1),
                    );
                    if (!first) parts.push(speechSegmentTag(silence.seconds));
                    parts.push(silence.frames);
                  }
                  return [sent, parts];
                },
              ),
              Stream.concat(
                Stream.suspend(() =>
                  job.failed && !complete()
                    ? Stream.die(new Error("Speech synthesis failed."))
                    : Stream.empty,
                ),
              ),
            ),
          ),
        ),
      );
    });

  const timings = Effect.fn("SpeechSynthesisStreams.timings")(function* (
    token: string,
    after: number,
    levelsAfter?: number,
  ) {
    const job = jobs.get(token);
    if (!job) return { words: [], done: true };
    yield* SubscriptionRef.changes(job.progress).pipe(
      Stream.filter(
        (progress) =>
          progress.timed ||
          progress.words > after ||
          (levelsAfter !== undefined && progress.levels > levelsAfter),
      ),
      Stream.runHead,
      Effect.timeoutOption(TIMINGS_WAIT),
    );
    const { timed } = yield* SubscriptionRef.get(job.progress);
    return {
      words: job.words.slice(after),
      ...(levelsAfter === undefined ? {} : { levels: job.levels.slice(levelsAfter) }),
      done: timed,
      ...(timed && !job.failed ? { durationSeconds: job.duration.seconds } : {}),
    };
  });

  return SpeechSynthesisStreams.of({ start, read, playlist, segment, timings });
});

export const layer = Layer.effect(SpeechSynthesisStreams, make);

export const speechSynthesisAudioRouteLayer = Layer.unwrap(
  Effect.gen(function* () {
    const streams = yield* SpeechSynthesisStreams;
    const audioRoute = HttpRouter.add(
      "GET",
      SPEECH_SYNTHESIS_AUDIO_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = HttpServerRequest.toURL(request);
        const token = Option.flatMapNullishOr(url, (value) => value.searchParams.get("token"));
        // `at`, in seconds, starts the audio there for players that cannot seek it.
        const at = Option.flatMapNullishOr(url, (value) => value.searchParams.get("at")).pipe(
          Option.map(Number),
          Option.filter((seconds) => Number.isFinite(seconds) && seconds >= 0),
          Option.getOrUndefined,
        );
        const segment = Option.flatMapNullishOr(url, (value) =>
          value.searchParams.get("segment"),
        ).pipe(
          Option.map(Number),
          Option.filter((index) => Number.isSafeInteger(index) && index >= 0),
          Option.getOrUndefined,
        );
        const audio = Option.isNone(token)
          ? undefined
          : segment === undefined
            ? yield* streams.read(token.value, at)
            : yield* streams.segment(token.value, segment);
        if (!audio) return HttpServerResponse.empty({ status: 404 });
        return HttpServerResponse.stream(audio, {
          contentType: "audio/mpeg",
          // no-transform keeps compression and proxies from buffering the live stream.
          headers: { "cache-control": "no-store, no-transform" },
        });
      }),
    );
    const playlistRoute = HttpRouter.add(
      "GET",
      SPEECH_SYNTHESIS_PLAYLIST_PATH,
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const token = Option.flatMapNullishOr(HttpServerRequest.toURL(request), (value) =>
          value.searchParams.get("token"),
        );
        const playlist = Option.isSome(token) ? yield* streams.playlist(token.value) : undefined;
        if (!playlist) return HttpServerResponse.empty({ status: 404 });
        return HttpServerResponse.text(playlist, {
          contentType: "application/vnd.apple.mpegurl",
          headers: { "cache-control": "no-store" },
        });
      }),
    );
    return Layer.merge(audioRoute, playlistRoute);
  }),
);
