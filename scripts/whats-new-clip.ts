#!/usr/bin/env node
// Turns one agent preview recording into a short, small clip for PRs and "what's new" posts.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const FRAME_RATE = 30;
const GIF_FRAME_RATE = 15;
const GIF_WIDTH = 800;

export class ClipToolMissingError extends Schema.TaggedError<ClipToolMissingError>()(
  "ClipToolMissingError",
  { tool: Schema.String },
) {
  override get message(): string {
    return `${this.tool} was not found on PATH. Install ffmpeg, which includes ffprobe, and retry.`;
  }
}

export class ClipCommandFailedError extends Schema.TaggedError<ClipCommandFailedError>()(
  "ClipCommandFailedError",
  { command: Schema.String, exitCode: Schema.Int, output: Schema.String },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.\n${this.output.trim().split("\n").slice(-12).join("\n")}`;
  }
}

export class ClipOverBudgetError extends Schema.TaggedError<ClipOverBudgetError>()(
  "ClipOverBudgetError",
  {
    path: Schema.String,
    sizeBytes: Schema.Int,
    seconds: Schema.Number,
    maxBytes: Schema.Int,
    maxSeconds: Schema.Number,
  },
) {
  override get message(): string {
    return `${this.path} is ${formatBytes(this.sizeBytes)} and ${this.seconds.toFixed(2)} s; the budget is ${formatBytes(this.maxBytes)} and ${this.maxSeconds} s. Record fewer steps, or raise --max-bytes / --max-seconds.`;
  }
}

export class ClipInputMissingError extends Schema.TaggedError<ClipInputMissingError>()(
  "ClipInputMissingError",
  { path: Schema.String },
) {
  override get message(): string {
    return `No recording at ${this.path}.`;
  }
}

const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(2)} MB`
    : `${Math.round(bytes / 1024)} KB`;

/**
 * Spans to keep from `freezedetect` output: each freeze keeps its first `holdSeconds` so a
 * pause still reads as one, and the rest of the dead air is cut.
 */
export const keptSegments = (
  freezeLog: string,
  durationSeconds: number,
  holdSeconds: number,
): ReadonlyArray<readonly [number, number]> => {
  const freezes: Array<[number, number]> = [];
  for (const match of freezeLog.matchAll(/freeze_(start|end): ([\d.]+)/g)) {
    const seconds = Number(match[2]);
    if (match[1] === "start") freezes.push([seconds, durationSeconds]);
    else if (freezes.length > 0) freezes[freezes.length - 1]![1] = seconds;
  }
  const kept: Array<readonly [number, number]> = [];
  let cursor = 0;
  for (const [start, end] of freezes) {
    const cutFrom = start + holdSeconds;
    if (cutFrom >= end) continue;
    if (cutFrom > cursor) kept.push([cursor, cutFrom]);
    cursor = end;
  }
  if (cursor < durationSeconds) kept.push([cursor, durationSeconds]);
  return kept;
};

const decodedSeconds = (ffmpegLog: string) => {
  const [, hours = "0", minutes = "0", seconds = "0"] =
    [...ffmpegLog.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1) ?? [];
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
};

const run = Effect.fn("whatsNewClip.run")(function* (tool: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(ChildProcess.make(tool, args, { stdin: "ignore" }))
    .pipe(Effect.mapError(() => new ClipToolMissingError({ tool })));
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(child.stdout)),
      Stream.mkString(Stream.decodeText(child.stderr)),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) {
    return yield* new ClipCommandFailedError({
      command: `${tool} ${args.join(" ")}`,
      exitCode: Number(exitCode),
      output: stderr,
    });
  }
  return { stdout, stderr };
}, Effect.scoped);

const probeSeconds = Effect.fn("whatsNewClip.probeSeconds")(function* (file: string) {
  const { stdout } = yield* run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    file,
  ]);
  return Number(stdout.trim());
});

