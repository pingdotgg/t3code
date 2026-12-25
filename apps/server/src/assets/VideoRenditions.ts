import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { readFileRevision } from "./MediaFile.ts";
import {
  MIN_SOURCE_BYTES,
  planVideoRendition,
  VideoProbeJson,
  VIDEO_RENDITION_PROFILE,
  VideoRenditionFormat,
} from "./videoRenditionPlan.ts";

const PROBE_TIMEOUT = "15 seconds";
const ENCODE_TIMEOUT = "15 minutes";
const MAX_LOGGED_BYTES = 2048;
/** Two, so a long recording does not hold up a short clip. */
const MAX_CONCURRENT_ENCODES = 2;
const MAX_WAITING_AHEAD = 16;
/** A copy that saves less than this is not worth the quality it loses. */
const MAX_USEFUL_SIZE_RATIO = 0.7;
const CACHE_MAX_BYTES = 2 * 1024 ** 3;
const CACHE_MAX_IDLE = Duration.days(7);

const isRecent = (time: number, now: number) => now - time <= Duration.toMillis(CACHE_MAX_IDLE);
const modifiedAt = (info: FileSystem.File.Info) =>
  Option.match(info.mtime, { onNone: () => 0, onSome: (time) => time.getTime() });

export interface VideoSource {
  /** A canonical path the caller already authorized. */
  readonly path: string;
  /** `mediaFileRevision` of the file at `path`. */
  readonly revision: string;
}

export interface VideoRendition {
  readonly path: string;
  /** Names these exact bytes, so it can validate a resumed download. */
  readonly etag: string;
}

export interface VideoRenditionRequest extends VideoSource {
  readonly format: VideoRenditionFormat;
}

/**
 * Smaller copies of videos for clients on other machines, made on first request with the host's
 * ffmpeg and kept in the cache folder. The original file is never touched.
 */
export class VideoRenditions extends Context.Service<
  VideoRenditions,
  {
    /** What is known without starting any work. `unavailable`: there will be no copy. */
    readonly status: (
      request: VideoRenditionRequest,
    ) => Effect.Effect<"ready" | "unavailable" | "unknown">;
    /**
     * Starts the encode for a viewer if there is no copy yet. `unavailable` means there will be
     * none: the original is already small, or this host cannot encode it.
     */
    readonly prepare: (
      request: VideoRenditionRequest,
    ) => Effect.Effect<"ready" | "preparing" | "unavailable">;
    /** The finished copy for a viewer, or null. Never starts an encode. */
    readonly open: (request: VideoRenditionRequest) => Effect.Effect<VideoRendition | null>;
    /** The formats clients on other machines have watched lately. */
    readonly formatsInUse: Effect.Effect<ReadonlyArray<VideoRenditionFormat>>;
    /** Starts the encode before anyone asks. Viewers' encodes go first. */
    readonly prepareAhead: (request: VideoRenditionRequest) => Effect.Effect<void>;
  }
>()("t3/assets/VideoRenditions") {}

const decodeProbe = Schema.decodeUnknownEffect(VideoProbeJson);

