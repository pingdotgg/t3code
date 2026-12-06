import { useCallback, useMemo } from "react";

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
  storedKeys: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (storedKeys === undefined) return keys;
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

export type ReviewInitialTurnFile = { readonly sectionId: string; readonly path: string };

export interface InitialNativeReviewSelection {
  readonly target: ReviewInitialTurnFile;
  readonly fileId: string | null;
  readonly scopeKey: string;
}

export interface InitialReviewFileJumpOptions {
  readonly canConsumeMissing?: boolean;
  readonly isHiddenByFilter?: boolean;
  readonly onRevealHidden?: () => void;
  readonly onMissing?: (target: ReviewInitialTurnFile) => void;
}

export function resolveNativeInitialFileId(input: {
  readonly targetIsSelectedTurn: boolean;
  readonly target: ReviewInitialTurnFile | undefined;
  readonly scopeKey: string;
  readonly files: ReadonlyArray<{ readonly id: string; readonly path: string }>;
  readonly selection: InitialNativeReviewSelection | null;
}): string {
  if (!input.targetIsSelectedTurn || input.target === undefined) {
    return "";
  }
  if (input.selection?.target === input.target) {
    if (input.selection.fileId === null || input.selection.scopeKey !== input.scopeKey) {
      return "";
    }
    return input.files.some((file) => file.id === input.selection!.fileId)
      ? input.selection.fileId
      : "";
  }
  return input.files.find((file) => file.path === input.target!.path)?.id ?? "";
}

export function createInitialReviewFileJump() {
  let consumed: ReviewInitialTurnFile | undefined;
  let revealed: ReviewInitialTurnFile | undefined;
  return (
    target: ReviewInitialTurnFile | undefined,
    resolveFileId: () => string | undefined,
    select: (fileId: string, target: ReviewInitialTurnFile) => void,
    options?: InitialReviewFileJumpOptions,
  ) => {
    if (target === undefined) {
      consumed = undefined;
      revealed = undefined;
    } else if (target !== consumed) {
      const fileId = resolveFileId();
      if (fileId !== undefined) {
        consumed = target;
        revealed = undefined;
        select(fileId, target);
        return;
      }
      if (options?.isHiddenByFilter) {
        if (revealed !== target) {
          revealed = target;
          options.onRevealHidden?.();
        }
        return;
      }
      if (options?.canConsumeMissing) {
        consumed = target;
        revealed = undefined;
        options.onMissing?.(target);
      }
    }
  };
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

  const expansionKeys = useMemo(() => getReviewFileExpansionKeys(files), [files]);
  // Nothing stored means every file is expanded, which the first change has to write down.
  const sectionExpansionKeys = useMemo(
    () => getReviewFileExpansionKeys(sectionFiles),
    [sectionFiles],
  );
  const expandedFileIds = useMemo(() => {
    const expandedKeys = new Set(getExpandedReviewFileKeys(expansionKeys, cachedExpandedFileIds));
    return files
      .filter((_, index) => expandedKeys.has(expansionKeys[index]!))
      .map((file) => file.id);
  }, [cachedExpandedFileIds, expansionKeys, files]);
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
      if (!threadKey || !sectionId) {
        return;
      }

      const key = expansionKeys[files.findIndex((file) => file.id === fileId)];
      if (key === undefined) {
        return;
      }
      updateReviewExpandedFileIds(threadKey, sectionId, (existing = sectionExpansionKeys) =>
        withStoredOutsideView(
          expansionKeys,
          existing,
          toggleReviewFileId(getExpandedReviewFileKeys(expansionKeys, existing), key),
        ),
      );
    },
    [expansionKeys, files, sectionExpansionKeys, sectionId, threadKey],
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
        updateReviewExpandedFileIds(threadKey, sectionId, (existing = sectionExpansionKeys) =>
          withStoredOutsideView(
            expansionKeys,
            existing,
            removeReviewFileId(getExpandedReviewFileKeys(expansionKeys, existing), key),
          ),
        );
      }
    },
    [expansionKeys, files, sectionExpansionKeys, sectionId, threadKey, viewedFileIds],
  );

  return {
    expandedFileIds,
    viewedFileIds,
    collapsedFileIds,
    toggleExpandedFile,
    toggleViewedFile,
  };
}
