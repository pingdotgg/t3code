import { GENERIC_MIME_TYPES } from "./image.ts";

const VIDEO_MIME_TYPE_BY_EXTENSION = new Map([
  ["3gp", "video/3gpp"],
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

const VIDEO_EXTENSION_BY_MIME_TYPE = new Map(
  [...VIDEO_MIME_TYPE_BY_EXTENSION.entries()].map(([ext, mime]) => [mime, ext] as const),
);
VIDEO_EXTENSION_BY_MIME_TYPE.set("video/x-m4v", "m4v");

export const VIDEO_FILE_EXTENSIONS = Object.freeze([...VIDEO_MIME_TYPE_BY_EXTENSION.keys()]);

export function videoFileExtension(mimeType: string): string | null {
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return VIDEO_EXTENSION_BY_MIME_TYPE.get(base) ?? null;
}

export function videoMimeType(attachment: {
  readonly name: string;
  readonly mimeType: string;
}): string | null {
  const mimeType = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mimeType.startsWith("video/") && !GENERIC_MIME_TYPES.has(mimeType)) return mimeType;
  if (mimeType !== "" && !GENERIC_MIME_TYPES.has(mimeType)) return null;
  const dotIndex = attachment.name.lastIndexOf(".");
  return dotIndex < 0
    ? null
    : (VIDEO_MIME_TYPE_BY_EXTENSION.get(attachment.name.slice(dotIndex + 1).toLowerCase()) ?? null);
}
