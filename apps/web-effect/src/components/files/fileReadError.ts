import {
  ProjectFileFailure,
  ProjectFileOperation,
  ProjectReadFileError,
} from "@t3tools/contracts/project";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { M } from "gt-i18n";
import { msg } from "gt-i18n";

import * as FilesApi from "../../services/FilesApi.ts";

/** The fields of the server's ProjectReadFileError that apps/web's read error shows. */
const ReadFailure = Schema.Struct({
  failure: Schema.optional(ProjectFileFailure),
  operation: Schema.optional(ProjectFileOperation),
  resolvedPath: Schema.optional(Schema.String),
  operationPath: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
});
const decodeReadFailure = Schema.decodeUnknownOption(ReadFailure);

const isProjectReadFileError = Schema.is(ProjectReadFileError);
const isFilesRequestError = Schema.is(FilesApi.FilesRequestError);

/** The host rejected the path itself (gone, renamed, now a folder), not the connection. */
export const isHostReadRejection = (error: unknown) =>
  isFilesRequestError(error) && isProjectReadFileError(error.cause);

export interface FileReadErrorView {
  readonly message: string;
  readonly attemptedPath: string | null;
  readonly cwd: string | null;
}

/** apps/web's filePreviewReadErrorMessage, with the path the server tried and its workspace. */
export function fileReadErrorView(error: FilesApi.FilesRequestError, m: M): FileReadErrorView {
  const failure = Option.getOrNull(decodeReadFailure(error.cause));
  const message = (() => {
    switch (failure?.failure) {
      case "path_not_file":
        return m(msg("The path is a directory or special file, not a regular file."));
      case "binary_file":
        return m(msg("The file is binary and cannot be displayed as text."));
      case "workspace_path_outside_root":
        return m(msg("The requested path is outside the workspace."));
      case "resolved_path_outside_root":
        return m(msg("The path resolves to a location outside the workspace."));
      case "operation_failed":
        return failure.operation === "realpath-workspace-root"
          ? m(msg("The workspace folder could not be accessed."))
          : m(msg("The file could not be accessed or read. It may be missing or inaccessible."));
      default:
        return FilesApi.filesErrorText(error);
    }
  })();
  return {
    message,
    attemptedPath: failure?.resolvedPath ?? failure?.operationPath ?? null,
    cwd: failure?.cwd ?? null,
  };
}
