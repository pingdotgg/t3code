import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { TeamRelayAttachment, TeamRelayChatMessage } from "./teamRelayChat.ts";

/**
 * Ping files, links, pins and bookmarks (flag `files`).
 * Files travel over signed streaming HTTP routes up to Blossom's default 100 MiB cap so neither
 * browser nor server holds whole files in memory. Confidential DMs have none of these.
 */
const Pubkey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const GroupId = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,64}$/));
const EventId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
const BookmarkItemId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{8,64}$/));

/** Default relay `BLOSSOM_MAX_BYTES`: 100 MiB. */
export const PING_FILES_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** Largest text/code preview read into the browser at once; bigger files still download in full. */
export const PING_FILES_MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
/** Maximum pinned messages per channel (kind 39010). */
export const PING_PINS_MAX_COUNT = 100;

export const PING_FILES_UPLOAD_ROUTE_PREFIX = "/api/ping-files/upload";
export const PING_FILES_DOWNLOAD_ROUTE_PREFIX = "/api/ping-files/download";

export const PingFileCategory = Schema.Literals([
  "image",
  "pdf",
  "video",
  "audio",
  "code",
  "text",
  "other",
]);
export type PingFileCategory = typeof PingFileCategory.Type;

export const PingFileEntry = Schema.Struct({
  sha256: Sha256,
  name: Schema.String,
  mime: Schema.String,
  size: Schema.Number,
  category: PingFileCategory,
  groupId: GroupId,
  messageId: EventId,
  author: Pubkey,
  createdAt: Schema.Number,
});
export type PingFileEntry = typeof PingFileEntry.Type;

export const PingFilesScannedEdge = Schema.Struct({
  /** Oldest scanned timestamp for this group, or 0 once the group has been fully scanned. */
  before: Schema.Number,
  /** How many messages at `before` were already counted on prior pages. */
  atEdge: Schema.Int,
});
export type PingFilesScannedEdge = typeof PingFilesScannedEdge.Type;

export const PingFilesScannedCursor = Schema.Record(GroupId, PingFilesScannedEdge);
export type PingFilesScannedCursor = typeof PingFilesScannedCursor.Type;

