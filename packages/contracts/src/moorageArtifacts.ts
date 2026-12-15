import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";
import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_FILE_BYTES } from "./chatAttachment.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/** Uploads kept as artifacts share the usual attachment cap, whichever route carried them. */
export const MOORAGE_ARTIFACT_MAX_UPLOAD_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;
export const MOORAGE_ARTIFACTS_PAGE_LIMIT = 200;
const MOORAGE_ARTIFACT_WORDS_MAX_LENGTH = 20_000;
export const MOORAGE_NOTE_MAX_LENGTH = 1_000_000;

export const MOORAGE_ARTIFACTS_WS_METHODS = {
  moorageArtifactsList: "moorage.artifacts.list",
  moorageArtifactsGet: "moorage.artifacts.get",
  moorageArtifactsSubscribe: "moorage.artifacts.subscribe",
  moorageArtifactsAddFile: "moorage.artifacts.addFile",
  moorageArtifactsAddNote: "moorage.artifacts.addNote",
  moorageArtifactsAddNotePicture: "moorage.artifacts.addNotePicture",
  moorageArtifactsUpdate: "moorage.artifacts.update",
  moorageArtifactsRemove: "moorage.artifacts.remove",
  moorageArtifactsBringBack: "moorage.artifacts.bringBack",
  moorageArtifactsEmptyBin: "moorage.artifacts.emptyBin",
  moorageArtifactsAddComment: "moorage.artifacts.addComment",
  moorageArtifactsResolveComment: "moorage.artifacts.resolveComment",
  moorageArtifactsShare: "moorage.artifacts.share",
  moorageArtifactsStopSharing: "moorage.artifacts.stopSharing",
} as const;

export const MOORAGE_ARTIFACT_COMMENT_MAX_LENGTH = 4_000;
/**
 * Opens one shared artifact without signing in: `<route>/<token>`. The token names a share and
 * carries its signature, so nothing that can open it is stored.
 */
export const MOORAGE_ARTIFACT_SHARE_ROUTE = "/api/moorage/shared";

export const MoorageArtifactKind = Schema.Literals([
  "page",
  "website",
  "picture",
  "video",
  "document",
  "data",
  "snap",
  "note",
]);
export type MoorageArtifactKind = typeof MoorageArtifactKind.Type;

/** One sequence for the whole server; a removed number is never given again. */
export const MoorageArtifactNumber = PositiveInt;

/** Names one picture inside a note, as its `picture` node's `attrs.key` does. */
export const MoorageNotePictureKey = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

const ArtifactTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(255));
const ArtifactFileName = TrimmedNonEmptyString.check(Schema.isMaxLength(255));
const ArtifactMimeType = TrimmedNonEmptyString.check(Schema.isMaxLength(100));
const RepositoryKey = TrimmedNonEmptyString.check(Schema.isMaxLength(512));

export const MoorageArtifactMaker = Schema.Union([
  Schema.Struct({ type: Schema.Literal("person") }),
  Schema.Struct({
    type: Schema.Literal("agent"),
    /** Null for an outside MCP client, which runs on no provider of this environment. */
    providerInstanceId: Schema.NullOr(ProviderInstanceId),
  }),
]);
export type MoorageArtifactMaker = typeof MoorageArtifactMaker.Type;

export const MoorageArtifactFile = Schema.Struct({
  name: ArtifactFileName,
  mimeType: ArtifactMimeType,
  sizeBytes: NonNegativeInt,
});
export type MoorageArtifactFile = typeof MoorageArtifactFile.Type;

/** A Snap someone marked fixed. Reopening it takes this away. */
export const MoorageSnapFixed = Schema.Struct({
  at: IsoDateTime,
  /** What fixed it, such as a commit or a change; empty when nobody said. */
  what: Schema.String,
});
export type MoorageSnapFixed = typeof MoorageSnapFixed.Type;

