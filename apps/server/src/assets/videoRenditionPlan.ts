import * as Schema from "effect/Schema";

/** AV1 needs about half the data. H.264 is for clients that cannot say they play it. */
export const VideoRenditionFormat = Schema.Literals(["av1", "h264"]);
export type VideoRenditionFormat = typeof VideoRenditionFormat.Type;

/** Part of every cached copy's name: change it with the settings below so old copies are remade. */
export const VIDEO_RENDITION_PROFILE = "1080p30-v1";

const MAX_EDGE_PIXELS = 1920;
const MAX_FRAME_RATE = 30;
/** Loads quickly as it is, so a copy would only cost CPU. */
export const MIN_SOURCE_BYTES = 1024 ** 2;
const MIN_SOURCE_BITS_PER_SECOND = 1_000_000;
const MAX_DURATION_SECONDS = 30 * 60;
/** Tone mapping needs filters many ffmpeg builds lack; without it these play washed out. */
const HDR_TRANSFERS = new Set(["smpte2084", "arib-std-b67"]);

/** `ffprobe -of json` prints its numbers as strings. */
export const VideoProbeJson = Schema.fromJsonString(
  Schema.Struct({
    format: Schema.Struct({
      duration: Schema.optional(Schema.NumberFromString),
      size: Schema.optional(Schema.NumberFromString),
    }),
    streams: Schema.Array(
      Schema.Struct({
        codec_type: Schema.optional(Schema.String),
        avg_frame_rate: Schema.optional(Schema.String),
        color_transfer: Schema.optional(Schema.String),
      }),
    ),
  }),
);
export type VideoProbe = typeof VideoProbeJson.Type;

const frameRate = (value: string | undefined): number => {
  const [frames, seconds] = (value ?? "").split("/").map(Number);
  return frames && seconds ? frames / seconds : 0;
};

type FfmpegOptions = ReadonlyArray<readonly [name: string, value: string]>;

// Constant quality keeps screen recordings tiny; the cap holds for busy footage. A seek downloads
// from the keyframe before it, so those stay close together.
const h264Options: FfmpegOptions = [
  ["-c:v", "libx264"],
  ["-preset", "veryfast"],
  ["-crf", "26"],
  ["-maxrate", "3500k"],
  ["-bufsize", "7000k"],
  ["-force_key_frames", "expr:gte(t,n_forced*2)"],
  ["-c:a", "aac"],
  ["-b:a", "128k"],
];

const av1Options = (framesPerSecond: number): FfmpegOptions => [
  ["-c:v", "libsvtav1"],
  // Takes about as long as the H.264 settings above.
  ["-preset", "10"],
  ["-crf", "48"],
  ["-maxrate", "2000k"],
  ["-bufsize", "4000k"],
  // This encoder cannot place keyframes by time.
  ["-g", String(Math.max(1, Math.round(framesPerSecond * 5)))],
  // Holds memory down on hosts with many cores. ffmpeg 4 lacks this option and would silently
  // ignore `-crf`; here it fails instead.
  ["-svtav1-params", "lp=2"],
  ["-c:a", "libopus"],
  ["-b:a", "96k"],
];

/**
 * The ffmpeg output options for a video's smaller copy, best first: the next is for a host whose
 * ffmpeg cannot do the one before. Empty when the video should play as it is.
 */
export function planVideoRendition(
  probe: VideoProbe,
  format: VideoRenditionFormat,
): ReadonlyArray<ReadonlyArray<string>> {
  const video = probe.streams.find((stream) => stream.codec_type === "video");
  const { duration, size } = probe.format;
  if (
    video === undefined ||
    !duration ||
    !size ||
    duration > MAX_DURATION_SECONDS ||
    size < MIN_SOURCE_BYTES ||
    (size * 8) / duration < MIN_SOURCE_BITS_PER_SECOND ||
    HDR_TRANSFERS.has(video.color_transfer ?? "")
  ) {
    return [];
  }
  const sourceFrameRate = frameRate(video.avg_frame_rate) || MAX_FRAME_RATE;
  const filters = [
    // Screen recordings vary their frame rate; only a source above the cap is resampled.
    ...(sourceFrameRate > MAX_FRAME_RATE + 1 ? [`fps=${MAX_FRAME_RATE}`] : []),
    `scale=w='min(iw,${MAX_EDGE_PIXELS})':h='min(ih,${MAX_EDGE_PIXELS})':force_original_aspect_ratio=decrease:force_divisible_by=2`,
    "format=yuv420p",
  ].join(",");
  const withFormat = (options: FfmpegOptions) =>
    [
      ["-map", "0:v:0"],
      ["-map", "0:a:0?"],
      ["-vf", filters],
      ...options,
      ["-ac", "2"],
      // The index goes first, so playback starts without a trip to the end of the file.
      ["-movflags", "+faststart"],
      ["-f", "mp4"],
    ].flat();
  return [
    ...(format === "av1"
      ? [withFormat(av1Options(Math.min(sourceFrameRate, MAX_FRAME_RATE)))]
      : []),
    withFormat(h264Options),
  ];
}
