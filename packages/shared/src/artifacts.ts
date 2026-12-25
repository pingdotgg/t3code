import type { ChatFileAttachment } from "@t3tools/contracts/chatAttachment";
import * as Predicate from "effect/Predicate";

import { filePreviewDelimiter } from "./delimitedPreview.ts";
import { filePreviewKind } from "./filePreview.ts";

export const ARTIFACT_PUBLISH_TOOL_NAME = "t4_artifact_publish";

/** What people call the file, so a library can group and label it. */
export type ArtifactKind =
  | "document"
  | "page"
  | "slides"
  | "spreadsheet"
  | "pdf"
  | "image"
  | "video"
  | "audio"
  | "diagram"
  | "file";

interface ArtifactFileName {
  readonly fileName: string;
  readonly mimeType?: string;
}

const previewFile = (file: ArtifactFileName) => ({
  name: file.fileName,
  ...(file.mimeType === undefined ? {} : { mimeType: file.mimeType }),
});

export function artifactKind(file: ArtifactFileName): ArtifactKind {
  const preview = previewFile(file);
  if (filePreviewDelimiter(preview)) return "spreadsheet";
  switch (filePreviewKind(preview)) {
    case "markdown":
    case "docx":
    case "odt":
    case "rtf":
    case "epub":
      return "document";
    case "html":
      return "page";
    case "pptx":
    case "odp":
      return "slides";
    case "xlsx":
    case "ods":
      return "spreadsheet";
    case "pdf":
      return "pdf";
    case "image":
      return "image";
    case "video":
      return "video";
    case "audio":
      return "audio";
    case "mermaid":
      return "diagram";
    default:
      return "file";
  }
}

/** Whether a person can change it as text. Other formats change by asking, or in another app. */
export function isTextArtifact(file: ArtifactFileName): boolean {
  if (/\.svg$/i.test(file.fileName)) return true;
  switch (filePreviewKind(previewFile(file))) {
    case "markdown":
    case "html":
    case "mermaid":
    case "text":
      return true;
    default:
      return false;
  }
}

/** The part of a publish result that chat clients turn into a card. */
export interface ArtifactReference {
  readonly artifactId: string;
  readonly title: string;
  readonly version: number;
  readonly fileName: string;
  readonly attachmentId: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

const MAX_ID_CHARS = 256;
const MAX_NAME_CHARS = 512;

const boundedText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.length <= max && value.trim() !== "";

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Tool output comes from a provider, so only a complete, bounded reference counts. */
export function readArtifactReference(value: unknown): ArtifactReference | undefined {
  if (!Predicate.isObject(value)) return undefined;
  const { artifactId, title, version, fileName, attachmentId, mimeType, sizeBytes } = value;
  return boundedText(artifactId, MAX_ID_CHARS) &&
    boundedText(title, MAX_NAME_CHARS) &&
    boundedText(fileName, MAX_NAME_CHARS) &&
    boundedText(attachmentId, MAX_ID_CHARS) &&
    boundedText(mimeType, MAX_NAME_CHARS) &&
    isCount(version) &&
    isCount(sizeBytes)
    ? { artifactId, title, version, fileName, attachmentId, mimeType, sizeBytes }
    : undefined;
}

/** The artifact as a file in the chat, for clients that open it in their own file viewer. */
export const artifactAttachment = (artifact: ArtifactReference): ChatFileAttachment => ({
  type: "file",
  id: artifact.attachmentId,
  name: artifact.fileName,
  mimeType: artifact.mimeType,
  sizeBytes: artifact.sizeBytes,
});

export const artifactReferencesEqual = (
  left: ArtifactReference | undefined,
  right: ArtifactReference | undefined,
) =>
  left?.artifactId === right?.artifactId &&
  left?.version === right?.version &&
  left?.title === right?.title &&
  left?.fileName === right?.fileName &&
  left?.attachmentId === right?.attachmentId;
