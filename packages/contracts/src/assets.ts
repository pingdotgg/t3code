import * as Schema from "effect/Schema";

import {
  EnvironmentThemeId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import {
  ChatAttachmentId,
  PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES,
} from "./chatAttachment.ts";
import { ProjectFaviconPath } from "./project.ts";
import { ToolActivityNativeAppReference } from "./providerRuntime.ts";

const ASSET_PATH_MAX_LENGTH = 4096;

/**
 * The wire tag of a source control host's credentialed media. It names GitHub because GitHub had
 * it first, and servers and clients of different releases must keep understanding each other.
 */
export const SOURCE_CONTROL_MEDIA_ASSET = "github-media" as const;

export const NativeAppIconReference = Schema.Union([
  ToolActivityNativeAppReference,
  Schema.TaggedStruct("app-path", {
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
  }),
]);
export type NativeAppIconReference = typeof NativeAppIconReference.Type;

export const WorkspaceFileResource = Schema.Union([
  Schema.TaggedStruct("workspace-file", {
    threadId: ThreadId,
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
  }),
  Schema.TaggedStruct("media-file", {
    threadId: ThreadId,
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    disposition: Schema.optionalKey(Schema.Literal("attachment")),
    // Written relative to the thread's workspace, so only that host's file is meant.
    hostOnly: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("draft-workspace-file", {
    cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    path: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    disposition: Schema.optionalKey(Schema.Literal("attachment")),
  }),
]);
export type WorkspaceFileResource = typeof WorkspaceFileResource.Type;

export const AssetResource = Schema.Union([
  ...WorkspaceFileResource.members,
  Schema.TaggedStruct("attachment", {
    attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
    fileName: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(255))),
    mimeType: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(100))),
    /** Defaults to download; viewers may request inline after checking the type is safe. */
    disposition: Schema.optionalKey(Schema.Literals(["inline", "attachment"])),
    renderIntent: Schema.optionalKey(Schema.Literal("mcp-app")),
    mcpAppDocumentId: Schema.optionalKey(Schema.String.check(Schema.isUUID())),
  }),
  Schema.TaggedStruct("tool-output-image", {
    threadId: ThreadId,
    itemId: TurnItemId,
    index: NonNegativeInt,
  }),
  Schema.TaggedStruct("project-favicon", {
    cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    projectId: Schema.optionalKey(ProjectId),
    // Cache-key hint only; the project projection supplies the authoritative path.
    path: Schema.optional(ProjectFaviconPath),
  }),
  Schema.TaggedStruct("native-app-icon", {
    app: NativeAppIconReference,
  }),
  // Media a change request body points at on its host. A private repository serves these only
  // to a request that carries a credential, which the client has none of, so the server fetches
  // them with the credential the host's driver holds for the repository at `cwd`. `repository`
  // names the change request's repository, which can differ from the checkout at `cwd`.
  Schema.TaggedStruct("environment-theme-background", {
    themeId: EnvironmentThemeId,
  }),
  Schema.TaggedStruct(SOURCE_CONTROL_MEDIA_ASSET, {
    cwd: TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
    url: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
    repository: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(512))),
  }),
]);
export type AssetResource = typeof AssetResource.Type;

export const AssetCreateUrlInput = Schema.Struct({
  resource: AssetResource,
});
export type AssetCreateUrlInput = typeof AssetCreateUrlInput.Type;

export const AssetImageDimensions = Schema.Struct({
  width: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
  height: NonNegativeInt.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type AssetImageDimensions = typeof AssetImageDimensions.Type;

export const AssetCreateUrlResult = Schema.Struct({
  // The signed token carries the workspace root and path, base64-encoded.
  relativeUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(16_384),
    Schema.isPattern(/^\/api\/assets\/(?!\.{1,2}\/)[\w.-]+\/(?!(?:\.|%2[eE]){1,2}$)[^/\\?#\s]+$/u),
  ),
  expiresAt: Schema.Number,
  sourcePath: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(ASSET_PATH_MAX_LENGTH)),
  ),
  imageDimensions: Schema.optional(AssetImageDimensions),
  /** Changes only when the file's contents or identity change, unlike `relativeUrl`, which is re-signed on every mint. */
  fileRevision: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  mcpAppDocumentProof: Schema.optionalKey(TrimmedNonEmptyString),
});
export type AssetCreateUrlResult = typeof AssetCreateUrlResult.Type;

export const ATTACHMENT_UPLOAD_URL_TTL_MS = 10 * 60_000;

const ImageAttachmentCreateUploadUrlInput = Schema.Struct({
  type: Schema.optionalKey(Schema.Literal("image")),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
  mimeType: Schema.Literals(PROVIDER_SEND_TURN_SUPPORTED_IMAGE_MIME_TYPES),
  sizeBytes: NonNegativeInt.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(PROVIDER_SEND_TURN_MAX_IMAGE_BYTES),
  ),
});

