import type { AssetResource } from "@t3tools/contracts/assets";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  audioMimeTypeFromExtension,
  mediaMimeType,
  mediaMimeTypeFromExtension,
} from "@t3tools/shared/mediaPreview";

import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
  type MarkdownImageSource,
} from "./markdownImages.ts";
import { fileBasename } from "@t3tools/shared/path";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { splitMarkdownLinkSearchAndHash } from "@t3tools/shared/markdownLinks";
import {
  mediaFileReference,
  mediaReferenceFileName,
  mediaUrlReference,
  type MediaReference,
} from "./mediaReference.ts";

export type MediaSourceResource = Extract<
  AssetResource,
  { readonly _tag: "media-file" | "draft-workspace-file" }
>;

/**
 * A host file that markdown shows, asked for through its thread or, for markdown with no thread
 * (a task's output), through the workspace it was written for.
 */
export function markdownFileResource(
  threadId: ThreadId | undefined,
  workspaceRoot: string | null | undefined,
  path: string,
): MediaSourceResource | null {
  if (threadId !== undefined) return { _tag: "media-file", threadId, path };
  return workspaceRoot ? { _tag: "draft-workspace-file", cwd: workspaceRoot, path } : null;
}

export type ResolvedMediaSource = {
  readonly kind: "image" | "video";
  readonly mimeType: string;
  readonly name: string;
  readonly reference?: MediaReference;
  readonly srcFragment: string;
} & (
  | {
      readonly access: "direct";
      readonly uri: string;
    }
  | {
      readonly access: "environment";
      readonly resource: MediaSourceResource;
    }
  | {
      readonly access: "unavailable";
    }
);

export interface ResolveMediaSourceInput {
  /** Without a thread, files load through `workspaceRoot`. */
  readonly threadId: ThreadId | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly resolvedFilePath?: string | undefined;
  /** Image syntax can target an endpoint without a recognizable extension. */
  readonly imageEmbed?: boolean | undefined;
}

function classify(source: string, input: ResolveMediaSourceInput): MarkdownImageSource {
  return input.resolvedFilePath === undefined
    ? classifyMarkdownImageSource(source, input.workspaceRoot)
    : { _tag: "WorkspaceFile", path: input.resolvedFilePath };
}

export function resolveMediaSource(
  source: string,
  input: ResolveMediaSourceInput,
): ResolvedMediaSource | null {
  const classified = classify(source, input);
  if (classified._tag === "Blocked") return null;

  const path =
    classified._tag === "Direct"
      ? splitMarkdownLinkSearchAndHash(classified.uri).path
      : splitFilePathPosition(classified.path).path;
  // Local paths have already been decoded. Do not interpret literal #, ?, or % characters again.
  // A data URI carries no file name; its last path segment is the payload.
  const basename = /^data:/i.test(path) ? "" : fileBasename(path);
  const extensionIndex = basename.lastIndexOf(".");
  const detectedMimeType =
    classified._tag === "Direct"
      ? mediaMimeType(classified.uri)
      : extensionIndex < 0
        ? null
        : (mediaMimeTypeFromExtension(basename.slice(extensionIndex)) ??
          audioMimeTypeFromExtension(basename.slice(extensionIndex)));
  const mimeType = detectedMimeType ?? (input.imageEmbed ? "image/*" : null);
  if (mimeType === null || mimeType.startsWith("audio/")) return null;
  const kind = mimeType.startsWith("video/") ? "video" : "image";

  const reference =
    classified._tag === "Direct"
      ? mediaUrlReference(classified.uri)
      : mediaFileReference(path, input.workspaceRoot);
  const name = (reference && mediaReferenceFileName(reference)) || basename || kind;
  const common = {
    kind,
    mimeType,
    name,
    ...(reference ? { reference } : {}),
    srcFragment: markdownImageSourceFragment(source),
  } as const;

  if (classified._tag === "Direct") {
    return { ...common, access: "direct", uri: classified.uri };
  }
  const resource = markdownFileResource(input.threadId, input.workspaceRoot, path);
  if (resource === null) return { ...common, access: "unavailable" };
  return {
    ...common,
    access: "environment",
    resource:
      resource._tag === "media-file" && classified.relative
        ? { ...resource, hostOnly: true as const }
        : resource,
  };
}
