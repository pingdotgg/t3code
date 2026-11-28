import * as Schema from "effect/Schema";
import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const FILESYSTEM_PATH_MAX_LENGTH = 512;

export const FILESYSTEM_METADATA_BATCH_LIMIT = 64;

export const FilesystemGetMetadataInput = Schema.Struct({
  // Absolute host paths, including ~/; clients must anchor relative paths.
  paths: Schema.Array(
    TrimmedNonEmptyString.check(Schema.isMaxLength(FILESYSTEM_PATH_MAX_LENGTH)),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(FILESYSTEM_METADATA_BATCH_LIMIT)),
});
export type FilesystemGetMetadataInput = typeof FilesystemGetMetadataInput.Type;

export const FilesystemEntryMetadata = Schema.Struct({
  kind: Schema.Literals(["file", "directory", "other"]),
  byteLength: Schema.optionalKey(NonNegativeInt),
  mimeType: Schema.optionalKey(TrimmedNonEmptyString),
});
export type FilesystemEntryMetadata = typeof FilesystemEntryMetadata.Type;

// Entries follow request order; null means missing, unreadable, or unsupported.
export const FilesystemGetMetadataResult = Schema.Struct({
  entries: Schema.Array(Schema.NullOr(FilesystemEntryMetadata)),
});
export type FilesystemGetMetadataResult = typeof FilesystemGetMetadataResult.Type;

export const FilesystemBrowseInput = Schema.Struct({
  partialPath: TrimmedNonEmptyString.check(Schema.isMaxLength(FILESYSTEM_PATH_MAX_LENGTH)),
  cwd: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(FILESYSTEM_PATH_MAX_LENGTH))),
});
export type FilesystemBrowseInput = typeof FilesystemBrowseInput.Type;

export const FilesystemBrowseEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  fullPath: TrimmedNonEmptyString,
});
export type FilesystemBrowseEntry = typeof FilesystemBrowseEntry.Type;

export const FilesystemBrowseResult = Schema.Struct({
  parentPath: TrimmedNonEmptyString,
  entries: Schema.Array(FilesystemBrowseEntry),
});
export type FilesystemBrowseResult = typeof FilesystemBrowseResult.Type;

export const FilesystemBrowseFailure = Schema.Literals([
  "windows_path_unsupported",
  "current_project_required",
  "read_directory_failed",
]);
export type FilesystemBrowseFailure = typeof FilesystemBrowseFailure.Type;

function decodedFilesystemBrowseErrorMessage(props: object): string | undefined {
  if (!("message" in props)) return undefined;
  return typeof props.message === "string" ? props.message : undefined;
}

export class FilesystemBrowseError extends Schema.TaggedError<FilesystemBrowseError>()(
  "FilesystemBrowseError",
  {
    partialPath: Schema.optional(TrimmedNonEmptyString),
    cwd: Schema.optional(TrimmedNonEmptyString),
    failure: Schema.optional(FilesystemBrowseFailure),
    parentPath: Schema.optional(TrimmedNonEmptyString),
    platform: Schema.optional(TrimmedNonEmptyString),
    /** Set when the directory does not exist; older clients ignore it. */
    pathMissing: Schema.optional(Schema.Boolean),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off
  constructor(props: {
    readonly partialPath: string;
    readonly cwd?: string | undefined;
    readonly failure: FilesystemBrowseFailure;
    readonly parentPath?: string;
    readonly platform?: string;
    readonly pathMissing?: boolean;
    readonly cause?: unknown;
  }) {
    const cwd = props.cwd === undefined ? "" : ` from '${props.cwd}'`;
    super({
      ...props,
      message:
        decodedFilesystemBrowseErrorMessage(props) ??
        `Failed to browse filesystem path '${props.partialPath}'${cwd}.`,
    } as any);
  }
}

export const FilesystemCreateDirectoryInput = Schema.Struct({
  parentPath: TrimmedNonEmptyString.check(Schema.isMaxLength(FILESYSTEM_PATH_MAX_LENGTH)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  cwd: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(FILESYSTEM_PATH_MAX_LENGTH))),
});
export type FilesystemCreateDirectoryInput = typeof FilesystemCreateDirectoryInput.Type;

