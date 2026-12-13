import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * The Drive: folders under the server's state directory that threads share. A scope is one
 * folder (`personal`, `project-<id>`, `captain-<threadId>`); agents read and write it by path.
 */
export const DRIVE_TEXT_READ_MAX_BYTES = 1024 * 1024;
export const DRIVE_WRITE_MAX_BYTES = 16 * 1024 * 1024;
export const DRIVE_LIST_MAX_FILES = 2_000;
/** Memory notes live in this folder of a scope, one markdown file each. */
export const DRIVE_MEMORY_FOLDER = "memory";

export const DriveScopeId = TrimmedNonEmptyString.check(
  Schema.isMaxLength(200),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/),
);
export type DriveScopeId = typeof DriveScopeId.Type;

// Scope-relative, "/"-separated; the server rejects `..` and absolute paths.
export const DriveFilePath = TrimmedNonEmptyString.check(Schema.isMaxLength(1024));
export type DriveFilePath = typeof DriveFilePath.Type;

export const DriveScopeSummary = Schema.Struct({
  scope: DriveScopeId,
  path: TrimmedNonEmptyString,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
  updatedAt: Schema.NullOr(IsoDateTime),
});
export type DriveScopeSummary = typeof DriveScopeSummary.Type;

export const DriveSummaryInput = Schema.Struct({});
export type DriveSummaryInput = typeof DriveSummaryInput.Type;

export const DriveSummaryResult = Schema.Struct({
  rootPath: TrimmedNonEmptyString,
  /** Size of the volume the drive is on, when the host can tell. */
  capacityBytes: Schema.NullOr(NonNegativeInt),
  scopes: Schema.Array(DriveScopeSummary),
});
export type DriveSummaryResult = typeof DriveSummaryResult.Type;

export const DriveListFilesInput = Schema.Struct({
  scope: DriveScopeId,
  /** Only files under this folder. */
  prefix: Schema.optionalKey(DriveFilePath),
  /** Include the text of small text files, so a list of notes needs one request. */
  includeText: Schema.optionalKey(Schema.Boolean),
});
export type DriveListFilesInput = typeof DriveListFilesInput.Type;

export const DriveFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
  updatedAt: IsoDateTime,
  text: Schema.optionalKey(Schema.String),
});
export type DriveFile = typeof DriveFile.Type;

export const DriveListFilesResult = Schema.Struct({
  /** Absolute path of the scope folder on the host. */
  path: TrimmedNonEmptyString,
  files: Schema.Array(DriveFile),
  truncated: Schema.Boolean,
});
export type DriveListFilesResult = typeof DriveListFilesResult.Type;

export const DriveReadFileInput = Schema.Struct({
  scope: DriveScopeId,
  path: DriveFilePath,
});
export type DriveReadFileInput = typeof DriveReadFileInput.Type;

export const DriveReadFileResult = Schema.Struct({
  path: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
  updatedAt: IsoDateTime,
  /** Binary files come back without contents; previews load them as assets. */
  binary: Schema.Boolean,
  contents: Schema.String,
  truncated: Schema.Boolean,
});
export type DriveReadFileResult = typeof DriveReadFileResult.Type;

export const DriveWriteFileInput = Schema.Struct({
  scope: DriveScopeId,
  path: DriveFilePath,
  contents: Schema.String,
  encoding: Schema.optionalKey(Schema.Literals(["utf8", "base64"])),
  /** Refuse to replace an existing file. */
  createOnly: Schema.optionalKey(Schema.Boolean),
});
export type DriveWriteFileInput = typeof DriveWriteFileInput.Type;

export const DriveWriteFileResult = Schema.Struct({
  path: TrimmedNonEmptyString,
  byteLength: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type DriveWriteFileResult = typeof DriveWriteFileResult.Type;

export const DriveDeleteFileInput = Schema.Struct({
  scope: DriveScopeId,
  path: DriveFilePath,
});
export type DriveDeleteFileInput = typeof DriveDeleteFileInput.Type;

export const DriveDeleteFileResult = Schema.Struct({});
export type DriveDeleteFileResult = typeof DriveDeleteFileResult.Type;

export const DriveFailure = Schema.Literals([
  "invalid_path",
  "not_found",
  "already_exists",
  "too_large",
  "operation_failed",
]);
export type DriveFailure = typeof DriveFailure.Type;

export class DriveError extends Schema.TaggedError<DriveError>()("DriveError", {
  failure: DriveFailure,
  message: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {}
