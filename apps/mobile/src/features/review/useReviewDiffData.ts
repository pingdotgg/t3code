import { msg, useLocale, useMessages } from "gt-react-native";
import { useCallback, useContext, useEffect, useMemo, useState } from "react";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";

import { parseReviewInlineComments, relocateDraftReviewComments } from "./reviewCommentSelection";
import { setComposerDraftContext, setComposerDraftText } from "../../state/use-composer-drafts";
import { getCachedNativeReviewDiffData } from "./nativeReviewDiffAdapter";
import { getCachedReviewParsedDiff } from "./reviewState";
import {
  applyReviewDiffMetadata,
  buildReviewParsedDiff,
  filterReviewParsedDiffToFolder,
  type ReviewParsedDiff,
  type ReviewRenderableFile,
  type ReviewSectionItem,
} from "./reviewModel";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { REVIEW_FILE_GROUP_LIMIT } from "@t3tools/contracts/review";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { createReviewFileRows } from "@t3tools/client-runtime/review-file-rows";
import { reviewFileGroupSize, reviewFilePatchQueries } from "@t3tools/client-runtime/state/review";
import { useEnvironmentServerConfig } from "../../state/entities";
import { reviewEnvironment } from "../../state/review";
import {
  filterPullRequestTestFiles,
  shownPatchIndices,
} from "../pull-requests/pullRequestFileFilters";
import { useHideTestFilesPreference } from "../pull-requests/usePullRequestFileFilter";

const EMPTY_INLINE_REVIEW_COMMENTS = Object.freeze([]);
const NO_REVIEW_FILES: ReadonlyArray<ReviewRenderableFile> = Object.freeze([]);
const reviewFileRow = createReviewFileRows<ReviewRenderableFile>();

function isReviewDiffDebugLoggingEnabled(): boolean {
  return typeof __DEV__ !== "undefined" ? __DEV__ : false;
}

function logReviewDiffDiagnostic(message: string, details?: Record<string, unknown>): void {
  if (!isReviewDiffDebugLoggingEnabled()) {
    return;
  }

  if (details) {
    console.log(`[review-sheet] ${message}`, details);
    return;
  }

  console.log(`[review-sheet] ${message}`);
}

function formatHeaderDiffSummary(
  parsedDiff: ReviewParsedDiff,
  files?: ReviewSectionItem["files"],
): {
  readonly additions: string | null;
  readonly deletions: string | null;
} {
  if (files) {
    return {
      additions: `+${formatDiffCount(files.reduce((total, file) => total + file.additions, 0))}`,
      deletions: `−${formatDiffCount(files.reduce((total, file) => total + file.deletions, 0))}`,
    };
  }
  if (parsedDiff.kind !== "files") return { additions: null, deletions: null };
  return {
    additions: `+${formatDiffCount(parsedDiff.additions)}`,
    deletions: `−${formatDiffCount(parsedDiff.deletions)}`,
  };
}

const EMPTY_REVIEW_FILES: ReadonlyArray<ReviewRenderableFile> = [];

