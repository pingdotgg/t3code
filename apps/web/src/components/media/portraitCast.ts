import type { CastMovie } from "@t3tools/client-runtime/video-cast";
import {
  BufferTarget,
  Conversion,
  CustomSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
} from "mediabunny";

// Some TVs reject tall H.264 frames even when both tracks play in a landscape MP4.
// Keep the full picture and the original audio. Bound the in-memory output to short clips.
export async function fitPortraitForCast(
  movie: CastMovie,
  signal: AbortSignal,
  progress: (fraction: number) => void,
): Promise<CastMovie> {
  signal.throwIfAborted();
  const source = new CustomSource({
    getSize: () => movie.size,
    prefetchProfile: "network",
    async read(start, end) {
      signal.throwIfAborted();
      const chunk = await movie.read(start, end - start);
      if (chunk.size !== end - start) throw new Error("Incomplete video range");
      return new Uint8Array(await chunk.arrayBuffer());
    },
  });
  using input = new Input({ source, formats: [MP4] });
  const video = await input.getPrimaryVideoTrack();
  if (!video || (await video.getDisplayWidth()) >= (await video.getDisplayHeight())) return movie;
  const duration = await input.getDurationFromMetadata();
  if (!duration || duration <= 0 || duration > 181) return movie;
  const audio = await input.getPrimaryAudioTrack();
  const rate = (await video.computePacketStats(100)).averagePacketRate;
  const target = new BufferTarget();
  const conversion = await Conversion.init({
    input,
    output: new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target }),
    tracks: "primary",
    video: {
      codec: "avc",
      width: 1920,
      height: 1080,
      fit: "contain",
      allowTransformationMetadata: false,
      ...(rate > 30.05 ? { frameRate: 30 } : {}),
      bitrate: 5_000_000,
    },
    audio: { codec: "aac" },
    tags: {},
    showWarnings: false,
  });
  if (
    !conversion.isValid ||
    !conversion.utilizedTracks.includes(video) ||
    (audio && !conversion.utilizedTracks.includes(audio))
  )
    return movie;

  const cancel = () => {
    void conversion.cancel().catch(() => {});
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    progress(0);
    conversion.onProgress = progress;
    await conversion.execute();
    signal.throwIfAborted();
    if (!target.buffer) return movie;
    const bytes = new Uint8Array(target.buffer);
    return {
      ...movie,
      size: bytes.byteLength,
      read: (offset, length) =>
        Promise.resolve(new Blob([bytes.subarray(offset, offset + length)])),
    };
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
