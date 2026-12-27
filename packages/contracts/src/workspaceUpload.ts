import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES } from "./chatAttachment.ts";
import {
  ProjectListEntriesError,
  ProjectListEntriesInput,
  ProjectListEntriesResult,
  ProjectListIgnoredFilesInput,
  ProjectListIgnoredFilesResult,
  ProjectReadFileError,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectSearchContentsError,
  ProjectSearchContentsInput,
  ProjectSearchContentsResult,
  ProjectSearchEntriesError,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectWriteFileError,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "./project.ts";

export const WORKSPACE_FILE_UPLOAD_URL_TTL_MS = 10 * 60_000;
export const WORKSPACE_FILE_UPLOAD_ROUTE_PREFIX = "/api/projects/upload";

const WORKSPACE_UPLOAD_PATH_MAX_LENGTH = 4096;

export const ProjectUploadConflictMode = Schema.Literals(["fail", "overwrite", "rename"]);
export type ProjectUploadConflictMode = typeof ProjectUploadConflictMode.Type;

export const ProjectCreateUploadUrlInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: Schema.NonEmptyString.check(Schema.isMaxLength(WORKSPACE_UPLOAD_PATH_MAX_LENGTH)),
  sizeBytes: NonNegativeInt.check(
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES),
  ),
  mimeType: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
  conflictMode: Schema.optional(ProjectUploadConflictMode),
});
export type ProjectCreateUploadUrlInput = typeof ProjectCreateUploadUrlInput.Type;

export const ProjectCreateUploadUrlResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    relativePath: Schema.NonEmptyString,
    relativeUrl: TrimmedNonEmptyString.check(
      Schema.isMaxLength(16_384),
      Schema.isPattern(/^\/api\/projects\/upload\/(?!\.{1,2}$)[\w.-]+$/u),
    ),
    expiresAt: Schema.Number,
    replacedExisting: Schema.Boolean,
  }),
  Schema.Struct({
    status: Schema.Literal("conflict"),
    relativePath: Schema.NonEmptyString,
  }),
]);
export type ProjectCreateUploadUrlResult = typeof ProjectCreateUploadUrlResult.Type;

export const ProjectUploadFailure = Schema.Literals([
  "workspace_path_outside_root",
  "resolved_path_outside_root",
  "directory_collision",
  "signing_key_failed",
  "operation_failed",
]);
export type ProjectUploadFailure = typeof ProjectUploadFailure.Type;

export class ProjectUploadFileError extends Schema.TaggedError<ProjectUploadFileError>()(
  "ProjectUploadFileError",
  {
    cwd: TrimmedNonEmptyString,
    relativePath: Schema.NonEmptyString,
    failure: ProjectUploadFailure,
    collisionPath: Schema.optionalKey(Schema.NonEmptyString),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.failure) {
      case "directory_collision":
        return `Cannot upload '${this.relativePath}' because a conflicting file or folder already exists at '${this.collisionPath ?? this.relativePath}'.`;
      case "workspace_path_outside_root":
      case "resolved_path_outside_root":
        return `Workspace upload target '${this.relativePath}' resolves outside an allowed workspace path.`;
      case "signing_key_failed":
        return "Failed to load the workspace upload signing key.";
      case "operation_failed":
        return `Failed to prepare workspace upload for '${this.relativePath}' in '${this.cwd}'.`;
    }
  }
}

export const PROJECT_FILE_RPC_METHODS = {
  projectsListEntries: "projects.listEntries",
  projectsListIgnoredFiles: "projects.listIgnoredFiles",
  projectsReadFile: "projects.readFile",
  projectsSearchContents: "projects.searchContents",
  projectsSearchEntries: "projects.searchEntries",
  projectsWriteFile: "projects.writeFile",
  projectsCreateUploadUrl: "projects.createUploadUrl",
} as const;

export const ProjectFilesRpcGroup = RpcGroup.make(
  Rpc.make(PROJECT_FILE_RPC_METHODS.projectsSearchEntries, {
    payload: ProjectSearchEntriesInput,
    success: ProjectSearchEntriesResult,
    error: Schema.Union([ProjectSearchEntriesError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(PROJECT_FILE_RPC_METHODS.projectsSearchContents, {
    payload: ProjectSearchContentsInput,
    success: ProjectSearchContentsResult,
    error: Schema.Union([ProjectSearchContentsError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(PROJECT_FILE_RPC_METHODS.projectsListEntries, {
    payload: ProjectListEntriesInput,
    success: ProjectListEntriesResult,
    error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(PROJECT_FILE_RPC_METHODS.projectsListIgnoredFiles, {
    payload: ProjectListIgnoredFilesInput,
    success: ProjectListIgnoredFilesResult,
    error: Schema.Union([ProjectListEntriesError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(PROJECT_FILE_RPC_METHODS.projectsReadFile, {
    payload: ProjectReadFileInput,
    success: ProjectReadFileResult,
    error: Schema.Union([ProjectReadFileError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(PROJECT_FILE_RPC_METHODS.projectsWriteFile, {
    payload: ProjectWriteFileInput,
    success: ProjectWriteFileResult,
    error: Schema.Union([ProjectWriteFileError, EnvironmentAuthorizationError]),
  }),
  Rpc.make(PROJECT_FILE_RPC_METHODS.projectsCreateUploadUrl, {
    payload: ProjectCreateUploadUrlInput,
    success: ProjectCreateUploadUrlResult,
    error: Schema.Union([ProjectUploadFileError, EnvironmentAuthorizationError]),
  }),
);
