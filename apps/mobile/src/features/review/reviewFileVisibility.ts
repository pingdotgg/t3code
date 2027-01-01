import { useCallback, useMemo, useState } from "react";

import { updateReviewExpandedFileIds, updateReviewViewedFileIds } from "./reviewState";
import type { ReviewRenderableFile } from "./reviewModel";

// File ids are scoped to one diff text, so a refresh renames every file. Expansion is
// stored by path, which survives a refresh; the occurrence index keeps apart entries
// that share a path, such as the deletion and addition when a file becomes a symlink.
function getReviewFileExpansionKeys(
  files: ReadonlyArray<ReviewRenderableFile>,
): ReadonlyArray<string> {
  const seen = new Map<string, number>();
  return files.map((file) => {
    const occurrence = seen.get(file.path) ?? 0;
    seen.set(file.path, occurrence + 1);
    return `${occurrence}:${file.path}`;
  });
}

function getExpandedReviewFileKeys(
  keys: ReadonlyArray<string>,
  storedKeys: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const stored = new Set(storedKeys);
  return keys.filter((key) => stored.has(key));
}

function getValidReviewFileIds(
  files: ReadonlyArray<ReviewRenderableFile>,
  fileIds: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (fileIds === undefined) {
    return files.map((file) => file.id);
  }

  const fileIdSet = new Set(files.map((file) => file.id));
  return fileIds.filter((id) => fileIdSet.has(id));
}

function getValidExplicitReviewFileIds(
  files: ReadonlyArray<ReviewRenderableFile>,
  fileIds: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (fileIds === undefined) {
    return [];
  }

  return getValidReviewFileIds(files, fileIds);
}

function toggleReviewFileId(fileIds: ReadonlyArray<string>, fileId: string): ReadonlyArray<string> {
  return fileIds.includes(fileId) ? fileIds.filter((id) => id !== fileId) : [...fileIds, fileId];
}

function removeReviewFileId(fileIds: ReadonlyArray<string>, fileId: string): ReadonlyArray<string> {
  return fileIds.includes(fileId) ? fileIds.filter((id) => id !== fileId) : fileIds;
}

// A repository filter shows part of a section; what is stored for the rest of it stays.
function withStoredOutsideView(
  inView: ReadonlyArray<string>,
  stored: ReadonlyArray<string> | undefined,
  next: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (stored === undefined) return next;
  const visible = new Set(inView);
  const outside = stored.filter((entry) => !visible.has(entry));
  return outside.length === 0 ? next : [...outside, ...next];
}

export function useReviewFileVisibility(input: {
  readonly threadKey: string | null;
  readonly sectionId: string | null;
  readonly files: ReadonlyArray<ReviewRenderableFile>;
  /** Every file of the section; `files` is part of it under a repository filter. */
  readonly sectionFiles: ReadonlyArray<ReviewRenderableFile>;
  readonly cachedExpandedFileIds: ReadonlyArray<string> | undefined;
  /** Files start folded, except the one the diff was opened at. */
  readonly startsFolded: boolean;
  readonly openedPath?: string | undefined;
  readonly cachedViewedFileIds: ReadonlyArray<string> | undefined;
}) {
  const {
    cachedExpandedFileIds,
    cachedViewedFileIds,
    files,
    openedPath,
    sectionFiles,
    sectionId,
    startsFolded,
    threadKey,
  } = input;

  const expansionKeys = useMemo(() => getReviewFileExpansionKeys(files), [files]);
  // Nothing stored means every file is as it starts, which the first change has to write down.
  const sectionExpansionKeys = useMemo(() => {
    const keys = getReviewFileExpansionKeys(sectionFiles);
    return startsFolded
      ? keys.filter((_, index) => sectionFiles[index]!.path === openedPath)
      : keys;
  }, [openedPath, sectionFiles, startsFolded]);
  // The opened file shows unfolded over stored folds until the reader's first change here,
  // which stores it with the rest; from then on it folds like any other file.
  const [openedFileStored, setOpenedFileStored] = useState(false);
  const withOpenedFile = useCallback(
    (stored: ReadonlyArray<string> | undefined): ReadonlyArray<string> => {
      if (stored === undefined) return sectionExpansionKeys;
      if (openedPath === undefined || openedFileStored) return stored;
      const openedKeys = getReviewFileExpansionKeys(sectionFiles).filter(
        (_, index) => sectionFiles[index]!.path === openedPath,
      );
      return [...new Set([...stored, ...openedKeys])];
    },
    [openedFileStored, openedPath, sectionExpansionKeys, sectionFiles],
  );
  const updateExpandedKeys = useCallback(
    (update: (expandedKeys: ReadonlyArray<string>) => ReadonlyArray<string>) => {
      if (!threadKey || !sectionId) return;
      updateReviewExpandedFileIds(threadKey, sectionId, (stored) => {
        const existing = withOpenedFile(stored);
        return withStoredOutsideView(
          expansionKeys,
          existing,
          update(getExpandedReviewFileKeys(expansionKeys, existing)),
        );
      });
      if (openedPath !== undefined) setOpenedFileStored(true);
    },
    [expansionKeys, openedPath, sectionId, threadKey, withOpenedFile],
  );
  const expandedFileIds = useMemo(() => {
    const expandedKeys = new Set(
      getExpandedReviewFileKeys(expansionKeys, withOpenedFile(cachedExpandedFileIds)),
    );
    return files
      .filter((_, index) => expandedKeys.has(expansionKeys[index]!))
      .map((file) => file.id);
  }, [cachedExpandedFileIds, expansionKeys, files, withOpenedFile]);
  const viewedFileIds = useMemo(
    () => getValidExplicitReviewFileIds(files, cachedViewedFileIds),
    [cachedViewedFileIds, files],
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
      const key = expansionKeys[files.findIndex((file) => file.id === fileId)];
      if (key === undefined) {
        return;
      }
      updateExpandedKeys((expandedKeys) => toggleReviewFileId(expandedKeys, key));
    },
    [expansionKeys, files, updateExpandedKeys],
  );

  const toggleViewedFile = useCallback(
    (fileId: string) => {
      if (!threadKey || !sectionId) {
        return;
      }

      const shouldCollapse = !viewedFileIds.includes(fileId);
      updateReviewViewedFileIds(threadKey, sectionId, (existing) =>
        withStoredOutsideView(
          files.map((file) => file.id),
          existing,
          toggleReviewFileId(getValidExplicitReviewFileIds(files, existing), fileId),
        ),
      );

      const key = expansionKeys[files.findIndex((file) => file.id === fileId)];
      if (shouldCollapse && key !== undefined) {
        updateExpandedKeys((expandedKeys) => removeReviewFileId(expandedKeys, key));
      }
    },
    [expansionKeys, files, sectionId, threadKey, updateExpandedKeys, viewedFileIds],
  );

  return {
    expandedFileIds,
    viewedFileIds,
    collapsedFileIds,
    toggleExpandedFile,
    toggleViewedFile,
  };
}
