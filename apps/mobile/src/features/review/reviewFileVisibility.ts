import { reviewFileKeys, resolveReviewFileIds } from "@t3tools/client-runtime/review-diff-reuse";
import { useCallback, useMemo } from "react";

import { updateReviewExpandedFileIds, updateReviewViewedFileIds } from "./reviewState";
import type { ReviewRenderableFile } from "./reviewModel";

function toggleReviewFileId(fileIds: ReadonlyArray<string>, fileId: string): ReadonlyArray<string> {
  return fileIds.includes(fileId) ? fileIds.filter((id) => id !== fileId) : [...fileIds, fileId];
}

function removeReviewFileId(fileIds: ReadonlyArray<string>, fileId: string): ReadonlyArray<string> {
  return fileIds.includes(fileId) ? fileIds.filter((id) => id !== fileId) : fileIds;
}

export function useReviewFileVisibility(input: {
  readonly threadKey: string | null;
  readonly sectionId: string | null;
  readonly files: ReadonlyArray<ReviewRenderableFile>;
  /** Every file of the section; `files` is part of it under a repository filter. */
  readonly sectionFiles: ReadonlyArray<ReviewRenderableFile>;
  readonly cachedExpandedFileIds: ReadonlyArray<string> | undefined;
  readonly cachedViewedFileIds: ReadonlyArray<string> | undefined;
}) {
  const { cachedExpandedFileIds, cachedViewedFileIds, files, sectionFiles, sectionId, threadKey } =
    input;

  const fileKeys = useMemo(() => reviewFileKeys(files), [files]);
  // Nothing stored means every file is expanded, which the first change has to write down.
  const sectionFileKeys = useMemo(() => [...reviewFileKeys(sectionFiles).values()], [sectionFiles]);
  const expandedFileIds = useMemo(
    () =>
      cachedExpandedFileIds === undefined
        ? files.map((file) => file.id)
        : resolveReviewFileIds(fileKeys, cachedExpandedFileIds),
    [cachedExpandedFileIds, fileKeys, files],
  );
  const viewedFileIds = useMemo(
    () => resolveReviewFileIds(fileKeys, cachedViewedFileIds),
    [cachedViewedFileIds, fileKeys],
  );
  const collapsedFileIds = useMemo(() => {
    const expandedFileIdSet = new Set(expandedFileIds);
    return files.reduce<string[]>((fileIds, file) => {
      if (!expandedFileIdSet.has(file.id)) {
        fileIds.push(file.id);
      }
      return fileIds;
    }, []);
  }, [expandedFileIds, files]);

  const toggleExpandedFile = useCallback(
    (fileId: string) => {
      if (!threadKey || !sectionId) {
        return;
      }

      const key = fileKeys.get(fileId);
      if (key === undefined) {
        return;
      }
      updateReviewExpandedFileIds(threadKey, sectionId, (existing = sectionFileKeys) =>
        toggleReviewFileId(existing, key),
      );
    },
    [fileKeys, sectionFileKeys, sectionId, threadKey],
  );

  const toggleViewedFile = useCallback(
    (fileId: string) => {
      if (!threadKey || !sectionId) {
        return;
      }

      const key = fileKeys.get(fileId);
      if (key === undefined) return;

      const shouldCollapse = !viewedFileIds.includes(fileId);
      updateReviewViewedFileIds(threadKey, sectionId, (existing = []) =>
        toggleReviewFileId(existing, key),
      );

      if (shouldCollapse) {
        updateReviewExpandedFileIds(threadKey, sectionId, (existing = sectionFileKeys) =>
          removeReviewFileId(existing, key),
        );
      }
    },
    [fileKeys, sectionFileKeys, sectionId, threadKey, viewedFileIds],
  );

  return {
    expandedFileIds,
    viewedFileIds,
    collapsedFileIds,
    toggleExpandedFile,
    toggleViewedFile,
  };
}