export function useReviewDiffData(input: {
  readonly threadKey: string | null;
  readonly environmentId: EnvironmentId | undefined;
  readonly cwd: string | null;
  readonly selectedSection: ReviewSectionItem | null;
  readonly draftMessage: string;
  readonly draftContext: OrchestrationMessageContext | undefined;
  /** Shows one folder of a turn's patch; `folders` lists every folder, NUL-separated. */
  readonly repositoryFilter: { readonly folder: string; readonly folders: string } | null;
  /** A file kept even when test files are hidden, as the one a file link opened. */
  readonly includePath?: string | undefined;
}) {
  const { draftMessage, draftContext, selectedSection, threadKey } = input;
  const messages = useMessages();
  const locale = useLocale();
  const selectedSectionId = selectedSection?.id ?? null;
  const source = selectedSection?.source;
  const lazySource = source?.truncated && source.files ? source : null;
  const sectionDiff: ReviewParsedDiff = lazySource
    ? { kind: "empty" }
    : getCachedReviewParsedDiff({
        threadKey,
        sectionId: selectedSection?.id ?? null,
        diff: selectedSection?.diff,
        resolve: messages,
        locale,
      });
  const repositoryFolder = input.repositoryFilter?.folder ?? null;
  const repositoryFolders = input.repositoryFilter?.folders ?? "";
  const previewDiff = useMemo(
    () =>
      repositoryFolder === null
        ? sectionDiff
        : filterReviewParsedDiffToFolder(
            sectionDiff,
            repositoryFolder,
            repositoryFolders.split("\0"),
          ),
    [sectionDiff, repositoryFolder, repositoryFolders],
  );
  const registry = useContext(RegistryContext);
  const { environmentId, cwd } = input;
  const scope = JSON.stringify([environmentId, cwd, lazySource?.kind, source?.baseRef]);
  const readsGroups =
    useEnvironmentServerConfig(environmentId ?? null)?.environment.capabilities.reviewFileGroups ===
    true;
  const hideTestFilesPreference = useHideTestFilesPreference();
  const { hideTestFiles } = hideTestFilesPreference;
  const lazyFiles = lazySource?.files;
  const seedIndices = useMemo(
    () => shownPatchIndices(lazyFiles ?? [], hideTestFiles, null),
    [lazyFiles, hideTestFiles],
  );
  const [requested, setRequested] = useState<{ scope: string; indices: number[] }>({
    scope,
    indices: [],
  });
  const indices = useMemo(
    () => new Set([...seedIndices, ...(requested.scope === scope ? requested.indices : [])]),
    [requested, scope, seedIndices],
  );
  const queryAt = useMemo(
    () =>
      !environmentId || !cwd || !lazySource
        ? null
        : reviewFilePatchQueries(reviewEnvironment.diffFilePatch, {
            environmentId,
            files: lazySource.files ?? [],
            sourceKind: lazySource.kind,
            input: {
              cacheKey: scope,
              // Newer preview revisions refresh patches read under an older one.
              preview: { cwd, sourceKind: lazySource.kind },
              request: {
                cwd,
                ...(lazySource.baseRef ? { baseRef: lazySource.baseRef } : {}),
                ...(lazySource.mergeBase ? { mergeBase: lazySource.mergeBase } : {}),
              },
            },
          }),
    [environmentId, cwd, lazySource, scope],
  );
  const queries = useMemo(
    () =>
      queryAt
        ? (lazyFiles ?? []).map((_, index) => (indices.has(index) ? queryAt(index) : null))
        : [],
    [queryAt, lazyFiles, indices],
  );
  const parsedQuery = useMemo(
    () =>
      Atom.family((query: ReturnType<typeof reviewEnvironment.diffFilePatch>) =>
        Atom.map(query, (result) =>
          AsyncResult.map(result, (source) => ({
            source,
            parsed: buildReviewParsedDiff(source.diff, source.diffHash, messages),
          })),
        ),
      ),
    [messages],
  );
  const patches = useAtomValue(
    useMemo(
      () => Atom.make((get) => queries.map((query) => (query ? get(parsedQuery(query)) : null))),
      [queries, parsedQuery],
    ),
  );
  const loadVisibleFile = useCallback(
    (fileId: string | null, retry = false) => {
      const index =
        fileId === null
          ? (seedIndices[0] ?? -1)
          : (lazySource?.files?.findIndex((file) => file.path === fileId) ?? -1);
      if (index < 0) return;
      setRequested((current) => {
        const previous = current.scope === scope ? current.indices : [];
        const files = lazyFiles ?? [];
        const nearby = shownPatchIndices(files, hideTestFiles, index);
        const missing = nearby.find(
          (next) => !seedIndices.includes(next) && !previous.includes(next),
        );
        // One read of many files takes about the time of one, so the reader does not wait at each.
        const upcoming =
          readsGroups && missing !== undefined
            ? shownPatchIndices(files, hideTestFiles, missing, REVIEW_FILE_GROUP_LIMIT)
            : [];
        const size = reviewFileGroupSize(upcoming.map((next) => files[next]!));
        const wanted = new Set([...nearby, ...upcoming.slice(0, size)]);
        const added = [...wanted].filter((next) => !previous.includes(next));
        return added.length === 0 ? current : { scope, indices: [...previous, ...added] };
      });
      if (retry && patches[index]?._tag === "Failure" && queries[index])
        registry.refresh(queries[index]);
    },
    [
      lazySource,
      lazyFiles,
      scope,
      patches,
      queries,
      registry,
      seedIndices,
      hideTestFiles,
      readsGroups,
    ],
  );
  const parsedDiff = useMemo<ReviewParsedDiff>(() => {
    if (!lazySource?.files) return applyReviewDiffMetadata(previewDiff, selectedSection, messages);
    const files = lazySource.files.map((stat, index) =>
      reviewFileRow({
        stat,
        diffHash: lazySource.diffHash,
        patch: patches[index],
        locale,
        notice: (notice) => {
          switch (notice) {
            case "loading":
              return messages(msg("Loading diff…"));
            case "failed":
              return messages(msg("Could not load diff. Select the file to retry."));
            case "truncated":
              return messages(
                msg("File preview exceeds the size limit. Counts include all changes."),
              );
            case "unavailable":
              return messages(msg("Could not display file preview."));
          }
        },
      }),
    );
    return {
      kind: "files",
      files,
      fileCount: files.length,
      additions: files.reduce((total, file) => total + file.additions, 0),
      deletions: files.reduce((total, file) => total + file.deletions, 0),
      notice: null,
    };
  }, [lazySource, previewDiff, selectedSection, patches, messages, locale]);
  const headerDiffSummary = useMemo(
    () => formatHeaderDiffSummary(parsedDiff, selectedSection?.files),
    [parsedDiff, selectedSection?.files],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queued comments live in the composer draft; a refreshed diff moves the lines they quote, so their chip, range and excerpt follow
  useEffect(() => {
    if (!threadKey || !selectedSectionId || parsedDiff.kind !== "files") return;
    const moved = relocateDraftReviewComments(
      draftMessage,
      draftContext,
      selectedSectionId,
      parsedDiff.files,
    );
    if (!moved) return;
    setComposerDraftContext(threadKey, moved.context);
    setComposerDraftText(threadKey, moved.text);
  }, [draftContext, draftMessage, parsedDiff, selectedSectionId, threadKey]);
  const inlineReviewComments = parseReviewInlineComments(draftMessage, draftContext, messages);
  const selectedSectionInlineComments = useMemo(() => {
    if (!selectedSectionId || inlineReviewComments.length === 0) {
      return EMPTY_INLINE_REVIEW_COMMENTS;
    }
    return inlineReviewComments.filter(
      (comment) => comment.sectionId === selectedSectionId && comment.text.trim().length > 0,
    );
  }, [inlineReviewComments, selectedSectionId]);
  const { includePath } = input;
  const shownDiff = useMemo(
    () => filterPullRequestTestFiles(parsedDiff, hideTestFiles, includePath),
    [parsedDiff, hideTestFiles, includePath],
  );
  const fileFilter = {
    ...hideTestFilesPreference,
    parsed: shownDiff,
    hiddenCount:
      parsedDiff.kind === "files" && shownDiff.kind === "files"
        ? parsedDiff.fileCount - shownDiff.fileCount
        : 0,
  };
  const nativeReviewDiffData = getCachedNativeReviewDiffData({
    parsedDiff: fileFilter.parsed,
    comments: selectedSectionInlineComments,
    locale,
    resolve: messages,
  });
  const pendingReviewCommentCount = inlineReviewComments.length;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records review perf marks and diagnostic logs once a parsed diff has committed
  useEffect(() => {
    if (parsedDiff.kind !== "files") {
      return;
    }

    logReviewDiffDiagnostic("parsed diff files", {
      selectedSectionId: selectedSection?.id ?? null,
      fileCount: parsedDiff.fileCount,
      renderableFileCount: parsedDiff.files.length,
    });
  }, [parsedDiff, selectedSection?.id]);

  return {
    parsedDiff: fileFilter.parsed,
    allFiles: parsedDiff.kind === "files" ? parsedDiff.files : EMPTY_REVIEW_FILES,
    fileFilter,
    /** The section's files before the repository filter. */
    sectionFiles:
      sectionDiff.kind === "files"
        ? sectionDiff.files
        : parsedDiff.kind === "files"
          ? parsedDiff.files
          : NO_REVIEW_FILES,
    loadVisibleFile,
    isPending: patches.some((patch) => patch?._tag === "Initial" || patch?.waiting),
    headerDiffSummary,
    nativeReviewDiffData,
    pendingReviewCommentCount,
  };
}