export const MOORAGE_SNAP_FIXED_MAX_LENGTH = 2_000;
const SnapFixedWords = Schema.String.check(Schema.isMaxLength(MOORAGE_SNAP_FIXED_MAX_LENGTH));

export const MoorageArtifactThread = Schema.Struct({
  id: ThreadId,
  /** The last name this server knew; null when the thread was gone before it was read. */
  title: Schema.NullOr(Schema.String),
  /** False once the thread was deleted. Its artifacts stay. */
  exists: Schema.Boolean,
});
export type MoorageArtifactThread = typeof MoorageArtifactThread.Type;

const MoorageArtifactSummaryFields = {
  number: MoorageArtifactNumber,
  kind: MoorageArtifactKind,
  title: ArtifactTitle,
  /** Null for a note. A website's is its entry page, with the size of all its files. */
  file: Schema.NullOr(MoorageArtifactFile),
  /** Null for everything except a note. */
  noteWordCount: Schema.NullOr(NonNegativeInt),
  madeBy: MoorageArtifactMaker,
  madeAt: IsoDateTime,
  thread: Schema.NullOr(MoorageArtifactThread),
  runId: Schema.NullOr(RunId),
  messageId: Schema.NullOr(MessageId),
  /** T3 Code's own id of the file, which the conversation shows it by. The file may be gone. */
  attachmentId: Schema.NullOr(Schema.String),
  projectId: Schema.NullOr(ProjectId),
  repositoryKey: Schema.NullOr(RepositoryKey),
  /** Send it back with a change, so a change made meanwhile is not overwritten. */
  revision: PositiveInt,
  /** When it was put into the bin. */
  removedAt: Schema.NullOr(IsoDateTime),
  /** Snaps only; null while it is open. Left out by a server from before Snaps could be fixed. */
  fixed: Schema.optionalKey(Schema.NullOr(MoorageSnapFixed)),
};

export const MoorageArtifactSummary = Schema.Struct(MoorageArtifactSummaryFields);
export type MoorageArtifactSummary = typeof MoorageArtifactSummary.Type;

/** The editor's JSON document. The server keeps it and reads only its words and picture keys. */
export interface MoorageNoteNode {
  readonly type?: string | undefined;
  readonly attrs?: { readonly [name: string]: unknown } | undefined;
  readonly content?: ReadonlyArray<MoorageNoteNode> | undefined;
  readonly marks?:
    | ReadonlyArray<{
        readonly type: string;
        readonly attrs?: { readonly [name: string]: unknown } | undefined;
      }>
    | undefined;
  readonly text?: string | undefined;
}

const NoteAttributes = Schema.Record(Schema.String, Schema.Unknown);
export const MoorageNoteNode = Schema.Struct({
  type: Schema.optional(Schema.String),
  attrs: Schema.optional(NoteAttributes),
  content: Schema.optional(
    Schema.Array(Schema.suspend((): Schema.Codec<MoorageNoteNode> => MoorageNoteNode)),
  ),
  marks: Schema.optional(
    Schema.Array(Schema.Struct({ type: Schema.String, attrs: Schema.optional(NoteAttributes) })),
  ),
  text: Schema.optional(Schema.String),
});

const ArtifactWords = Schema.String.check(Schema.isMaxLength(MOORAGE_ARTIFACT_WORDS_MAX_LENGTH));
export const MOORAGE_ARTIFACT_FACT_MAX_LENGTH = 1_000;
export const MoorageArtifactFacts = Schema.Array(
  Schema.Tuple([
    Schema.String.check(Schema.isMaxLength(100)),
    Schema.String.check(Schema.isMaxLength(MOORAGE_ARTIFACT_FACT_MAX_LENGTH)),
  ]),
).check(Schema.isMaxLength(30));

/** An earlier or later making of the same artifact: one made again under its name in its thread. */
export const MoorageArtifactVersion = Schema.Struct({
  number: MoorageArtifactNumber,
  /** 1 for the first. */
  version: PositiveInt,
  madeAt: IsoDateTime,
  removedAt: Schema.NullOr(IsoDateTime),
  /** Comments on it that are not resolved. Older servers omit it. */
  openComments: Schema.optionalKey(NonNegativeInt),
});
export type MoorageArtifactVersion = typeof MoorageArtifactVersion.Type;

