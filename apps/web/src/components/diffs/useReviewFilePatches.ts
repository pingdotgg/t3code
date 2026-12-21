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
const FILE_BATCH_SIZE = 4;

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
  const [selector] = useState(createReviewPatchSelector);
  const rows = selector.rows(source, scope);
  const files = rows.files;
  const automaticPaths = files.slice(0, FILE_BATCH_SIZE).map((file) => file.path);
  const [requested, setRequested] = useState(() => ({ scope, paths: automaticPaths }));
  const previousPaths = requested.scope === scope ? requested.paths : [];
  const paths = new Set([...previousPaths, ...automaticPaths]);
  if (requested.scope !== scope || paths.size !== previousPaths.length) {
    setRequested({ scope, paths: [...paths] });
  }
  const queryAt = selector.queries(
    rows,
    enabled && environmentId && cwd && source
      ? {
          environmentId,
          cwd,
          source,
          scope,
          baseRef,
          ignoreWhitespace,
          previewInput,
        }
      : null,
  );
  const selection = selector.selection(
    rows,
    queryAt,
    paths.size === previousPaths.length ? previousPaths : [...paths],
    theme,
  );
  const queriedPatchesAtom = selection.atom;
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
    const index = selection.indices.find((index) => files[index]?.path === path);
    const query = index === undefined ? null : queryAt(index);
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
  const requestFiles = (added: string[]) =>
    setRequested((current) => {
      const previous = current.scope === scope ? current.paths : [];
      const next = new Set([...previous, ...added]);
      return next.size === previous.length ? current : { scope, paths: [...next] };
    });
  // The first unsettled file already requested means a batch is in flight; wait for it.
  const loadNextFiles = useStableCallback((mode?: "restore") => {
    if (selection.indices.includes(settledFileCount)) return;
    let end = settledFileCount + FILE_BATCH_SIZE;
    if (mode === "restore") {
      // Post-render restore requests are synchronous. Double the loaded prefix while patches
      // are cached, or a deep scroll can exhaust React's update depth four files at a time.
      end = settledFileCount;
      while (end < settledFileCount * 2) {
        const next = queryAt(end);
        if (!next) break;
        if (registry.get(next)._tag === "Initial") {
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
        return [rows.pending[index]!];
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

type ReviewPatchTarget = Parameters<typeof reviewEnvironment.diffFilePatch>[0];
type ReviewPatchQuery = ReturnType<typeof reviewEnvironment.diffFilePatch>;
type ReviewFile = NonNullable<ReviewDiffPreviewSource["files"]>[number];
type ReviewPatchRows = {
  readonly files: ReadonlyArray<ReviewFile>;
  readonly pending: ReadonlyArray<FileDiffMetadata>;
};
type ReviewPatchQueryAt = (index: number) => ReviewPatchQuery | null;

const NO_FILES: ReadonlyArray<ReviewFile> = [];
const NO_QUERIES: ReviewPatchQueryAt = () => null;

/**
 * Keeps one hook's sorted rows, placeholders, patch queries and aggregate atom while their inputs
 * hold, so each render and every loaded batch reuses them instead of rebuilding all of them.
 */
function createReviewPatchSelector() {
  let rows:
    | (ReviewPatchRows & {
        readonly source: ReviewDiffPreviewSource["files"];
        readonly scope: string;
      })
    | undefined;
  let queries:
    | { readonly rows: ReviewPatchRows; readonly key: string; readonly at: ReviewPatchQueryAt }
    | undefined;
  let selection:
    | {
        readonly rows: ReviewPatchRows;
        readonly queryAt: ReviewPatchQueryAt;
        readonly paths: ReadonlyArray<string>;
        readonly theme: "light" | "dark";
        readonly indices: ReadonlyArray<number>;
        readonly atom: Atom.Atom<ReadonlyMap<number, ReviewPatchResult>>;
      }
    | undefined;
  return {
    rows(source: ReviewDiffPreviewSource | null, scope: string): ReviewPatchRows {
      const sourceFiles = source?.files;
      if (rows && rows.source === sourceFiles && rows.scope === scope) return rows;
      const files =
        sourceFiles?.toSorted((a, b) => filePathCollator.compare(a.path, b.path)) ?? NO_FILES;
      rows = {
        source: sourceFiles,
        scope,
        files,
        pending: files.map((file) => ({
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
        })),
      };
      return rows;
    },
    queries(
      current: ReviewPatchRows,
      request: {
        readonly environmentId: EnvironmentId;
        readonly cwd: string;
        readonly source: ReviewDiffPreviewSource;
        readonly scope: string;
        readonly baseRef: string | null;
        readonly ignoreWhitespace: boolean;
        readonly previewInput: ReviewDiffPreviewInput | undefined;
      } | null,
    ): ReviewPatchQueryAt {
      if (!request) {
        // Keep queries only while hidden over the same rows; another file list releases them.
        if (queries?.rows !== current) queries = undefined;
        return NO_QUERIES;
      }
      const { environmentId, cwd, source, scope, baseRef, ignoreWhitespace, previewInput } =
        request;
      const base = {
        cacheKey: scope,
        ...(previewInput ? { preview: previewInput } : {}),
        request: {
          cwd,
          ...(baseRef ? { baseRef } : {}),
          ...(source.kind === "commit" ? { commitSha: source.id } : {}),
          ...(source.mergeBase ? { mergeBase: source.mergeBase } : {}),
          ignoreWhitespace,
        },
      };
      const key = JSON.stringify([environmentId, source.kind, base]);
      if (queries?.rows === current && queries.key === key) return queries.at;
      const atoms: Array<ReviewPatchQuery | undefined> = [];
      const at = (index: number) => {
        const file = current.files[index];
        if (!file) return null;
        let atom = atoms[index];
        if (!atom) {
          const target: ReviewPatchTarget = {
            environmentId,
            input: {
              ...base,
              request: {
                ...base.request,
                file: {
                  path: file.path,
                  previousPath: file.previousPath,
                  ...(file.changeType ? { changeType: file.changeType } : {}),
                  sourceKind: source.kind,
                },
              },
            },
          };
          atom = reviewEnvironment.diffFilePatch(target);
          atoms[index] = atom;
        }
        return atom;
      };
      queries = { rows: current, key, at };
      return at;
    },
    selection(
      current: ReviewPatchRows,
      queryAt: ReviewPatchQueryAt,
      paths: ReadonlyArray<string>,
      theme: "light" | "dark",
    ) {
      if (
        selection?.rows === current &&
        selection.queryAt === queryAt &&
        selection.paths === paths &&
        selection.theme === theme
      ) {
        return selection;
      }
      const requested = new Set(paths);
      const parsed: Array<readonly [number, Atom.Atom<ReviewPatchResult>]> = [];
      for (const [index, file] of current.files.entries()) {
        const query = requested.has(file.path) ? queryAt(index) : null;
        if (query) parsed.push([index, parsedPatchAtom(theme, query)]);
      }
      selection = {
        rows: current,
        queryAt,
        paths,
        theme,
        indices: parsed.map(([index]) => index),
        atom:
          parsed.length === 0
            ? emptyPatchesAtom
            : Atom.make((get) => new Map(parsed.map(([index, atom]) => [index, get(atom)]))),
      };
      return selection;
    },
  };
}

const emptyPatchesAtom = Atom.make((): ReadonlyMap<number, ReviewPatchResult> => new Map());

function createParsedPatchAtom(theme: "light" | "dark", query: ReviewPatchQuery) {
  return Atom.map(query, (result) =>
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
}
type ReviewPatchResult = Atom.Type<ReturnType<typeof createParsedPatchAtom>>;

// Keyed by the query atom itself: the runtime family already deduplicates targets, and weak keys
// let a parsed atom go with its query.
const parsedPatchAtoms = {
  light: new WeakMap<ReviewPatchQuery, ReturnType<typeof createParsedPatchAtom>>(),
  dark: new WeakMap<ReviewPatchQuery, ReturnType<typeof createParsedPatchAtom>>(),
};

function parsedPatchAtom(theme: "light" | "dark", query: ReviewPatchQuery) {
  const cache = parsedPatchAtoms[theme];
  let atom = cache.get(query);
  if (!atom) {
    atom = createParsedPatchAtom(theme, query);
    cache.set(query, atom);
  }
  return atom;
}
