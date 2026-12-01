import { videoMimeType } from "@t3tools/shared/video";

const MATROSKA_MIME_TYPES = new Set(["video/webm", "video/x-matroska", "audio/webm"]);
/** WebM is a Matroska profile; both start with the EBML header magic. */
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];

type FetchMedia = (
  url: string,
  options: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<Pick<Response, "headers" | "body">>;

/**
 * Whether a video is WebM or Matroska, which AVPlayer has no demuxer for. Names often carry no
 * extension (GitHub attachments), so the source's type or its first bytes decide.
 */
export async function isMatroskaVideo(
  input: { readonly uri: string; readonly name: string },
  fetchMedia: FetchMedia,
  signal: AbortSignal,
): Promise<boolean> {
  const named = videoMimeType({ name: input.name, mimeType: "" });
  if (named !== null) return MATROSKA_MIME_TYPES.has(named);
  try {
    const response = await fetchMedia(input.uri, { headers: { Range: "bytes=0-3" }, signal });
    const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (type && MATROSKA_MIME_TYPES.has(type)) {
      void response.body?.cancel().catch(() => undefined);
      return true;
    }
    const reader = response.body?.getReader();
    if (!reader) return false;
    const bytes: number[] = [];
    while (bytes.length < EBML_MAGIC.length) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes.push(...chunk.value.subarray(0, EBML_MAGIC.length - bytes.length));
    }
    void reader.cancel().catch(() => undefined);
    return EBML_MAGIC.every((byte, index) => bytes[index] === byte);
  } catch {
    return false;
  }
}