const fileAttachmentCreateUploadUrlInput = (maxBytes: number) =>
  Schema.Struct({
    type: Schema.Literal("file"),
    name: TrimmedNonEmptyString.check(Schema.isMaxLength(255)),
    mimeType: TrimmedNonEmptyString.check(Schema.isMaxLength(100)),
    sizeBytes: NonNegativeInt.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(maxBytes),
    ),
  });

/** The server refuses a file past the usual cap unless the upload arrives on a direct route. */
export const AttachmentCreateUploadUrlInput = Schema.Union([
  ImageAttachmentCreateUploadUrlInput,
  fileAttachmentCreateUploadUrlInput(PROVIDER_SEND_TURN_MAX_DIRECT_FILE_BYTES),
]);
/** Uploads an agent tool prepares stay within the usual cap. */
export const AgentAttachmentCreateUploadUrlInput = Schema.Union([
  ImageAttachmentCreateUploadUrlInput,
  fileAttachmentCreateUploadUrlInput(PROVIDER_SEND_TURN_MAX_FILE_BYTES),
]);
export type AttachmentCreateUploadUrlInput = typeof AttachmentCreateUploadUrlInput.Type;

export const AttachmentCreateUploadUrlResult = Schema.Struct({
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  relativeUrl: TrimmedNonEmptyString.check(
    Schema.isMaxLength(4096),
    Schema.isPattern(/^\/api\/attachments\/upload\/(?!\.{1,2}$)[\w.-]+$/u),
  ),
  expiresAt: Schema.Number,
});
export type AttachmentCreateUploadUrlResult = typeof AttachmentCreateUploadUrlResult.Type;

export const AttachmentDeleteInput = Schema.Struct({
  attachmentId: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type AttachmentDeleteInput = typeof AttachmentDeleteInput.Type;

export const ATTACHMENT_TRANSFER_CHUNK_BYTES = 192 * 1024;
const attachmentChunk = Schema.String.check(
  Schema.isMaxLength(4 * Math.ceil(ATTACHMENT_TRANSFER_CHUNK_BYTES / 3)),
).pipe(Schema.decodeTo(Schema.Uint8ArrayFromBase64));

export const AttachmentWriteChunkInput = Schema.Struct({
  attachmentId: ChatAttachmentId,
  offset: NonNegativeInt,
  data: attachmentChunk.check(Schema.isMinLength(1)),
});
export type AttachmentWriteChunkInput = typeof AttachmentWriteChunkInput.Type;

export const AttachmentReadChunkInput = Schema.Struct({
  attachmentId: ChatAttachmentId,
  offset: NonNegativeInt,
  length: Schema.optionalKey(
    NonNegativeInt.check(Schema.isLessThanOrEqualTo(ATTACHMENT_TRANSFER_CHUNK_BYTES)),
  ),
});
export type AttachmentReadChunkInput = typeof AttachmentReadChunkInput.Type;

export const AttachmentReadChunkResult = Schema.Struct({
  data: attachmentChunk,
  totalBytes: NonNegativeInt,
});
export type AttachmentReadChunkResult = typeof AttachmentReadChunkResult.Type;

const fileRevision = TrimmedNonEmptyString.check(Schema.isMaxLength(256));

export const WorkspaceFileReadChunkInput = Schema.Struct({
  resource: WorkspaceFileResource,
  offset: NonNegativeInt,
  length: AttachmentReadChunkInput.fields.length,
  revision: Schema.optionalKey(fileRevision),
});
export type WorkspaceFileReadChunkInput = typeof WorkspaceFileReadChunkInput.Type;

export const WorkspaceFileReadChunkResult = Schema.Struct({
  ...AttachmentReadChunkResult.fields,
  revision: fileRevision,
});
export type WorkspaceFileReadChunkResult = typeof WorkspaceFileReadChunkResult.Type;

export class AttachmentTransferError extends Schema.TaggedError<
  AttachmentTransferError,
  { readonly brand: unique symbol }
>()("AttachmentTransferError", { message: Schema.String }) {}

export class AttachmentUploadSigningKeyError extends Schema.TaggedError<
  AttachmentUploadSigningKeyError,
  { readonly brand: unique symbol }
>()("AttachmentUploadSigningKeyError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to load the attachment upload signing key.";
  }
}

export class AssetWorkspaceContextNotFoundError extends Schema.TaggedError<
  AssetWorkspaceContextNotFoundError,
  { readonly brand: unique symbol }
>()("AssetWorkspaceContextNotFoundError", {
  resource: AssetResource,
}) {
  override get message(): string {
    return "Workspace context was not found.";
  }
}

const CAUSE_SUMMARY_MAX_LENGTH = 160;

/**
 * A single line that names the underlying failure, so a trace line says which resource failed and
 * why instead of only that resolution failed. Never throws: a malformed cause just yields nothing.
 */
export function summarizeErrorCause(cause: unknown, maxLength: number): string | undefined {
  const firstLine = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const line = value.split(/\r?\n/, 1)[0]?.replace(/\s+/g, " ").trim();
    return line === undefined || line.length === 0 ? undefined : line;
  };
  // A cause is untrusted: property reads can throw on a host object or a throwing getter.
  const read = (key: string): unknown => {
    try {
      return typeof cause === "object" && cause !== null
        ? (cause as Record<string, unknown>)[key]
        : undefined;
    } catch {
      return undefined;
    }
  };
  // Effect TaggedErrors have an empty `message` unless overridden, so fall back to `_tag`, then to
  // a specific `name`, before giving up.
  const name = firstLine(read("name"));
  const message =
    firstLine(cause) ??
    firstLine(read("message")) ??
    firstLine(read("_tag")) ??
    (name === undefined || name === "Error" ? undefined : name);
  if (message === undefined) return undefined;
  return message.length > maxLength ? message.slice(0, maxLength) : message;
}