const Fraction = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/** A spot on a picture or a page, from its top left corner, as a part of its width and height. */
export const MoorageArtifactSpot = Schema.Struct({ x: Fraction, y: Fraction });
export type MoorageArtifactSpot = typeof MoorageArtifactSpot.Type;

export const MoorageArtifactCommentId = PositiveInt;

export const MoorageArtifactComment = Schema.Struct({
  id: MoorageArtifactCommentId,
  text: Schema.String,
  /** Null for a comment on the whole artifact. */
  spot: Schema.NullOr(MoorageArtifactSpot),
  /** How wide a page was, in CSS pixels, when the spot was placed: it reflows at another width. */
  spotWidth: Schema.optionalKey(PositiveInt),
  madeBy: MoorageArtifactMaker,
  madeAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type MoorageArtifactComment = typeof MoorageArtifactComment.Type;

/** A link that opens this version for anyone who has it. Its address is never read back here. */
export const MoorageArtifactShare = Schema.Struct({
  madeAt: IsoDateTime,
  /** It opens nothing from then on. */
  until: IsoDateTime,
});
export type MoorageArtifactShare = typeof MoorageArtifactShare.Type;

export const MoorageArtifact = Schema.Struct({
  ...MoorageArtifactSummaryFields,
  /** What its maker wrote beside it, such as what is wrong on a Snap. */
  words: Schema.String,
  facts: MoorageArtifactFacts,
  note: Schema.NullOr(MoorageNoteNode),
  /** Every version, oldest first; one alone when it was never made again. Older servers omit it. */
  versions: Schema.optionalKey(Schema.Array(MoorageArtifactVersion)),
  /** Oldest first. Older servers omit it, and take no comments. */
  comments: Schema.optionalKey(Schema.Array(MoorageArtifactComment)),
  /** The link that still opens it, if any. Older servers omit it, and share nothing. */
  share: Schema.optionalKey(Schema.NullOr(MoorageArtifactShare)),
});
export type MoorageArtifact = typeof MoorageArtifact.Type;

/** A file already sent through the attachment upload route. */
export const MoorageArtifactUpload = Schema.Struct({
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  name: ArtifactFileName,
  mimeType: ArtifactMimeType,
});
export type MoorageArtifactUpload = typeof MoorageArtifactUpload.Type;

export const MoorageArtifactsListInput = Schema.Struct({
  kind: Schema.optionalKey(MoorageArtifactKind),
  threadId: Schema.optionalKey(ThreadId),
  /** With `repositoryKeys`, an artifact of either is listed. */
  projectIds: Schema.optionalKey(Schema.Array(ProjectId).check(Schema.isMaxLength(500))),
  repositoryKeys: Schema.optionalKey(Schema.Array(RepositoryKey).check(Schema.isMaxLength(500))),
  /** Every word has to be in the title or the thread's name, or start the number (`#12`). */
  words: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(500))),
  /** Lists what is in the bin instead of what is not. */
  inBin: Schema.optionalKey(Schema.Boolean),
  /** Only Snaps that are fixed (true) or still open (false). */
  fixed: Schema.optionalKey(Schema.Boolean),
  /** Leaves out every version that has a newer one outside the bin. */
  newest: Schema.optionalKey(Schema.Boolean),
  /** `next` of the page before. */
  before: Schema.optionalKey(MoorageArtifactNumber),
  limit: Schema.optionalKey(
    PositiveInt.check(Schema.isLessThanOrEqualTo(MOORAGE_ARTIFACTS_PAGE_LIMIT)),
  ),
});
export type MoorageArtifactsListInput = typeof MoorageArtifactsListInput.Type;

