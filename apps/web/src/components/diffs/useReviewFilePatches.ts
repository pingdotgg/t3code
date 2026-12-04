import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type {
  EnvironmentId,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useEffect, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getRenderablePatch, resolveFileDiffPath, type RenderablePatch } from "~/lib/diffRendering";
import { reviewEnvironment } from "~/state/review";
import { pickPrefetchPaths, prefetchOrder } from "./reviewPatchPrefetch";

const filePathCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const INITIAL_FILE_COUNT = 4;

export interface ReviewPatchPrefetch {
  /** The file in view; background reads spread out from it. */
  readonly anchor: string | null;
  /** A file the user is about to open, such as the hovered one; read next, whatever its size. */
  readonly urgent: string | null;
  /** Files the panel shows; the rest wait until they are shown or asked for. */
  readonly includes: (path: string) => boolean;
}

export function useReviewFilePatches({
  environmentId,
  cwd,
  source,
  baseRef,
  ignoreWhitespace,
  theme,
  previewInput,
  preview,
  prefetch,
}: {
  environmentId: EnvironmentId | undefined;
  cwd: string | undefined;
  source: ReviewDiffPreviewSource | null;
  baseRef: string | null;
  ignoreWhitespace: boolean;
  theme: "light" | "dark";
  /** The preview the file list came from; a newer revision of it refreshes loaded patches. */
  previewInput: ReviewDiffPreviewInput | undefined;
  preview: RenderablePatch | null;
  /** Background reads; null pauses them, such as while the panel is hidden. */
  prefetch: ReviewPatchPrefetch | null;
}) {
  const registry = useContext(RegistryContext);
  const scope = JSON.stringify([
    environmentId,
    cwd,
    source?.kind,
    source?.baseRef,
    source?.headRef,
    baseRef,
    ignoreWhitespace,
  ]);
  const files = sortedReviewFiles(source);
  const automaticPaths = files.slice(0, INITIAL_FILE_COUNT).map((file) => file.path);
  const [requested, setRequested] = useState(() => ({
    scope,
    paths: automaticPaths,
    prefetched: [] as string[],
  }));
  const previousPaths = requested.scope === scope ? requested.paths : [];
  const paths = [...new Set([...previousPaths, ...automaticPaths])];
  if (requested.scope !== scope || paths.length !== previousPaths.length) {
    setRequested({
      scope,
      paths,
      prefetched: requested.scope === scope ? requested.prefetched : [],
    });
  }
  const queries = reviewFileQueries({
    environmentId,
    cwd,
    source,
    baseRef,
    ignoreWhitespace,
    previewInput,
    scope,
    requested,
  });
  const queriedPatchesAtom = reviewPatchesAtom(
    JSON.stringify([theme, queries.map(({ index, target }) => [index, target])]),
  );
  const patches = useAtomValue(queriedPatchesAtom);
  const retry = useStableCallback((path: string) => {
    const files = sortedReviewFiles(source);
    const query = queries.find(({ index }) => files[index]?.path === path)?.query;
    if (query) registry.refresh(query);
  });
  const isUnsettled = (index: number) => {
    const patch = patches.get(index);
    return !patch || patch._tag === "Initial";
  };
  const requestFiles = (indices: number[], background = false) =>
    setRequested((current) => {
      const previous = current.scope === scope ? current.paths : [];
      const added = indices.flatMap((index) => {
        const path = files[index]?.path;
        return path !== undefined && !previous.includes(path) ? [path] : [];
      });
      if (added.length === 0) return current;
      const prefetched = current.scope === scope ? current.prefetched : [];
      return {
        scope,
        paths: [...previous, ...added],
        prefetched: background ? [...prefetched, ...added] : prefetched,
      };
    });
  const requestFile = (path: string) =>
    requestFiles([files.findIndex((file) => file.path === path)]);

  const indexByPath = new Map(files.map((file, index) => [file.path, index]));
  const lineCountByPath = new Map(
    files.map((file) => [file.path, file.additions + file.deletions]),
  );
  const requestedPaths = new Set(previousPaths);
  const inFlight = queries.filter(({ index }) => isUnsettled(index)).length;
  const prefetchPicks =
    source && prefetch
      ? pickPrefetchPaths({
          order: prefetchOrder(
            files.map((file) => file.path),
            prefetch.anchor,
          ).filter(prefetch.includes),
          urgent: prefetch.urgent,
          requested: requestedPaths,
          inFlight,
          lineCount: (path) => lineCountByPath.get(path) ?? 0,
        })
      : [];
  const requestPrefetch = useStableCallback((paths: ReadonlyArray<string>) =>
    requestFiles(
      paths.flatMap((path) => {
        const index = indexByPath.get(path);
        return index === undefined ? [] : [index];
      }),
      true,
    ),
  );
  const prefetchKey = prefetchPicks.join("\n");
  // A read answered from cache settles in the render that requests it, so requesting during
  // render could chain past React's re-render limit; each commit asks for the next picks instead.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the next background patches once the patch atoms report free read slots
  useEffect(() => {
    if (prefetchKey.length > 0) requestPrefetch(prefetchKey.split("\n"));
  }, [prefetchKey, requestPrefetch]);

  const renderableFiles = source
    ? files.flatMap((file, index): FileDiffMetadata[] => {
        const result = patches.get(index);
        const value = result && Option.getOrUndefined(AsyncResult.value(result));
        if (value?.patch?.kind === "files") {
          const loaded = value.patch.files.filter(
            (candidate) => resolveFileDiffPath(candidate) === file.path,
          );
          if (loaded.length > 0) return loaded;
        }
        return [
          {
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
        ];
      })
    : (preview?.kind === "files" ? preview.files : []).toSorted((a, b) =>
        filePathCollator.compare(resolveFileDiffPath(a), resolveFileDiffPath(b)),
      );
  const fileStates = new Map(
    files.map((file, index) => {
      const patch = patches.get(index);
      return [
        file.path,
        {
          error:
            patch?._tag === "Failure" ||
            (patch?._tag === "Success" &&
              (patch.value.patch?.kind !== "files" ||
                !patch.value.patch.files.some(
                  (candidate) => resolveFileDiffPath(candidate) === file.path,
                ))),
          truncated: patch?._tag === "Success" && patch.value.source.truncated,
        },
      ] as const;
    }),
  );
  // Background reads are not a refresh the user asked for, so they leave the refresh state alone.
  const backgroundPaths = new Set(requested.scope === scope ? requested.prefetched : []);
  return {
    fileStates,
    isPending: queries.some(
      ({ index }) =>
        patches.get(index)?.waiting === true ||
        (isUnsettled(index) && !backgroundPaths.has(files[index]?.path ?? "")),
    ),
    isLoadingInBackground: inFlight > 0 || prefetchPicks.length > 0,
    retry,
    requestFile,
    renderableFiles,
  };
}

function reviewFileQueries({
  environmentId,
  cwd,
  source,
  baseRef,
  ignoreWhitespace,
  previewInput,
  scope,
  requested,
}: {
  environmentId: EnvironmentId | undefined;
  cwd: string | undefined;
  source: ReviewDiffPreviewSource | null;
  baseRef: string | null;
  ignoreWhitespace: boolean;
  previewInput: ReviewDiffPreviewInput | undefined;
  scope: string;
  requested: { scope: string; paths: string[] };
}) {
  const files = sortedReviewFiles(source);
  const paths = new Set([
    ...files.slice(0, INITIAL_FILE_COUNT).map((file) => file.path),
    ...(requested.scope === scope ? requested.paths : []),
  ]);
  const queries =
    !environmentId || !cwd || !source
      ? []
      : files
          .flatMap((file, index) => (paths.has(file.path) ? [{ file, index }] : []))
          .map(({ file, index }) => {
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
          });
  return queries;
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