export class AssetWorkspaceContextResolutionError extends Schema.TaggedError<
  AssetWorkspaceContextResolutionError,
  { readonly brand: unique symbol }
>()("AssetWorkspaceContextResolutionError", {
  resource: AssetResource,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    const summary = summarizeErrorCause(this.cause, CAUSE_SUMMARY_MAX_LENGTH);
    return summary === undefined
      ? `Failed to resolve workspace context (${this.resource._tag}).`
      : `Failed to resolve workspace context (${this.resource._tag}): ${summary}`;
  }
}

export class AssetWorkspaceRootNormalizationError extends Schema.TaggedError<
  AssetWorkspaceRootNormalizationError,
  { readonly brand: unique symbol }
>()("AssetWorkspaceRootNormalizationError", {
  resource: AssetResource,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to normalize the workspace root.";
  }
}

export class AssetWorkspacePathValidationError extends Schema.TaggedError<
  AssetWorkspacePathValidationError,
  { readonly brand: unique symbol }
>()("AssetWorkspacePathValidationError", {
  resource: AssetResource,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Workspace file path must be relative to the project root.";
  }
}

export class AssetPreviewTypeValidationError extends Schema.TaggedError<
  AssetPreviewTypeValidationError,
  { readonly brand: unique symbol }
>()("AssetPreviewTypeValidationError", {
  resource: AssetResource,
}) {
  override get message(): string {
    return this.resource._tag === "media-file" || this.resource._tag === "draft-workspace-file"
      ? "Only images, videos, audio, HTML, and PDF files can be previewed."
      : "Only browser documents and images can be previewed.";
  }
}

export class AssetWorkspaceAssetInspectionError extends Schema.TaggedError<
  AssetWorkspaceAssetInspectionError,
  { readonly brand: unique symbol }
>()("AssetWorkspaceAssetInspectionError", {
  resource: AssetResource,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.resource._tag === "media-file"
      ? "Failed to inspect the media file."
      : "Failed to inspect the workspace asset.";
  }
}

export class AssetWorkspaceAssetNotFoundError extends Schema.TaggedError<
  AssetWorkspaceAssetNotFoundError,
  { readonly brand: unique symbol }