export const MoorageArtifactsListResult = Schema.Struct({
  /** Newest first. */
  artifacts: Schema.Array(MoorageArtifactSummary),
  /** Where the next page starts, or null on the last one. */
  next: Schema.NullOr(MoorageArtifactNumber),
  /** How many of each kind the other choices leave; a kind that has none is left out. */
  counts: Schema.Array(Schema.Struct({ kind: MoorageArtifactKind, count: PositiveInt })),
  /** The list's state this was read from, to compare with a change that arrives later. */
  revision: NonNegativeInt,
});
export type MoorageArtifactsListResult = typeof MoorageArtifactsListResult.Type;

export const MoorageArtifactInput = Schema.Struct({ number: MoorageArtifactNumber });
export type MoorageArtifactInput = typeof MoorageArtifactInput.Type;

export const MoorageArtifactsSubscribeInput = Schema.Struct({});

/** Sent once on subscribing and after each change; the page then asks again for what it shows. */
export const MoorageArtifactsChange = Schema.Struct({
  revision: NonNegativeInt,
  /** Only these artifacts changed, and no list: `revision` is the list's, as before. */
  artifacts: Schema.optionalKey(Schema.Array(MoorageArtifactNumber)),
});
export type MoorageArtifactsChange = typeof MoorageArtifactsChange.Type;

const madeForFields = {
  projectId: Schema.optionalKey(ProjectId),
  /** Where it belongs when this server has no project of that repository; a project names its own. */
  repositoryKey: Schema.optionalKey(RepositoryKey),
};

export const MoorageArtifactAddFileInput = Schema.Struct({
  upload: MoorageArtifactUpload,
  /** Defaults to the file's name. */
  title: Schema.optionalKey(ArtifactTitle),
  ...madeForFields,
  /** Makes it a Snap: a picture with words and a few facts. */
  snap: Schema.optionalKey(Schema.Struct({ words: ArtifactWords, facts: MoorageArtifactFacts })),
});
export type MoorageArtifactAddFileInput = typeof MoorageArtifactAddFileInput.Type;

export const MoorageArtifactAddNoteInput = Schema.Struct({
  title: ArtifactTitle,
  note: MoorageNoteNode,
  ...madeForFields,
});
export type MoorageArtifactAddNoteInput = typeof MoorageArtifactAddNoteInput.Type;

export const MoorageArtifactAddNotePictureInput = Schema.Struct({
  number: MoorageArtifactNumber,
  upload: MoorageArtifactUpload,
});
export type MoorageArtifactAddNotePictureInput = typeof MoorageArtifactAddNotePictureInput.Type;

export const MoorageArtifactAddNotePictureResult = Schema.Struct({ key: MoorageNotePictureKey });
export type MoorageArtifactAddNotePictureResult = typeof MoorageArtifactAddNotePictureResult.Type;

export const MoorageArtifactUpdateInput = Schema.Struct({
  number: MoorageArtifactNumber,
  /** The `revision` the change was made from. */
  expectedRevision: PositiveInt,
  title: Schema.optionalKey(ArtifactTitle),
  /** Notes only. */
  note: Schema.optionalKey(MoorageNoteNode),
  /** Snaps only, as are `facts` and `picture`. */
  words: Schema.optionalKey(ArtifactWords),
  facts: Schema.optionalKey(MoorageArtifactFacts),
  picture: Schema.optionalKey(MoorageArtifactUpload),
  /** Snaps only: marks it fixed, saying what fixed it, or reopens it with null. */
  fixed: Schema.optionalKey(Schema.NullOr(Schema.Struct({ what: SnapFixedWords }))),
});
export type MoorageArtifactUpdateInput = typeof MoorageArtifactUpdateInput.Type;

/** Each number stands for its whole artifact, with every version of it. */
export const MoorageArtifactNumbersInput = Schema.Struct({
  numbers: Schema.Array(MoorageArtifactNumber).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MOORAGE_ARTIFACTS_PAGE_LIMIT),
  ),
});
export type MoorageArtifactNumbersInput = typeof MoorageArtifactNumbersInput.Type;

