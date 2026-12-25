import { GENERIC_MIME_TYPES } from "./image.ts";

const VIDEO_MIME_TYPE_BY_EXTENSION = new Map([
  ["avi", "video/x-msvideo"],
  ["m2t", "video/mp2t"],
  ["m2ts", "video/mp2t"],
  ["m4v", "video/mp4"],
  ["mkv", "video/x-matroska"],
  ["mov", "video/quicktime"],
  ["mp4", "video/mp4"],
  ["ogv", "video/ogg"],
  ["webm", "video/webm"],
]);

/** Added to a video's playback URL so the browser's own Download item saves the original file. */
export const VIDEO_SAVE_ORIGINAL_PARAM = "t3-save-original";

export const VIDEO_FILE_EXTENSIONS = Object.freeze([...VIDEO_MIME_TYPE_BY_EXTENSION.keys()]);

// ASX playlists are XML text; Windows labels them video/x-ms-asf, video/x-ms-wvx, video/x-ms-wmx or audio/x-ms-wax.
export const isAsxPlaylistName = (name: string) => /\.(?:asx|wax|wvx|wmx)$/i.test(name);

// Windows labels go.mod as MPEG video and Linux labels it as tracker audio.
export const isGoModuleFile = (name: string, mime: string) =>
  (mime === "video/mpeg" || mime === "audio/x-mod") && /(?:^|[\\/])go\.mod$/i.test(name);

export function videoMimeType(attachment: {
  readonly name: string;
  readonly mimeType: string;
}): string | null {
  if (isAsxPlaylistName(attachment.name)) return null;
  const mimeType = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (isGoModuleFile(attachment.name, mimeType)) return null;
  if (mimeType.startsWith("video/") && !GENERIC_MIME_TYPES.has(mimeType)) return mimeType;
  if (mimeType !== "" && !GENERIC_MIME_TYPES.has(mimeType)) return null;
  const dotIndex = attachment.name.lastIndexOf(".");
  return dotIndex < 0
    ? null
    : (VIDEO_MIME_TYPE_BY_EXTENSION.get(attachment.name.slice(dotIndex + 1).toLowerCase()) ?? null);
}