>()("AssetWorkspaceAssetNotFoundError", {
  resource: AssetResource,
  // Absolute path after home/workspace resolution; absent on older servers.
  checkedPath: Schema.optionalKey(Schema.String),
}) {
  override get message(): string {
    return this.resource._tag === "media-file"
      ? "Media file was not found."
      : this.resource._tag === "tool-output-image"
        ? "Tool output image was not found."
        : "Workspace asset was not found.";
  }
}

export class AssetWorkspaceResolutionError extends Schema.TaggedError<
  AssetWorkspaceResolutionError,
  { readonly brand: unique symbol }
>()("AssetWorkspaceResolutionError", {
  resource: AssetResource,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to resolve workspace.";
  }
}

export class AssetAttachmentNotFoundError extends Schema.TaggedError<
  AssetAttachmentNotFoundError,
  { readonly brand: unique symbol }
>()("AssetAttachmentNotFoundError", {
  resource: AssetResource,
}) {
  override get message(): string {
    return "Attachment was not found.";
  }
}

export class AssetProjectFaviconResolutionError extends Schema.TaggedError<
  AssetProjectFaviconResolutionError,
  { readonly brand: unique symbol }
>()("AssetProjectFaviconResolutionError", {
  resource: AssetResource,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to resolve project favicon.";
  }
}

export class AssetProjectFaviconInspectionError extends Schema.TaggedError<
  AssetProjectFaviconInspectionError,
  { readonly brand: unique symbol }
>()("AssetProjectFaviconInspectionError", {
  resource: AssetResource,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to inspect the project favicon.";
  }
}

export class AssetProjectFaviconNotFoundError extends Schema.TaggedError<
  AssetProjectFaviconNotFoundError,
  { readonly brand: unique symbol }
>()("AssetProjectFaviconNotFoundError", {
  resource: AssetResource,
}) {
  override get message(): string {
    return "Project favicon was not found.";
  }
}

export class AssetSigningKeyLoadError extends Schema.TaggedError<
  AssetSigningKeyLoadError,
  { readonly brand: unique symbol }
>()("AssetSigningKeyLoadError", {
  resource: AssetResource,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "Failed to load the asset signing key.";
  }
}

// The tag predates the rename and stays: clients on either side of an update decode it.
export class AssetSourceControlMediaUrlValidationError extends Schema.TaggedError<
  AssetSourceControlMediaUrlValidationError,
  { readonly brand: unique symbol }
>()("AssetGitHubMediaUrlValidationError", {}) {
  override get message(): string {
    return "Only media a source control host keeps behind a credential can be fetched with one.";
  }
}

export const AssetAccessError = Schema.Union([
  AssetWorkspaceContextNotFoundError,
  AssetWorkspaceContextResolutionError,
  AssetWorkspaceRootNormalizationError,
  AssetWorkspacePathValidationError,
  AssetPreviewTypeValidationError,
  AssetWorkspaceAssetInspectionError,
  AssetWorkspaceAssetNotFoundError,
  AssetWorkspaceResolutionError,
  AssetAttachmentNotFoundError,
  AssetProjectFaviconResolutionError,
  AssetProjectFaviconInspectionError,
  AssetProjectFaviconNotFoundError,
  AssetSourceControlMediaUrlValidationError,
  AssetSigningKeyLoadError,
]);
export type AssetAccessError = typeof AssetAccessError.Type;

export const ASSET_CREATE_URLS_MAX_BATCH = 64;

export function assetResourceRequiresFilesystemRead(resource: AssetResource): boolean {
  return (
    resource._tag === "workspace-file" ||
    resource._tag === "media-file" ||
    resource._tag === "draft-workspace-file" ||
    (resource._tag === "native-app-icon" && resource.app._tag === "app-path")
  );
}

export const AssetCreateUrlsInput = Schema.Struct({
  resources: Schema.Array(AssetResource).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(ASSET_CREATE_URLS_MAX_BATCH),
  ),
});
export type AssetCreateUrlsInput = typeof AssetCreateUrlsInput.Type;

export const AssetCreateUrlsItem = Schema.Union([
  Schema.TaggedStruct("ok", { value: AssetCreateUrlResult }),
  Schema.TaggedStruct("err", { error: AssetAccessError }),
]);
export type AssetCreateUrlsItem = typeof AssetCreateUrlsItem.Type;

export const AssetCreateUrlsResult = Schema.Struct({
  results: Schema.Array(AssetCreateUrlsItem),
});
export type AssetCreateUrlsResult = typeof AssetCreateUrlsResult.Type;
