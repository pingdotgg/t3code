import type { FileDiffMetadata } from "@pierre/diffs";

import { isMarkdownPreviewFile } from "~/components/files/filePreviewMode";
import { resolveFileDiffPath } from "~/lib/diffRendering";

export interface DiffMarkdownFileContents {
  readonly oldContents: string;
  readonly newContents: string;
}

export function canPreviewDiffMarkdown(fileDiff: FileDiffMetadata): boolean {
  return isMarkdownPreviewFile(resolveFileDiffPath(fileDiff));
}

export function selectDiffMarkdownContents(
  fileDiff: FileDiffMetadata,
  loaded: DiffMarkdownFileContents,
): string {
  return fileDiff.type === "deleted" ? loaded.oldContents : loaded.newContents;
}

export function reconstructMarkdownFromFileDiff(fileDiff: FileDiffMetadata): string {
  const lines = fileDiff.type === "deleted" ? fileDiff.deletionLines : fileDiff.additionLines;
  return lines.join("");
}

export function createPreviewFileDiff(fileDiff: FileDiffMetadata): FileDiffMetadata {
  return {
    ...fileDiff,
    hunks: [],
  };
}