export const makeClip = Effect.fn("whatsNewClip.makeClip")(function* (input: {
  readonly recording: string;
  readonly output: Option.Option<string>;
  readonly holdMs: number;
  readonly maxBytes: number;
  readonly maxSeconds: number;
  readonly maxWidth: number;
  readonly posterAt: Option.Option<number>;
  readonly gif: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const recording = path.resolve(input.recording);
  if (!(yield* fs.exists(recording))) {
    return yield* new ClipInputMissingError({ path: recording });
  }
  yield* run("ffmpeg", ["-version"]);
  yield* run("ffprobe", ["-version"]);

  const output = Option.match(input.output, {
    onNone: () => {
      const parsed = path.parse(recording);
      return path.join(parsed.dir, `${parsed.name}.clip.mp4`);
    },
    onSome: (value) => path.resolve(value),
  });
  const base = output.replace(/\.mp4$/i, "");
  const poster = `${base}.webp`;
  const gif = `${base}.gif`;

  const hold = input.holdMs / 1000;
  // Freezes shorter than the hold are left alone, so this only reports pauses worth cutting.
  const { stderr: freezeLog } = yield* run("ffmpeg", [
    "-hide_banner",
    "-i",
    recording,
    "-map",
    "0:v:0",
    "-vf",
    `freezedetect=n=0.003:d=${hold}`,
    "-f",
    "null",
    "-",
  ]);
  // MediaRecorder WebM has no duration header, so take it from the decode's last progress time.
  const sourceSeconds = decodedSeconds(freezeLog);
  const segments = keptSegments(freezeLog, sourceSeconds, hold);
  const select = segments
    .map(([start, end]) => `between(t,${start.toFixed(3)},${end.toFixed(3)})`)
    .join("+");
  yield* run("ffmpeg", [
    "-hide_banner",
    "-y",
    "-i",
    recording,
    "-map",
    "0:v:0",
    "-an",
    "-vf",
    [
      `fps=${FRAME_RATE}`,
      `select='${select || "1"}'`,
      `setpts=N/${FRAME_RATE}/TB`,
      `scale='min(${input.maxWidth},iw)':-2:flags=lanczos`,
    ].join(","),
    "-r",
    String(FRAME_RATE),
    "-c:v",
    "libx264",
    "-preset",
    "slow",
    "-crf",
    "28",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    output,
  ]);

  const clipSeconds = yield* probeSeconds(output);
  const clipBytes = Number((yield* fs.stat(output)).size);
  const posterAt = Option.getOrElse(input.posterAt, () => clipSeconds / 2);
  yield* run("ffmpeg", [
    "-hide_banner",
    "-y",
    "-ss",
    String(Math.min(Math.max(0, posterAt), Math.max(0, clipSeconds - 0.05))),
    "-i",
    output,
    "-frames:v",
    "1",
    "-c:v",
    "libwebp",
    "-quality",
    "85",
    poster,
  ]);
  if (input.gif) {
    yield* run("ffmpeg", [
      "-hide_banner",
      "-y",
      "-i",
      output,
      "-vf",
      `fps=${GIF_FRAME_RATE},scale='min(${GIF_WIDTH},iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
      gif,
    ]);
  }

  yield* Console.log(
    `recording ${recording}  ${sourceSeconds.toFixed(2)} s  ${formatBytes(Number((yield* fs.stat(recording)).size))}`,
  );
  yield* Console.log(`clip      ${output}  ${clipSeconds.toFixed(2)} s  ${formatBytes(clipBytes)}`);
  yield* Console.log(`poster    ${poster}  ${formatBytes(Number((yield* fs.stat(poster)).size))}`);
  if (input.gif) {
    yield* Console.log(`gif       ${gif}  ${formatBytes(Number((yield* fs.stat(gif)).size))}`);
  }
  if (clipBytes > input.maxBytes || clipSeconds > input.maxSeconds) {
    return yield* new ClipOverBudgetError({
      path: output,
      sizeBytes: clipBytes,
      seconds: clipSeconds,
      maxBytes: input.maxBytes,
      maxSeconds: input.maxSeconds,
    });
  }
  return { output, poster, gif: input.gif ? gif : null, clipSeconds, clipBytes };
});

const command = Command.make(
  "whats-new-clip",
  {
    recording: Argument.String("recording").pipe(
      Argument.withDescription("An MP4 or WebM from preview_recording_stop."),
    ),
    output: Flag.String("output").pipe(
      Flag.withDescription("Clip path; defaults to <recording>.clip.mp4. Poster and GIF share it."),
      Flag.optional,
    ),
    holdMs: Flag.Int("hold-ms").pipe(
      Flag.withDescription("How much of each pause to keep before cutting the rest."),
      Flag.withDefault(400),
    ),
    maxBytes: Flag.Int("max-bytes").pipe(
      Flag.withDescription("Fail when the clip is larger than this."),
      Flag.withDefault(1_500_000),
    ),
    maxSeconds: Flag.Finite("max-seconds").pipe(
      Flag.withDescription("Fail when the clip is longer than this."),
      Flag.withDefault(12),
    ),
    maxWidth: Flag.Int("max-width").pipe(
      Flag.withDescription("Downscale wider recordings to this width."),
      Flag.withDefault(1280),
    ),
    posterAt: Flag.Finite("poster-at").pipe(
      Flag.withDescription("Clip time in seconds for the poster frame; defaults to the middle."),
      Flag.optional,
    ),
    gif: Flag.Boolean("gif").pipe(
      Flag.withDescription("Also write a GIF; GitHub PR bodies do not play external MP4."),
      Flag.withDefault(false),
    ),
  },
  makeClip,
).pipe(
  Command.withDescription(
    "Cut dead air from a preview recording and write a 30 fps H.264 clip, a WebP poster, and optionally a GIF.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