const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const isWindows = yield* HostProcess.isWindows;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.providerStatusCacheDir, "video-renditions");
  const jobs = yield* FiberMap.make<string>();
  const encoders = yield* Semaphore.make(MAX_CONCURRENT_ENCODES);
  // One at a time, so a viewer never waits for two encodes nobody has asked for.
  const aheadEncoder = yield* Semaphore.make(1);
  const waitingAhead = new Set<string>();
  const unavailable = new Set<string>();

  const keyOf = (request: VideoRenditionRequest) =>
    digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(
          [VIDEO_RENDITION_PROFILE, request.format, request.path, request.revision].join("\0"),
        ),
      )
      .pipe(Effect.orDie);
  const renditionPath = (key: string) => path.join(directory, `${key}.mp4`);
  const usedPath = (format: VideoRenditionFormat) => path.join(directory, `.${format}-used`);

  // Least recently watched first, whether over the size limit or idle too long.
  const prune = Effect.fn("VideoRenditions.prune")(function* () {
    const now = yield* Clock.currentTimeMillis;
    const names = yield* fileSystem.readDirectory(directory);
    for (const name of names) {
      const unfinishedKey = /^\.(.+)\.mp4$/.exec(name)?.[1];
      // Left behind when the server was killed during an encode.
      if (unfinishedKey !== undefined && !(yield* FiberMap.has(jobs, unfinishedKey))) {
        yield* fileSystem.remove(path.join(directory, name), { force: true });
      }
    }
    const files = yield* Effect.forEach(
      names.filter((name) => !name.startsWith(".")),
      (name) => {
        const filePath = path.join(directory, name);
        return Effect.map(fileSystem.stat(filePath), (info) => ({
          filePath,
          size: Number(info.size),
          usedAt: modifiedAt(info),
        }));
      },
      { concurrency: 8 },
    );
    let kept = 0;
    for (const file of files.toSorted((left, right) => right.usedAt - left.usedAt)) {
      kept += file.size;
      if (kept > CACHE_MAX_BYTES || !isRecent(file.usedAt, now)) {
        yield* fileSystem.remove(file.filePath, { force: true });
      }
    }
  });

  /** Whether the video now has a copy. */
  const encode = Effect.fn("VideoRenditions.encode")(function* (
    source: VideoRenditionRequest,
    key: string,
  ) {
    // A job can finish between a caller's lookup and the start of this one.
    if (yield* fileSystem.exists(renditionPath(key))) return true;
    const probe = yield* processRunner.run({
      command: "ffprobe",
      args: [
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-of",
        "json",
        "-show_entries",
        "format=duration,size:stream=codec_type,avg_frame_rate,color_transfer",
        source.path,
      ],
      timeout: PROBE_TIMEOUT,
    });
    const plans = planVideoRendition(yield* decodeProbe(probe.stdout), source.format);
    if (plans.length === 0) return false;

    // The leading dot marks an unfinished copy for `prune`; the scope removes it on any exit.
    const temporaryPath = path.join(directory, `.${key}.mp4`);
    yield* Effect.addFinalizer(() =>
      fileSystem.remove(temporaryPath, { force: true }).pipe(Effect.ignore),
    );
    const runFfmpeg = (plan: ReadonlyArray<string>) => {
      const ffmpegArguments = [
        "-v",
        "error",
        "-nostdin",
        "-y",
        "-protocol_whitelist",
        "file",
        "-i",
        source.path,
        ...plan,
        temporaryPath,
      ];
      // Agents working on this machine come first.
      return processRunner.run({
        command: isWindows ? "ffmpeg" : "nice",
        args: isWindows ? ffmpegArguments : ["-n", "10", "ffmpeg", ...ffmpegArguments],
        timeout: ENCODE_TIMEOUT,
        maxOutputBytes: MAX_LOGGED_BYTES,
        outputMode: "truncate",
      });
    };
    let failure: { readonly exitCode: number | null; readonly stderrLength: number } | null = null;
    for (const plan of plans) {
      const result = yield* runFfmpeg(plan);
      failure =
        result.code === 0 ? null : { exitCode: result.code, stderrLength: result.stderr.length };
      if (failure === null) break;
    }
    if (failure !== null) {
      yield* Effect.logWarning("ffmpeg could not make a smaller copy of a video.", {
        path: source.path,
        ...failure,
      });
      return false;
    }
    // An agent may have been writing the video while it was read.
    if ((yield* readFileRevision(source.path)) !== source.revision) return false;
    const original = yield* fileSystem.stat(source.path);
    const copy = yield* fileSystem.stat(temporaryPath);
    if (Number(copy.size) > Number(original.size) * MAX_USEFUL_SIZE_RATIO) return false;
    yield* fileSystem.rename(temporaryPath, renditionPath(key));
    yield* prune().pipe(Effect.ignore);
    return true;
  }, Effect.scoped);

  const start = (request: VideoRenditionRequest, key: string) =>
    encoders.withPermit(encode(request, key)).pipe(
      Effect.catchCause((cause) =>
        Effect.as(Effect.logWarning("Could not make a smaller copy of a video.", cause), false),
      ),
      Effect.tap((made) => Effect.sync(() => (made ? undefined : unavailable.add(key)))),
    );

  const touch = (filePath: string) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
      fileSystem.utimes(filePath, now / 1000, now / 1000),
    );

  const markInUse = (format: VideoRenditionFormat) =>
    touch(usedPath(format)).pipe(
      Effect.catch(() =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(Effect.andThen(fileSystem.writeFileString(usedPath(format), ""))),
      ),
      Effect.ignore,
    );

  const isMade = (key: string) =>
    fileSystem.exists(renditionPath(key)).pipe(Effect.orElseSucceed(() => false));

  const status = Effect.fn("VideoRenditions.status")(function* (request: VideoRenditionRequest) {
    const key = yield* keyOf(request);
    if (yield* isMade(key)) return "ready";
    if (unavailable.has(key)) return "unavailable";
    const isSmall = yield* fileSystem.stat(request.path).pipe(
      Effect.map((info) => Number(info.size) < MIN_SOURCE_BYTES),
      Effect.orElseSucceed(() => false),
    );
    return isSmall ? "unavailable" : "unknown";
  });

  const prepare = Effect.fn("VideoRenditions.prepare")(function* (request: VideoRenditionRequest) {
    yield* markInUse(request.format);
    const key = yield* keyOf(request);
    if (yield* isMade(key)) return "ready";
    if (unavailable.has(key)) return "unavailable";
    // Belongs to the service, so a viewer who leaves does not throw the work away. A job still
    // waiting its turn behind others that nobody asked for is replaced by one that is not.
    yield* FiberMap.run(jobs, key, start(request, key), {
      onlyIfMissing: !waitingAhead.delete(key),
    });
    return "preparing";
  });

  const prepareAhead = Effect.fn("VideoRenditions.prepareAhead")(function* (
    request: VideoRenditionRequest,
  ) {
    const key = yield* keyOf(request);
    if (
      waitingAhead.size >= MAX_WAITING_AHEAD ||
      unavailable.has(key) ||
      (yield* isMade(key)) ||
      // Last, so that a viewer cannot start this job between the check and the lines below.
      (yield* FiberMap.has(jobs, key))
    ) {
      return;
    }
    waitingAhead.add(key);
    yield* FiberMap.run(
      jobs,
      key,
      aheadEncoder.withPermit(
        Effect.suspend(() => {
          waitingAhead.delete(key);
          return start(request, key);
        }),
      ),
      { onlyIfMissing: true },
    );
  });

  const open = Effect.fn("VideoRenditions.open")(function* (request: VideoRenditionRequest) {
    const key = yield* keyOf(request);
    const filePath = renditionPath(key);
    // Fails when there is no copy; otherwise tells `prune` this one is in use.
    const rendition = yield* touch(filePath).pipe(
      // Files open only by their canonical path, and the cache folder can be behind a link.
      Effect.andThen(fileSystem.realPath(filePath)),
      Effect.map((realPath) => ({ path: realPath, etag: `"${key}"` })),
      Effect.orElseSucceed(() => null),
    );
    if (rendition !== null) yield* markInUse(request.format);
    return rendition;
  });

  const formatsInUse = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    return yield* Effect.filter(VideoRenditionFormat.literals, (format) =>
      fileSystem.stat(usedPath(format)).pipe(
        Effect.map((info) => isRecent(modifiedAt(info), now)),
        Effect.orElseSucceed(() => false),
      ),
    );
  });

  return VideoRenditions.of({ status, prepare, open, formatsInUse, prepareAhead });
});

export const layer = Layer.effect(VideoRenditions, make);
