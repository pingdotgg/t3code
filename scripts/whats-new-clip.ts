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
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const FRAME_RATE = 30;
const GIF_FRAME_RATE = 15;
const GIF_WIDTH = 800;

export class ClipToolMissingError extends Schema.TaggedError<ClipToolMissingError>()(
  "ClipToolMissingError",
  { tool: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `${this.tool} was not found on PATH. Install ffmpeg, which includes ffprobe, and retry.`;
  }
}

export class ClipCommandFailedError extends Schema.TaggedError<ClipCommandFailedError>()(
  "ClipCommandFailedError",
  { tool: Schema.String, exitCode: Schema.Int, outputTail: Schema.String },
) {
  override get message(): string {
    return `${this.tool} exited with code ${this.exitCode}.\n${this.outputTail}`;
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

// A UI recording changes a few percent of the frame at most. At this analysis width a row swap
// scores about 0.003, a hover highlight about 0.0004, and a one-second timer tick about 0.0001.
// Whole-frame freeze detection treats all three as frozen, so activity is read from per-frame
// scene scores instead.
const ANALYSIS_WIDTH = 640;
const ACTIVITY_SCORE = 0.0003;
// The cursor glides for 300 ms before the change it causes, and those frames score below the
// threshold, so each change keeps a little more than that before it.
const LEAD_SECONDS = 0.35;

/** Per-frame `[seconds, score]` pairs from `select='gte(scene,0)',metadata=print` output. */
const sceneScores = (log: string): ReadonlyArray<readonly [number, number]> => {
  const scores: Array<readonly [number, number]> = [];
  let seconds = 0;
  for (const line of log.split("\n")) {
    const time = /pts_time:([\d.]+)/.exec(line);
    if (time) seconds = Number(time[1]);
    const score = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (score) scores.push([seconds, Number(score[1])]);
  }
  return scores;
};

/**
 * Spans to keep: each visible change with the cursor glide before it and `holdSeconds` after it,
 * so a pause still reads as one and the rest of the dead air is cut. A recording with no
 * detectable change is kept whole.
 */
export const keptSegments = (
  scores: ReadonlyArray<readonly [number, number]>,
  holdSeconds: number,
): ReadonlyArray<readonly [number, number]> => {
  const kept: Array<[number, number]> = [];
  for (const [seconds, score] of scores) {
    if (score < ACTIVITY_SCORE) continue;
    const start = Math.max(0, seconds - LEAD_SECONDS);
    const end = seconds + holdSeconds;
    const last = kept.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else kept.push([start, end]);
  }
  return kept;
};

const run = Effect.fn("whatsNewClip.run")(function* (tool: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(ChildProcess.make(tool, args, { stdin: "ignore" }))
    .pipe(Effect.mapError((cause) => new ClipToolMissingError({ tool, cause })));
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
      tool,
      exitCode: Number(exitCode),
      outputTail: stderr.trim().split("\n").slice(-12).join("\n").slice(-2000),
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
  yield* fs.makeDirectory(path.dirname(output), { recursive: true });
  const base = output.replace(/\.mp4$/i, "");
  const poster = `${base}.webp`;
  const gif = `${base}.gif`;

  const hold = input.holdMs / 1000;
  // Recordings are variable frame rate; both passes resample to the output rate first so the
  // times found here are the times cut there.
  const { stdout: scoreLog } = yield* run("ffmpeg", [
    "-hide_banner",
    "-v",
    "error",
    "-i",
    recording,
    "-map",
    "0:v:0",
    "-an",
    "-vf",
    `fps=${FRAME_RATE},scale=${ANALYSIS_WIDTH}:-2,select='gte(scene,0)',metadata=print:file=-`,
    "-f",
    "null",
    "-",
  ]);
  const scores = sceneScores(scoreLog);
  // MediaRecorder WebM has no duration header, so take it from the last decoded frame.
  const sourceSeconds = (scores.at(-1)?.[0] ?? 0) + 1 / FRAME_RATE;
  const segments = keptSegments(scores, hold);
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
      `scale='trunc(min(${input.maxWidth},iw)/2)*2':-2:flags=lanczos`,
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
