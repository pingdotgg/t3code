import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

/** Documents, pages, decks and images an agent hands over. T4 keeps its own copy of every version. */
export const ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;
/** Text a client may save over the socket. Larger files stay view and download only. */
export const ARTIFACT_EDIT_MAX_CHARS = 2_000_000;
export const ARTIFACT_TITLE_MAX_CHARS = 120;
const ARTIFACT_NOTE_MAX_CHARS = 200;
export const ARTIFACT_LIST_MAX = 100;

export const ArtifactId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("ArtifactId"),
);
export type ArtifactId = typeof ArtifactId.Type;

export const ArtifactTitle = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ARTIFACT_TITLE_MAX_CHARS),
);
export const ArtifactNote = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ARTIFACT_NOTE_MAX_CHARS),
);

export const ArtifactVersion = Schema.Struct({
  version: PositiveInt,
  /** The stored bytes. Every client already opens attachments, so any of them can show a version. */
  attachmentId: TrimmedNonEmptyString,
  fileName: TrimmedNonEmptyString,
  mimeType: TrimmedNonEmptyString,
  sizeBytes: NonNegativeInt,
  author: Schema.Literals(["agent", "user"]),
  /** What changed, in the author's words. */
  note: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
});
export type ArtifactVersion = typeof ArtifactVersion.Type;

/** How long a share link works. Renewing it starts this over. */
export const ARTIFACT_SHARE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The artifact's one public link. It opens the version it was made for, never a newer one by
 * itself. The link is a credential, so it is not in here: only `artifacts.share` and
 * `artifacts.shareLink` return it.
 */
export const ArtifactShare = Schema.Struct({
  version: PositiveInt,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
});
export type ArtifactShare = typeof ArtifactShare.Type;

export const ArtifactSummary = Schema.Struct({
  id: ArtifactId,
  title: ArtifactTitle,
  /** Where it was made. The thread or project can be gone; the artifact outlives both. */
  threadId: Schema.NullOr(ThreadId),
  projectId: Schema.NullOr(ProjectId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  latest: ArtifactVersion,
  /** An expired link is still here. Null without one, absent where a machine cannot share yet. */
  share: Schema.optionalKey(Schema.NullOr(ArtifactShare)),
});
export type ArtifactSummary = typeof ArtifactSummary.Type;

export const Artifact = Schema.Struct({
  ...ArtifactSummary.fields,
  /** Newest first, starting with `latest`. */
  versions: Schema.Array(ArtifactVersion),
});
export type Artifact = typeof Artifact.Type;

export const ArtifactListInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  /** Matches titles and file names. */
  query: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  /** `nextCursor` of the previous page. */
  cursor: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(200))),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: ARTIFACT_LIST_MAX })),
  ),
});
export type ArtifactListInput = typeof ArtifactListInput.Type;

export const ArtifactList = Schema.Struct({
  /** Most recently changed first. */
  artifacts: Schema.Array(ArtifactSummary),
  nextCursor: Schema.NullOr(Schema.String),
});
export type ArtifactList = typeof ArtifactList.Type;

export const ArtifactInput = Schema.Struct({ artifactId: ArtifactId });
export type ArtifactInput = typeof ArtifactInput.Type;

export const ArtifactSaveInput = Schema.Struct({
  artifactId: ArtifactId,
  /** The stored file the edit started from. A newer one makes the save fail instead of hiding it. */
  baseAttachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  /**
   * One round of editing. Its saves update a single version, so typing does not fill the history.
   * An agent that reads that version ends the round, and the next save adds a version.
   */
  editId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(64))),
  /** Pass one: the new text, or the id of an uploaded attachment for formats that are not text. */
  content: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(ARTIFACT_EDIT_MAX_CHARS))),
  uploadId: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
});
export type ArtifactSaveInput = typeof ArtifactSaveInput.Type;

export const ArtifactRestoreInput = Schema.Struct({
  artifactId: ArtifactId,
  version: PositiveInt,
});
export type ArtifactRestoreInput = typeof ArtifactRestoreInput.Type;

export const ArtifactRenameInput = Schema.Struct({ artifactId: ArtifactId, title: ArtifactTitle });
export type ArtifactRenameInput = typeof ArtifactRenameInput.Type;

/** Keeps a file a thread wrote but never published. */
export const ArtifactKeepInput = Schema.Struct({
  threadId: ThreadId,
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type ArtifactKeepInput = typeof ArtifactKeepInput.Type;

export const ArtifactRemoveResult = Schema.Struct({ removed: Schema.Boolean });
export type ArtifactRemoveResult = typeof ArtifactRemoveResult.Type;

export const ArtifactShareResult = Schema.Struct({ url: TrimmedNonEmptyString });
export type ArtifactShareResult = typeof ArtifactShareResult.Type;

export const ArtifactShareLink = Schema.Struct({
  /** Null when there is no link that works right now. */
  url: Schema.NullOr(TrimmedNonEmptyString),
});
export type ArtifactShareLink = typeof ArtifactShareLink.Type;

/** Sent once per change, never replayed: a client that connects later reads the list instead. */
export const ArtifactChange = Schema.Struct({
  artifactId: ArtifactId,
  threadId: Schema.NullOr(ThreadId),
  kind: Schema.Literals(["published", "edited", "removed"]),
});
export type ArtifactChange = typeof ArtifactChange.Type;

export const ArtifactFailure = Schema.Literals([
  "not_found",
  "conflict",
  "invalid",
  "storage",
  /** Sharing needs the public address T3 Connect gives this machine. */
  "sharing_unavailable",
]);
export type ArtifactFailure = typeof ArtifactFailure.Type;

export class ArtifactError extends Schema.TaggedError<ArtifactError>()("ArtifactError", {
  reason: ArtifactFailure,
  message: Schema.String,
  /** On a conflict, the version that got there first. */
  newest: Schema.optionalKey(ArtifactVersion),
}) {}
