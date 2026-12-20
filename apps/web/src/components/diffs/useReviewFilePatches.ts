import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type {
  EnvironmentId,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  getRenderablePatch,
  resolveFileDiffPath,
  retainedReviewFile,
  retainLoadedReviewFiles,
  type RenderablePatch,
} from "~/lib/diffRendering";
import { reviewEnvironment } from "~/state/review";

const EMPTY_RETAINED_FILES: ReadonlyMap<string, FileDiffMetadata> = new Map();

const filePathCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const FILE_BATCH_SIZE = 4;

export function useReviewFilePatches({
  enabled = true,
  reviewKey,
  environmentId,
  cwd,
  source,
  baseRef,
  ignoreWhitespace,
  theme,
  previewInput,
  preview,
}: {
  enabled?: boolean;
  reviewKey: string | null;
  environmentId: EnvironmentId | undefined;
  cwd: string | undefined;
  source: ReviewDiffPreviewSource | null;
  baseRef: string | null;
  ignoreWhitespace: boolean;
  theme: "light" | "dark";
  /** The preview the file list came from; a newer revision of it refreshes loaded patches. */
  previewInput: ReviewDiffPreviewInput | undefined;
  preview: RenderablePatch | null;
}) {
  const registry = useContext(RegistryContext);
  // A refresh of the same review keeps its family; only the diff hash changes the scope.
  const family = JSON.stringify([
    reviewKey,
    environmentId,
    cwd,
    source?.id,
    source?.kind,
    source?.baseRef,
    source?.headRef,
    baseRef,
    ignoreWhitespace,
  ]);
  const scope = JSON.stringify([family, source?.diffHash]);
  const files = sortedReviewFiles(source);
  const automaticPaths = files.slice(0, FILE_BATCH_SIZE).map((file) => file.path);
  const [retained, setRetained] = useState(() => ({
    family,
    source,
    byKey: EMPTY_RETAINED_FILES,
  }));
  const previousByKey = retained.family === family ? retained.byKey : EMPTY_RETAINED_FILES;
  const previousByPath = new Map<string, FileDiffMetadata[]>();
  for (const file of previousByKey.values()) {
    const path = resolveFileDiffPath(file);
    const entries = previousByPath.get(path) ?? [];
    entries.push(file);
    previousByPath.set(path, entries);
  }
  const [requested, setRequested] = useState(() => ({ family, paths: automaticPaths }));
  const previousPaths = requested.family === family ? requested.paths : [];
  const paths = new Set([...previousPaths, ...automaticPaths, ...previousByPath.keys()]);
  if (requested.family !== family || paths.size !== previousPaths.length) {
    setRequested({ family, paths: [...paths] });
  }
  const queryAt = (index: number) => {
    const file = files[index];
    if (!enabled || !environmentId || !cwd || !source || !file) return null;
    const target: ReviewPatchTarget = {
      environmentId,
      input: {
        cacheKey: scope,
        ...(previewInput ? { preview: previewInput } : {}),
        request: {
          cwd,
          ...(baseRef ? { baseRef } : {}),
          ...(source.kind === "commit" ? { commitSha: source.id } : {}),
          ...(source.mergeBase ? { mergeBase: source.mergeBase } : {}),
          ignoreWhitespace,
          file: {
            path: file.path,
            previousPath: file.previousPath,
            ...(file.changeType ? { changeType: file.changeType } : {}),
            sourceKind: source.kind,
          },
        },
      },
    };
    return { index, target, query: reviewEnvironment.diffFilePatch(target) };
  };
  const queries = files.flatMap((file, index) => {
    const query = paths.has(file.path) ? queryAt(index) : null;
    return query ? [query] : [];
  });
  const queriedPatchesAtom = reviewPatchesAtom(
    JSON.stringify([theme, queries.map(({ index, target }) => [index, target])]),
  );
  const livePatches = useAtomValue(queriedPatchesAtom);
  const [retainedPatches, setRetainedPatches] = useState<{
    readonly family: string;
    readonly patches: typeof livePatches;
  } | null>(null);
  if (
    enabled &&
    source !== null &&
    (retainedPatches?.family !== family || retainedPatches.patches !== livePatches)
  ) {
    setRetainedPatches({ family, patches: livePatches });
  } else if (retainedPatches !== null && (source === null || retainedPatches.family !== family)) {
    setRetainedPatches(null);
  }
  const patches =
    !enabled && source !== null && retainedPatches?.family === family
      ? retainedPatches.patches
      : livePatches;
  const retry = useStableCallback((path: string) => {
    const query = queries.find(({ index }) => files[index]?.path === path)?.query;
    if (query) registry.refresh(query);
  });
  const renderableFiles = source
    ? files.flatMap((file, index): FileDiffMetadata[] => {
        const result = patches.get(index);
        // A failed refresh shows the file's error, not its last patch as if it were current.
        const loaded =
          result?._tag === "Success" && result.value.patch?.kind === "files"
            ? result.value.patch.files.filter(
                (candidate) => resolveFileDiffPath(candidate) === file.path,
              )
            : [];
        if (loaded.length > 0) return loaded;
        // While a refresh reloads a file, keep showing what it showed before.
        const pending =
          result === undefined ||
          result._tag === "Initial" ||
          (result._tag === "Success" && result.waiting);
        const previous = pending ? previousByPath.get(file.path) : undefined;
        return (previous ?? [undefined]).map((previous) =>
          retainedReviewFile({
            loaded: null,
            previous,
            sameFamily: true,
            pending,
            placeholder: {
              name: file.path,
              ...(file.previousPath ? { prevName: file.previousPath } : {}),
              type: file.changeType ?? (file.previousPath ? "rename-changed" : "change"),
              hunks: [],
              additionLines: [],
              deletionLines: [],
              additionCharacterCount: 0,
              deletionCharacterCount: 0,
              splitLineCount: 0,
              unifiedLineCount: 0,
              isPartial: true,
              cacheKey: `${scope}:${file.path}:pending`,
            },
          }),
        );
      })
    : (preview?.kind === "files" ? preview.files : []).toSorted((a, b) =>
        filePathCollator.compare(resolveFileDiffPath(a), resolveFileDiffPath(b)),
      );
  const nextRetained = source
    ? retainLoadedReviewFiles(previousByKey, renderableFiles)
    : EMPTY_RETAINED_FILES;
  if (retained.family !== family || retained.source !== source || retained.byKey !== nextRetained) {
    setRetained({ family, source, byKey: nextRetained });
  }
  const retainedPaths = new Set(
    renderableFiles.filter((file) => !file.cacheKey?.endsWith(":pending")).map(resolveFileDiffPath),
  );
  const readyFilePaths = new Set(
    files
      .filter((file, index) => {
        const patch = patches.get(index);
        return (patch !== undefined && patch._tag !== "Initial") || retainedPaths.has(file.path);
      })
      .map((file) => file.path),
  );
  const pendingIndex = files.findIndex((file) => !readyFilePaths.has(file.path));
  const settledFileCount = source
    ? pendingIndex < 0
      ? files.length
      : pendingIndex
    : preview?.kind === "files"
      ? preview.files.length
      : 0;
  const fileStates = new Map(
    files.map((file, index) => {
      const patch = patches.get(index);
      return [
        file.path,
        {
          error:
            patch?._tag === "Failure" ||
            (patch?._tag === "Success" &&
              !patch.waiting &&
              (patch.value.patch?.kind !== "files" ||
                !patch.value.patch.files.some(
                  (candidate) => resolveFileDiffPath(candidate) === file.path,
                ))),
          truncated: patch?._tag === "Success" && patch.value.source.truncated,
        },
      ] as const;
    }),
  );
  const requestFiles = (added: string[]) =>
    setRequested((current) => {
      const previous = current.family === family ? current.paths : [];
      const next = new Set([...previous, ...added]);
      return next.size === previous.length ? current : { family, paths: [...next] };
    });
  // The first unsettled file already requested means a batch is in flight; wait for it.
  const loadNextFiles = useStableCallback((mode?: "restore") => {
    if (queries.some(({ index }) => index === settledFileCount)) return;
    let end = settledFileCount + FILE_BATCH_SIZE;
    if (mode === "restore") {
      // Post-render restore requests are synchronous. Double the loaded prefix while patches
      // are cached, or a deep scroll can exhaust React's update depth four files at a time.
      end = settledFileCount;
      while (end < settledFileCount * 2) {
        const next = queryAt(end);
        if (!next) break;
        if (registry.get(next.query)._tag === "Initial") {
          end += FILE_BATCH_SIZE;
          break;
        }
        end++;
      }
    }
    if (end > settledFileCount)
      requestFiles(files.slice(settledFileCount, end).map((file) => file.path));
  });
  const requestFile = useStableCallback((path: string) => {
    if (files.some((file) => file.path === path)) requestFiles([path]);
  });
  return {
    scope,
    family,
    fileStates,
    isPending:
      enabled &&
      [...livePatches.values()].some((patch) => patch._tag === "Initial" || patch.waiting),
    retry,
    requestFile,
    readyFilePaths,
    renderableFiles,
    remainingFileCount: source ? files.length - settledFileCount : 0,
    loadNextFiles,
  };
}