export const MoorageArtifactBringBackInput = Schema.Struct({
  ...MoorageArtifactNumbersInput.fields,
  /** Only the versions a Remove put in the bin at that moment, so undoing it leaves older ones. */
  removedAt: Schema.optionalKey(IsoDateTime),
});
export type MoorageArtifactBringBackInput = typeof MoorageArtifactBringBackInput.Type;

export const MoorageArtifactsEmptyBinInput = Schema.Struct({});

export const MoorageArtifactAddCommentInput = Schema.Struct({
  number: MoorageArtifactNumber,
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(MOORAGE_ARTIFACT_COMMENT_MAX_LENGTH)),
  spot: Schema.optionalKey(MoorageArtifactSpot),
  spotWidth: Schema.optionalKey(PositiveInt),
});
export type MoorageArtifactAddCommentInput = typeof MoorageArtifactAddCommentInput.Type;

export const MoorageArtifactResolveCommentInput = Schema.Struct({
  id: MoorageArtifactCommentId,
  /** False opens it again. */
  resolved: Schema.Boolean,
});
export type MoorageArtifactResolveCommentInput = typeof MoorageArtifactResolveCommentInput.Type;

export const MoorageArtifactShareInput = Schema.Struct({
  number: MoorageArtifactNumber,
  /** A link that still works keeps its address and gets this end instead. */
  until: IsoDateTime,
});
export type MoorageArtifactShareInput = typeof MoorageArtifactShareInput.Type;

export const MoorageArtifactShareResult = Schema.Struct({
  /** The last part of the link's address, under `MOORAGE_ARTIFACT_SHARE_ROUTE`. */
  token: TrimmedNonEmptyString,
  share: MoorageArtifactShare,
});
export type MoorageArtifactShareResult = typeof MoorageArtifactShareResult.Type;

/** How many artifacts the call changed. One already in the asked state counts as none. */
export const MoorageArtifactsCountResult = Schema.Struct({ count: NonNegativeInt });
export type MoorageArtifactsCountResult = typeof MoorageArtifactsCountResult.Type;

export const MoorageArtifactsRemoveResult = Schema.Struct({
  count: NonNegativeInt,
  /** When they went into the bin; null when nothing did, and absent from older servers. */
  removedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
});
export type MoorageArtifactsRemoveResult = typeof MoorageArtifactsRemoveResult.Type;

export class MoorageArtifactNotFoundError extends Schema.TaggedError<MoorageArtifactNotFoundError>()(
  "MoorageArtifactNotFoundError",
  { number: MoorageArtifactNumber },
) {
  override get message(): string {
    return `There is no artifact ${this.number}.`;
  }
}

export class MoorageArtifactChangedError extends Schema.TaggedError<MoorageArtifactChangedError>()(
  "MoorageArtifactChangedError",
  { number: MoorageArtifactNumber, revision: PositiveInt },
) {
  override get message(): string {
    return `Artifact ${this.number} was changed somewhere else. Read it again before changing it.`;
  }
}

export class MoorageArtifactCommentNotFoundError extends Schema.TaggedError<MoorageArtifactCommentNotFoundError>()(
  "MoorageArtifactCommentNotFoundError",
  { id: MoorageArtifactCommentId },
) {
  override get message(): string {
    return "That comment is gone.";
  }
}

export class MoorageArtifactRejectedError extends Schema.TaggedError<MoorageArtifactRejectedError>()(
  "MoorageArtifactRejectedError",
  {
    reason: Schema.Literals([
      "upload-missing",
      "upload-too-large",
      "not-a-picture",
      "not-a-snap",
      "not-a-note",
      "note-too-long",
      "in-bin",
      "nothing-to-share",
      "end-passed",
    ]),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "upload-missing":
        return "The uploaded file is gone. Upload it again.";
      case "upload-too-large":
        return "The file is too large to keep.";
      case "not-a-picture":
        return "This needs a picture.";
      case "not-a-snap":
        return "Only a Snap has words, facts and a picture that can change, and can be fixed.";
      case "not-a-note":
        return "Only a note has text and pictures in it.";
      case "note-too-long":
        return "The note is too long to keep.";
      case "in-bin":
        return "It is in the bin. Bring it back before changing it.";
      case "nothing-to-share":
        return "Only an artifact with a file can be shared by a link.";
      case "end-passed":
        return "Choose an end that has not passed.";
    }
  }
}

