import type {
  FilesystemBrowseFailure,
  ProjectFileFailure,
  ProjectFileOperation,
  ProjectUploadFailure,
} from "@t3tools/contracts";

import type * as KnownWorkspaces from "./KnownWorkspaces.ts";
import type * as WorkspaceEntries from "./WorkspaceEntries.ts";
import type * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import type * as WorkspacePaths from "./WorkspacePaths.ts";

function unexpectedWorkspaceRpcError(error: never): never {
  throw new Error(`Unhandled workspace RPC error: ${JSON.stringify(error)}`);
}

export function filesystemBrowseFailureContext(
  error: WorkspaceEntries.WorkspaceEntriesBrowseError,
): {
  readonly failure: FilesystemBrowseFailure;
  readonly parentPath?: string;
  readonly platform?: string;
  readonly pathMissing?: boolean;
  readonly repositoryRoot?: string;
} {
  switch (error._tag) {
    case "WorkspaceEntriesWindowsPathUnsupportedError":
      return { failure: "windows_path_unsupported", platform: error.platform };
    case "WorkspaceEntriesCurrentProjectRequiredError":
      return { failure: "current_project_required" };
    case "WorkspaceEntriesReadDirectoryError":
      return {
        failure: "read_directory_failed",
        parentPath: error.parentPath,
        ...(error.pathMissing ? { pathMissing: true } : {}),
        ...(error.repositoryRoot === undefined ? {} : { repositoryRoot: error.repositoryRoot }),
      };
    default:
      return unexpectedWorkspaceRpcError(error);
  }
}

export function projectFileFailureContext(
  error:
    | WorkspaceFileSystem.WorkspaceFileSystemError
    | WorkspaceFileSystem.WorkspaceFileChangedError
    | WorkspacePaths.WorkspacePathOutsideRootError
    | KnownWorkspaces.UnknownWorkspaceError,
): {
  readonly failure: ProjectFileFailure;
  readonly resolvedPath?: string;
  readonly resolvedWorkspaceRoot?: string;
  readonly operation?: ProjectFileOperation;
  readonly operationPath?: string;
} {
  switch (error._tag) {
    case "WorkspacePathOutsideRootError":
    case "UnknownWorkspaceError":
      return { failure: "workspace_path_outside_root" };
    case "WorkspaceFileSystemOperationError":
      return {
        failure: "operation_failed",
        resolvedPath: error.resolvedPath,
        operation: error.operation,
        operationPath: error.operationPath,
      };
    case "WorkspaceFilePathEscapeError":
      return {
        failure: "resolved_path_outside_root",
        resolvedPath: error.resolvedPath,
        resolvedWorkspaceRoot: error.resolvedWorkspaceRoot,
      };
    case "WorkspacePathNotFileError":
      return { failure: "path_not_file", resolvedPath: error.resolvedPath };
    case "WorkspaceBinaryFileError":
      return { failure: "binary_file", resolvedPath: error.resolvedPath };
    case "WorkspaceFileChangedError":
      return { failure: "changed_on_disk", resolvedPath: error.resolvedPath };
    default:
      return unexpectedWorkspaceRpcError(error);
  }
}

export function projectUploadFailureContext(error: WorkspaceFileSystem.WorkspaceUploadUrlError): {
  readonly failure: ProjectUploadFailure;
  readonly collisionPath?: string;
} {
  switch (error._tag) {
    case "WorkspacePathOutsideRootError":
    case "UnknownWorkspaceError":
      return { failure: "workspace_path_outside_root" };
    case "WorkspaceFilePathEscapeError":
      return { failure: "resolved_path_outside_root" };
    case "WorkspaceUploadDirectoryCollisionError":
      return { failure: "directory_collision", collisionPath: error.collisionPath };
    case "WorkspacePathNotFileError":
      return { failure: "directory_collision", collisionPath: error.relativePath };
    case "WorkspaceUploadSigningError":
      return { failure: "signing_key_failed" };
    case "WorkspaceFileSystemOperationError":
      return { failure: "operation_failed" };
    default:
      return unexpectedWorkspaceRpcError(error);
  }
}