export const PingFilesListInput = Schema.Struct({
  /** Omit to browse across every readable channel and standard DM. */
  groupId: Schema.optionalKey(GroupId),
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  category: Schema.optionalKey(PingFileCategory),
  author: Schema.optionalKey(Pubkey),
  /** Unix seconds (inclusive): scan messages at or older than this timestamp to load older pages. */
  before: Schema.optionalKey(Schema.Number),
  /** Optional cursor from the previous page so `scannedMessages` counts each message once. */
  scannedCursor: Schema.optionalKey(PingFilesScannedCursor),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type PingFilesListInput = typeof PingFilesListInput.Type;

export const PingFilesListResult = Schema.Struct({
  files: Schema.Array(PingFileEntry),
  hasMore: Schema.Boolean,
  /** Pass as `before` to scan the next older window of messages. */
  nextBefore: Schema.optionalKey(Schema.Number),
  /** Number of newly scanned messages in this page, so partial scans explain what was searched. */
  scannedMessages: Schema.optionalKey(Schema.Int),
  scannedCursor: Schema.optionalKey(PingFilesScannedCursor),
});
export type PingFilesListResult = typeof PingFilesListResult.Type;

export const PingLinkEntry = Schema.Struct({
  url: Schema.String,
  host: Schema.String,
  label: Schema.optionalKey(Schema.String),
  groupId: GroupId,
  messageId: EventId,
  author: Pubkey,
  createdAt: Schema.Number,
  excerpt: Schema.String,
});
export type PingLinkEntry = typeof PingLinkEntry.Type;

export const PingLinksListInput = Schema.Struct({
  groupId: GroupId,
  query: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  /** Unix seconds (inclusive): scan messages at or older than this timestamp to load older pages. */
  before: Schema.optionalKey(Schema.Number),
  scannedCursor: Schema.optionalKey(PingFilesScannedCursor),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});
export type PingLinksListInput = typeof PingLinksListInput.Type;

export const PingLinksListResult = Schema.Struct({
  links: Schema.Array(PingLinkEntry),
  hasMore: Schema.Boolean,
  nextBefore: Schema.optionalKey(Schema.Number),
  scannedMessages: Schema.optionalKey(Schema.Int),
  scannedCursor: Schema.optionalKey(PingFilesScannedCursor),
});
export type PingLinksListResult = typeof PingLinksListResult.Type;

export const PingPinsListInput = Schema.Struct({
  groupId: GroupId,
});
export type PingPinsListInput = typeof PingPinsListInput.Type;

export const PingPinsListResult = Schema.Struct({
  groupId: GroupId,
  /** Loaded pinned message ids, newest pin first. Purged or missing ids are hidden. */
  pins: Schema.Array(EventId),
  messages: Schema.Array(TeamRelayChatMessage),
});
export type PingPinsListResult = typeof PingPinsListResult.Type;

export const PingPinsSetInput = Schema.Struct({
  groupId: GroupId,
  eventId: EventId,
  pinned: Schema.Boolean,
});
export type PingPinsSetInput = typeof PingPinsSetInput.Type;

export const PingPinsSetResult = Schema.Struct({
  groupId: GroupId,
  pins: Schema.Array(EventId),
});
export type PingPinsSetResult = typeof PingPinsSetResult.Type;

export const PingBookmarkFolder = Schema.Struct({
  id: BookmarkItemId,
  name: Schema.String,
  emoji: Schema.optionalKey(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  author: Pubkey,
  eventId: EventId,
});
export type PingBookmarkFolder = typeof PingBookmarkFolder.Type;

export const PingBookmark = Schema.Struct({
  id: BookmarkItemId,
  url: Schema.String,
  title: Schema.String,
  emoji: Schema.optionalKey(Schema.String),
  folderId: Schema.optionalKey(BookmarkItemId),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  author: Pubkey,
  eventId: EventId,
});
export type PingBookmark = typeof PingBookmark.Type;

export const PingBookmarksListInput = Schema.Struct({
  groupId: GroupId,
});
export type PingBookmarksListInput = typeof PingBookmarksListInput.Type;

export const PingBookmarksListResult = Schema.Struct({
  groupId: GroupId,
  bookmarks: Schema.Array(PingBookmark),
  folders: Schema.Array(PingBookmarkFolder),
});
export type PingBookmarksListResult = typeof PingBookmarksListResult.Type;

export const PingBookmarkAction = Schema.Union([
  Schema.TaggedStruct("upsertBookmark", {
    groupId: GroupId,
    /** Omit to create a new bookmark; supply an existing id to update it. */
    id: Schema.optionalKey(BookmarkItemId),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
    title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
    emoji: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
    folderId: Schema.optionalKey(Schema.NullOr(BookmarkItemId)),
  }),
  Schema.TaggedStruct("removeBookmark", {
    groupId: GroupId,
    id: BookmarkItemId,
  }),
  Schema.TaggedStruct("upsertFolder", {
    groupId: GroupId,
    /** Omit to create a new folder; supply an existing id to rename it. */
    id: Schema.optionalKey(BookmarkItemId),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
    emoji: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(16))),
  }),
  Schema.TaggedStruct("removeFolder", {
    groupId: GroupId,
    id: BookmarkItemId,
  }),
]);
export type PingBookmarkAction = typeof PingBookmarkAction.Type;

export const PingBookmarkActionResult = Schema.Struct({
  groupId: GroupId,
  eventId: EventId,
  bookmarks: Schema.Array(PingBookmark),
  folders: Schema.Array(PingBookmarkFolder),
});
export type PingBookmarkActionResult = typeof PingBookmarkActionResult.Type;

export const PingFileUploadUrlInput = Schema.Struct({
  groupId: GroupId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mime: Schema.String.check(Schema.isMaxLength(128)),
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PING_FILES_MAX_UPLOAD_BYTES })),
});
export type PingFileUploadUrlInput = typeof PingFileUploadUrlInput.Type;

export const PingFileUploadUrlResult = Schema.Struct({
  relativeUrl: Schema.String,
  expiresAt: Schema.Number,
  maxBytes: Schema.Int,
});
export type PingFileUploadUrlResult = typeof PingFileUploadUrlResult.Type;

export const PingFileDownloadUrlInput = Schema.Struct({
  sha256: Sha256,
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(255))),
  mime: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  /** When true, serves with Content-Disposition: attachment. */
  download: Schema.optionalKey(Schema.Boolean),
  /** Bounds the bytes streamed, for text/code previews of large files. */
  maxBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: PING_FILES_MAX_TEXT_PREVIEW_BYTES })),
  ),
});
export type PingFileDownloadUrlInput = typeof PingFileDownloadUrlInput.Type;

export const PingFileDownloadUrlResult = Schema.Struct({
  relativeUrl: Schema.String,
  expiresAt: Schema.Number,
});
export type PingFileDownloadUrlResult = typeof PingFileDownloadUrlResult.Type;

export const PingFileShareInput = Schema.Struct({
  sourceGroupId: GroupId,
  destinationGroupId: GroupId,
  attachment: TeamRelayAttachment,
  comment: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
});
export type PingFileShareInput = typeof PingFileShareInput.Type;

export const PingFileShareResult = Schema.Struct({
  groupId: GroupId,
  eventId: EventId,
});
export type PingFileShareResult = typeof PingFileShareResult.Type;

// Small derived helpers shared between server and clients.