/** The server runs, but its own storage did not open or did not answer; see the server log. */
export class MoorageArtifactsUnavailableError extends Schema.TaggedError<MoorageArtifactsUnavailableError>()(
  "MoorageArtifactsUnavailableError",
  {
    operation: Schema.Literals(["open", "read", "write"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.operation) {
      case "open":
        return "This server could not open its artifact storage.";
      case "read":
        return "The artifact storage could not be read.";
      case "write":
        return "The artifact storage did not keep the change.";
    }
  }
}

const readError = Schema.Union([MoorageArtifactsUnavailableError, EnvironmentAuthorizationError]);
const oneError = Schema.Union([
  MoorageArtifactNotFoundError,
  MoorageArtifactsUnavailableError,
  EnvironmentAuthorizationError,
]);
const addError = Schema.Union([
  MoorageArtifactRejectedError,
  MoorageArtifactsUnavailableError,
  EnvironmentAuthorizationError,
]);

export const MoorageArtifactsRpcs = [
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsList, {
    payload: MoorageArtifactsListInput,
    success: MoorageArtifactsListResult,
    error: readError,
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsGet, {
    payload: MoorageArtifactInput,
    success: MoorageArtifact,
    error: oneError,
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsSubscribe, {
    payload: MoorageArtifactsSubscribeInput,
    success: MoorageArtifactsChange,
    error: readError,
    stream: true,
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsAddFile, {
    payload: MoorageArtifactAddFileInput,
    success: MoorageArtifact,
    error: addError,
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsAddNote, {
    payload: MoorageArtifactAddNoteInput,
    success: MoorageArtifact,
    error: addError,
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsAddNotePicture, {
    payload: MoorageArtifactAddNotePictureInput,
    success: MoorageArtifactAddNotePictureResult,
    error: Schema.Union([MoorageArtifactNotFoundError, ...addError.members]),
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsUpdate, {
    payload: MoorageArtifactUpdateInput,
    success: MoorageArtifact,
    error: Schema.Union([
      MoorageArtifactNotFoundError,
      MoorageArtifactChangedError,
      ...addError.members,
    ]),
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsRemove, {
    payload: MoorageArtifactNumbersInput,
    success: MoorageArtifactsRemoveResult,
    error: readError,
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsBringBack, {
    payload: MoorageArtifactBringBackInput,
    success: MoorageArtifactsCountResult,
    error: readError,
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsEmptyBin, {
    payload: MoorageArtifactsEmptyBinInput,
    success: MoorageArtifactsCountResult,
    error: readError,
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsAddComment, {
    payload: MoorageArtifactAddCommentInput,
    success: MoorageArtifactComment,
    error: Schema.Union([MoorageArtifactNotFoundError, ...addError.members]),
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsResolveComment, {
    payload: MoorageArtifactResolveCommentInput,
    success: MoorageArtifactComment,
    error: Schema.Union([MoorageArtifactCommentNotFoundError, ...addError.members]),
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsShare, {
    payload: MoorageArtifactShareInput,
    success: MoorageArtifactShareResult,
    error: Schema.Union([MoorageArtifactNotFoundError, ...addError.members]),
  }),
  Rpc.make(MOORAGE_ARTIFACTS_WS_METHODS.moorageArtifactsStopSharing, {
    payload: MoorageArtifactInput,
    success: MoorageArtifactsCountResult,
    error: readError,
  }),
] as const;