function sortedReviewFiles(source: ReviewDiffPreviewSource | null) {
  return source?.files?.toSorted((a, b) => filePathCollator.compare(a.path, b.path)) ?? [];
}

type ReviewPatchTarget = Parameters<typeof reviewEnvironment.diffFilePatch>[0];

const parsedPatchAtom = Atom.family((key: string) => {
  const [theme, target] = JSON.parse(key) as ["light" | "dark", ReviewPatchTarget];
  return Atom.map(reviewEnvironment.diffFilePatch(target), (result) =>
    AsyncResult.map(result, (source) => {
      let patch = getRenderablePatch(source.diff, `diff-panel:${theme}`, {
        compactPartialHunkOffsets: true,
      });
      if (patch?.kind === "files" && patch.files.length === 1 && source.files?.length === 1) {
        const stat = source.files[0]!;
        const file = { ...patch.files[0]!, name: stat.path };
        if (stat.previousPath !== null) file.prevName = stat.previousPath;
        else delete file.prevName;
        patch = { ...patch, files: [file] };
      }
      return { source, patch };
    }),
  );
});

const reviewPatchesAtom = Atom.family((key: string) => {
  const [theme, entries] = JSON.parse(key) as [
    "light" | "dark",
    ReadonlyArray<readonly [number, ReviewPatchTarget]>,
  ];
  const parsed = entries.map(
    ([index, target]) => [index, parsedPatchAtom(JSON.stringify([theme, target]))] as const,
  );
  return Atom.make((get) => new Map(parsed.map(([index, atom]) => [index, get(atom)])));
});