const RASTER_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const VIDEO_MIMES = new Set([
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "video/x-m4v",
]);
const AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
  "audio/flac",
  "audio/aac",
  "audio/opus",
]);
const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "jsonc",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "kts",
  "swift",
  "c",
  "h",
  "cc",
  "cpp",
  "cxx",
  "hpp",
  "cs",
  "php",
  "sh",
  "bash",
  "zsh",
  "fish",
  "ps1",
  "sql",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "htm",
  "xml",
  "svg",
  "yaml",
  "yml",
  "toml",
  "ini",
  "conf",
  "env",
  "dockerfile",
  "makefile",
  "gradle",
  "nix",
  "zig",
  "lua",
  "r",
  "dart",
  "ex",
  "exs",
  "erl",
  "clj",
  "scala",
  "graphql",
  "gql",
  "proto",
  "diff",
  "patch",
  "vue",
  "svelte",
]);
const TEXT_EXTENSIONS = new Set(["txt", "md", "markdown", "mdx", "csv", "tsv", "log", "rtf"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "ogv", "mov", "m4v"]);
const AUDIO_EXTENSIONS = new Set(["mp3", "m4a", "ogg", "oga", "wav", "flac", "aac", "opus"]);
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const CODE_MIMES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/xml",
  "application/xhtml+xml",
  "application/x-sh",
  "application/sql",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "image/svg+xml",
  "text/html",
  "text/xml",
  "text/css",
  "text/javascript",
  "text/typescript",
  "text/x-python",
  "text/x-shellscript",
  "text/x-diff",
]);

const extensionOf = (name: string): string => {
  const base = name.split(/[\\/]/).at(-1) ?? name;
  const lower = base.toLowerCase();
  if (lower === "dockerfile" || lower === "makefile") return lower;
  const dot = lower.lastIndexOf(".");
  return dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : "";
};

/**
 * Classifies a Ping attachment for filtering and safe preview dispatch.
 * HTML, SVG and XML classify as `code` so they never render as active documents or images.
 */
export function classifyPingFile(
  attachment: Pick<TeamRelayAttachment, "name" | "mime">,
): PingFileCategory {
  const mime = attachment.mime.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const ext = extensionOf(attachment.name);
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (CODE_MIMES.has(mime) || CODE_EXTENSIONS.has(ext)) return "code";
  if (RASTER_IMAGE_MIMES.has(mime) || IMAGE_EXTENSIONS.has(ext)) return "image";
  if (VIDEO_MIMES.has(mime) || VIDEO_EXTENSIONS.has(ext)) return "video";
  if (AUDIO_MIMES.has(mime) || AUDIO_EXTENSIONS.has(ext)) return "audio";
  if (mime.startsWith("text/") || TEXT_EXTENSIONS.has(ext)) return "text";
  return "other";
}

/** Strict http(s) URL check for bookmarks and extracted links; rejects javascript:, data:, etc. */
export function parseSafeHttpUrl(raw: string): URL | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return null;
  const parsed = URL.parse(trimmed);
  if (!parsed) return null;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  return parsed;
}

export interface ExtractedPingLink {
  readonly url: string;
  readonly host: string;
  readonly label?: string;
}

const TRAILING_PUNCTUATION = /[.,;:!?'"]+$/;

function trimUrlPunctuation(raw: string): string {
  let candidate = raw;
  for (;;) {
    const stripped = candidate.replace(TRAILING_PUNCTUATION, "");
    if (stripped !== candidate) {
      candidate = stripped;
      continue;
    }
    if (candidate.endsWith(")")) {
      const opens = (candidate.match(/\(/g) ?? []).length;
      const closes = (candidate.match(/\)/g) ?? []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    if (candidate.endsWith("]")) {
      const opens = (candidate.match(/\[/g) ?? []).length;
      const closes = (candidate.match(/\]/g) ?? []).length;
      if (closes > opens) {
        candidate = candidate.slice(0, -1);
        continue;
      }
    }
    if (candidate.endsWith(">")) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    break;
  }
  return candidate;
}

/** Extracts http(s) URLs from message text (Markdown `[label](url)` and bare links), deduplicated. */
export function extractPingLinks(text: string): ReadonlyArray<ExtractedPingLink> {
  if (!text.includes("http://") && !text.includes("https://")) return [];
  const found = new Map<string, ExtractedPingLink>();
  const record = (rawUrl: string, label?: string) => {
    const cleaned = trimUrlPunctuation(rawUrl);
    const parsed = parseSafeHttpUrl(cleaned);
    if (!parsed) return;
    const href = parsed.href;
    const existing = found.get(href);
    const cleanLabel = label?.trim();
    if (!existing || (!existing.label && cleanLabel)) {
      found.set(href, {
        url: href,
        host: parsed.hostname.replace(/^www\./i, ""),
        ...(cleanLabel ? { label: cleanLabel.slice(0, 140) } : {}),
      });
    }
  };

  const markdownLink =
    /\[([^\]\n]{1,140})\]\((https?:\/\/[^\s<>)]+(?:\([^\s<>)]*\)[^\s<>)]*)*)\)/gi;
  for (const match of text.matchAll(markdownLink)) record(match[2]!, match[1]);

  const bareLink = /https?:\/\/[^\s<>`"'[\]]+/gi;
  for (const match of text.matchAll(bareLink)) record(match[0]);

  return [...found.values()];
}