export const FilesystemCreateDirectoryResult = Schema.Struct({
  path: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
});
export type FilesystemCreateDirectoryResult = typeof FilesystemCreateDirectoryResult.Type;

export const FilesystemCreateDirectoryFailure = Schema.Literals([
  "windows_path_unsupported",
  "current_project_required",
  "invalid_directory_name",
  "already_exists",
  "parent_missing",
  "create_directory_failed",
]);
export type FilesystemCreateDirectoryFailure = typeof FilesystemCreateDirectoryFailure.Type;

export class FilesystemCreateDirectoryError extends Schema.TaggedError<FilesystemCreateDirectoryError>()(
  "FilesystemCreateDirectoryError",
  {
    parentPath: Schema.optional(TrimmedNonEmptyString),
    // @effect-diagnostics-next-line errorPayloadShadowsName:off -- The RPC field is the requested directory name.
    name: Schema.optional(TrimmedNonEmptyString),
    cwd: Schema.optional(TrimmedNonEmptyString),
    failure: Schema.optional(FilesystemCreateDirectoryFailure),
    platform: Schema.optional(TrimmedNonEmptyString),
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  // @effect-diagnostics-next-line overriddenSchemaConstructor:off -- An absent directory name must not encode as Error.name.
  constructor(
    props: (typeof FilesystemCreateDirectoryError)["~type.make.in"],
    options?: Schema.MakeOptions,
  ) {
    super(props, options);
    if (!Object.hasOwn(this, "name")) {
      Object.defineProperty(this, "name", { value: undefined });
    }
  }
}

export const FilesystemPlaceKind = Schema.Literals([
  "home",
  "desktop",
  "documents",
  "downloads",
  "movies",
  "pictures",
  "music",
  "applications",
  "volume",
]);
export type FilesystemPlaceKind = typeof FilesystemPlaceKind.Type;

export const FilesystemPlaceGroup = Schema.Literals(["favorites", "locations"]);
export type FilesystemPlaceGroup = typeof FilesystemPlaceGroup.Type;

export const FilesystemPlace = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  path: TrimmedNonEmptyString,
  kind: FilesystemPlaceKind,
  group: FilesystemPlaceGroup,
});
export type FilesystemPlace = typeof FilesystemPlace.Type;

export const FilesystemPlacesInput = Schema.Struct({});
export type FilesystemPlacesInput = typeof FilesystemPlacesInput.Type;

export const FilesystemPlacesResult = Schema.Struct({
  homePath: TrimmedNonEmptyString,
  places: Schema.Array(FilesystemPlace),
});
export type FilesystemPlacesResult = typeof FilesystemPlacesResult.Type;

export const FilesystemSearchDirectoriesInput = Schema.Struct({
  // Absolute host path or ~/; the search never follows links out of it.
  rootPath: TrimmedNonEmptyString.check(Schema.isMaxLength(FILESYSTEM_PATH_MAX_LENGTH)),
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  limit: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(100))),
  maxDepth: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(6))),
});
export type FilesystemSearchDirectoriesInput = typeof FilesystemSearchDirectoriesInput.Type;

export const FilesystemSearchDirectoryEntry = Schema.Struct({
  name: TrimmedNonEmptyString,
  fullPath: TrimmedNonEmptyString,
  relativePath: TrimmedNonEmptyString,
});
export type FilesystemSearchDirectoryEntry = typeof FilesystemSearchDirectoryEntry.Type;

// truncated: a time, depth, folder-count, or result limit stopped the search early.
export const FilesystemSearchDirectoriesResult = Schema.Struct({
  rootPath: TrimmedNonEmptyString,
  entries: Schema.Array(FilesystemSearchDirectoryEntry),
  truncated: Schema.Boolean,
});
export type FilesystemSearchDirectoriesResult = typeof FilesystemSearchDirectoriesResult.Type;
