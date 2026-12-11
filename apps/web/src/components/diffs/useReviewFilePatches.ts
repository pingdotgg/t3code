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
import { useContext, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { getRenderablePatch, resolveFileDiffPath, type RenderablePatch } from "~/lib/diffRendering";
import { reviewEnvironment } from "~/state/review";

const filePathCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const INITIAL_FILE_COUNT = 4;

export function useReviewFilePatches({
  enabled = true,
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
  const [requested, setRequested] = useState(() => ({ scope, paths: automaticPaths }));
  const previousPaths = requested.scope === scope ? requested.paths : [];
  const paths = [...new Set([...previousPaths, ...automaticPaths])];
  if (requested.scope !== scope || paths.length !== previousPaths.length) {
    setRequested({ scope, paths });
  }
  const queries = enabled
    ? reviewFileQueries({
        environmentId,
        cwd,
        source,
        baseRef,
        ignoreWhitespace,
        previewInput,
        scope,
        requested,
      })
    : [];
  const parsedEntries = queries.map(({ index, target }) => ({
    index,
    atom: parsedPatchAtom(JSON.stringify([theme, target])),
  }));
  const [patchesAtomState, setPatchesAtomState] = useState(() => ({
    entries: parsedEntries,
    atom: makeReviewPatchesAtom(parsedEntries),
  }));
  let queriedPatchesAtom = patchesAtomState.atom;
  if (!sameParsedEntries(patchesAtomState.entries, parsedEntries)) {
    queriedPatchesAtom = makeReviewPatchesAtom(parsedEntries);
    setPatchesAtomState({ entries: parsedEntries, atom: queriedPatchesAtom });
  }
  const livePatches = useAtomValue(queriedPatchesAtom);
  const [retainedPatches, setRetainedPatches] = useState<{
    readonly scope: string;
    readonly patches: typeof livePatches;
  } | null>(null);
  if (
    enabled &&
    source !== null &&
    (retainedPatches?.scope !== scope || retainedPatches.patches !== livePatches)
  ) {
    setRetainedPatches({ scope, patches: livePatches });
  } else if (retainedPatches !== null && (source === null || retainedPatches.scope !== scope)) {
    setRetainedPatches(null);
  }
  const patches =
    !enabled && source !== null && retainedPatches?.scope === scope
      ? retainedPatches.patches
      : livePatches;
  const retry = useStableCallback((path: string) => {
    const files = sortedReviewFiles(source);
    const query = queries.find(({ index }) => files[index]?.path === path)?.query;
    if (query) registry.refresh(query);
  });
  const pendingIndex = files.findIndex((_, index) => {
    const patch = patches.get(index);
    return !patch || patch._tag === "Initial";
  });
  const settledFileCount = source
    ? pendingIndex < 0
      ? files.length
      : pendingIndex
    : preview?.kind === "files"
      ? preview.files.length
      : 0;
  const requestFiles = (indices: number[]) =>
    setRequested((current) => {
      const previous = current.scope === scope ? current.paths : [];
      const added = indices.flatMap((index) => {
        const path = files[index]?.path;
        return path !== undefined && !previous.includes(path) ? [path] : [];
      });
      return added.length === 0 ? current : { scope, paths: [...previous, ...added] };
    });
  // The first unsettled file already requested means a batch is in flight; wait for it.
  const loadNextFiles = useStableCallback(() => {
    if (queries.some(({ index }) => index === settledFileCount)) return;
    requestFiles(Array.from({ length: 4 }, (_, index) => settledFileCount + index));
  });
  const requestFile = useStableCallback((path: string) => {
    requestFiles([files.findIndex((file) => file.path === path)]);
  });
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
  return {
    fileStates,
    isPending:
      enabled &&
      [...livePatches.values()].some((patch) => patch._tag === "Initial" || patch.waiting),
    retry,
    requestFile,
    renderableFiles,
    remainingFileCount: source ? files.length - settledFileCount : 0,
    loadNextFiles,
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
        const currentFile = patch.files[0]!;
        if (
          currentFile.name !== stat.path ||
          (currentFile.prevName ?? null) !== stat.previousPath
        ) {
          const file = { ...currentFile, name: stat.path };
          if (stat.previousPath !== null) file.prevName = stat.previousPath;
          else delete file.prevName;
          patch = { ...patch, files: [file] };
        }
      }
      return { source, patch };
    }),
  );
});

type ParsedPatchAtom = ReturnType<typeof parsedPatchAtom>;
type ParsedPatchResult = Atom.Type<ParsedPatchAtom>;
interface ReviewPatchesEntry {
  readonly index: number;
  readonly atom: ParsedPatchAtom;
}

const EMPTY_REVIEW_PATCHES_ATOM: Atom.Atom<Map<number, ParsedPatchResult>> = Atom.make(
  new Map<number, ParsedPatchResult>(),
);

function makeReviewPatchesAtom(
  entries: ReadonlyArray<ReviewPatchesEntry>,
): Atom.Atom<Map<number, ParsedPatchResult>> {
  if (entries.length === 0) return EMPTY_REVIEW_PATCHES_ATOM;
  return Atom.make((get) => new Map(entries.map(({ index, atom }) => [index, get(atom)])));
}

function sameParsedEntries(
  previous: ReadonlyArray<ReviewPatchesEntry>,
  next: ReadonlyArray<ReviewPatchesEntry>,
): boolean {
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    if (
      previous[index]!.index !== next[index]!.index ||
      previous[index]!.atom !== next[index]!.atom
    ) {
      return false;
    }
  }
  return true;
}
