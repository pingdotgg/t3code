import {
  ALL_FORMATS,
  BlobSource,
  Conversion,
  CustomSource,
  Input,
  Output,
  StreamTarget,
  WebMOutputFormat,
} from "mediabunny";
import type { Clip } from "./roomRender";
import { readVideoRange, type RangeRequest } from "./videoRange";

export async function renderClip(
  file: File | RangeRequest,
  target: FileSystemFileHandle,
  clip: Clip,
  signal: AbortSignal,
  progress: (value: number) => void,
) {
  signal.throwIfAborted();
  const source =
    typeof file === "function"
      ? new CustomSource({
          getSize: () => clip.size,
          prefetchProfile: "network",
          read(start, end) {
            let position = start;
            return new ReadableStream<Uint8Array>({
              async pull(stream) {
                signal.throwIfAborted();
                const length = Math.min(262144, end - position);
                const bytes = await readVideoRange(file, clip, position, length);
                signal.throwIfAborted();
                stream.enqueue(new Uint8Array(bytes));
                position += length;
                if (position >= end) stream.close();
              },
            });
          },
        })
      : new BlobSource(file);
  const input = new Input({ formats: ALL_FORMATS, source });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (
      !track ||
      clip.end >
        ((await input.getDurationFromMetadata([track])) ?? (await input.computeDuration([track]))) +
          0.1
    )
      throw new Error("Invalid selection");
    signal.throwIfAborted();
    const writer = await target.createWritable();
    try {
      const output = new Output({
        format: new WebMOutputFormat(),
        target: new StreamTarget(
          new WritableStream({
            write(chunk) {
              signal.throwIfAborted();
              return writer.write({
                type: "write",
                position: chunk.position,
                data: new Uint8Array(chunk.data),
              });
            },
          }),
        ),
      });
      const conversion = await Conversion.init({
        input,
        output,
        tracks: "primary",
        tags: {},
        showWarnings: false,
        trim: { start: clip.start, end: clip.end },
        video: {
          width: clip.format === "16:9" ? 1280 : 720,
          height: clip.format === "9:16" ? 1280 : 720,
          fit: "cover",
          codec: "vp9",
          forceTranscode: true,
          bitrate: 3500000,
        },
        audio: clip.mute ? { discard: true } : { codec: "opus", forceTranscode: true },
      });
      if (
        !conversion.isValid ||
        conversion.discardedTracks.some((x) => x.reason !== "discarded_by_user")
      )
        throw new Error("Unsupported media");
      signal.throwIfAborted();
      const cancel = () => void conversion.cancel().catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      conversion.onProgress = (value) => progress(Math.min(99, Math.floor(value * 100)));
      try {
        await conversion.execute();
      } finally {
        signal.removeEventListener("abort", cancel);
      }
      signal.throwIfAborted();
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => undefined);
      throw error;
    }
  } finally {
    input.dispose();
  }
}
