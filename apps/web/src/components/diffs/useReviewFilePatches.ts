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
import { pickPrefetchPaths } from "./reviewPatchPrefetch";

const filePathCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const INITIAL_FILE_COUNT = 4;

export interface ReviewPatchPrefetch {
  /** Files whose headers are on screen, top to bottom; only these are read in the background. */
  readonly visible: ReadonlyArray<string>;
  /** The file under the pointer, read before the other visible files. */
  readonly hovered: string | null;
  /** Files the panel shows; the rest wait until they are shown or opened. */
  readonly includes: (path: string) => boolean;
}

interface RequestedPatches {
  readonly scope: string;
  /** Files the user opened, read with the longer timeout and kept loaded. */
  readonly opened: ReadonlyArray<string>;
  /** Files read in the background, kept loaded only while on screen or still reading. */
  readonly background: ReadonlyArray<string>;
  /** Background files whose read finished, so leaving the screen can unload them. */
  readonly settled: ReadonlyArray<string>;
  /** Background files whose read failed; forgotten off screen, so a return reads within budget. */
  readonly failed: ReadonlyArray<string>;
}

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
  prefetch,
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
  const indexByPath = new Map(files.map((file, index) => [file.path, index]));
  const automaticPaths = files.slice(0, INITIAL_FILE_COUNT).map((file) => file.path);
  const empty = (): RequestedPatches => ({
    scope,
    opened: [],
    background: [],
    settled: [],
    failed: [],
  });
  const [stored, setRequested] = useState(empty);
  const requested = stored.scope === scope ? stored : empty();
  const opened = new Set(requested.opened);
  const background = new Set([
    ...requested.background,
    ...automaticPaths.filter((path) => !opened.has(path)),
  ]);
  const settled = new Set(requested.settled);
  const visible = new Set(prefetch?.visible);
  const mounted = files.flatMap((file, index) => {
    const isBackground = background.has(file.path);
    const keep =
      opened.has(file.path) ||
      automaticPaths.includes(file.path) ||
      (isBackground && (visible.has(file.path) || !settled.has(file.path)));
    return keep ? [{ file, index, background: isBackground }] : [];
  });
  const queries = enabled
    ? reviewFileQueries({
        environmentId,
        cwd,
        source,
        baseRef,
        ignoreWhitespace,
        previewInput,
        scope,
        mounted,
      })
    : [];
  const queriedPatchesAtom = reviewPatchesAtom(
    JSON.stringify([theme, queries.map(({ index, target }) => [index, target])]),
  );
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
  const isUnsettled = (index: number) => {
    const patch = patches.get(index);
    return !patch || patch._tag === "Initial" || patch.waiting;
  };
  const update = (change: (current: RequestedPatches) => RequestedPatches) =>
    setRequested((current) => change(current.scope === scope ? current : empty()));
  // A file read in the background that has not loaded is read again for the user, with their timeout.
  const open = (path: string) =>
    update((current) => {
      const index = indexByPath.get(path);
      if (index === undefined) return current;
      const loaded = background.has(path) && patches.get(index)?._tag === "Success";
      const isOpened = current.opened.includes(path);
      if (isOpened && (loaded || !current.background.includes(path))) return current;
      return {
        ...current,
        opened: isOpened ? current.opened : [...current.opened, path],
        background: loaded
          ? [...current.background.filter((p) => p !== path), path]
          : current.background.filter((p) => p !== path),
      };
    });
  const retry = useStableCallback((path: string) => {
    const query = queries.find(({ index }) => files[index]?.path === path);
    if (!query) return;
    if (query.target.input.background && patches.get(query.index)?._tag !== "Success") open(path);
    else registry.refresh(query.query);
  });
  const requestFile = useStableCallback(open);

  const inFlight = queries.filter(({ index }) => isUnsettled(index)).length;
  const prefetchPicks =
    source && prefetch
      ? pickPrefetchPaths({
          visible: prefetch.visible,
          hovered: prefetch.hovered,
          skip: (path) =>
            !indexByPath.has(path) ||
            !prefetch.includes(path) ||
            opened.has(path) ||
            background.has(path),
          inFlight,
          lineCount: (path) => {
            const file = files[indexByPath.get(path) ?? -1];
            return file ? file.additions + file.deletions : 0;
          },
        })
      : [];
  const newlySettled = queries.flatMap(({ index, target }) => {
    const path = files[index]?.path;
    return target.input.background &&
      path !== undefined &&
      !settled.has(path) &&
      !isUnsettled(index)
      ? [path]
      : [];
  });
  // A refresh can unsettle a settled file; keep it mounted until it settles again.
  const reloaded = queries.flatMap(({ index, target }) => {
    const path = files[index]?.path;
    return target.input.background && path !== undefined && settled.has(path) && isUnsettled(index)
      ? [path]
      : [];
  });
  const newlyFailed = newlySettled.filter(
    (path) => patches.get(indexByPath.get(path) ?? -1)?._tag === "Failure",
  );
  // A failed query re-reads whenever it mounts, so it leaves the screen as a fresh pick.
  const forgotten = requested.failed.filter(
    (path) => !visible.has(path) && !automaticPaths.includes(path),
  );
  // Automatic files stay background reads once they scroll out of the first few.
  const unrecorded = automaticPaths.filter(
    (path) => !opened.has(path) && !requested.background.includes(path),
  );
  const syncKey = JSON.stringify([
    [...unrecorded, ...prefetchPicks],
    newlySettled,
    newlyFailed,
    forgotten,
    reloaded,
  ]);
  const syncBackground = useStableCallback(
    (picks: string[], done: string[], failed: string[], forget: string[], reload: string[]) =>
      update((current) => {
        const kept = (path: string) => !forget.includes(path);
        return {
          ...current,
          background: [
            ...current.background.filter(kept),
            ...picks.filter((p) => !current.background.includes(p)),
          ],
          settled: [
            ...current.settled.filter((p) => kept(p) && !reload.includes(p)),
            ...done.filter((p) => !current.settled.includes(p)),
          ],
          failed: [
            ...current.failed.filter(kept),
            ...failed.filter((p) => !current.failed.includes(p)),
          ],
        };
      }),
  );
  // A read answered from cache settles in the render that requests it, so requesting during
  // render could chain past React's re-render limit; each commit asks for the next picks instead.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the next background reads and unloads finished ones once the patch atoms report them settled
  useEffect(() => {
    const [picks, done, failed, forget, reload] = JSON.parse(syncKey) as [
      string[],
      string[],
      string[],
      string[],
      string[],
    ];
    if (picks.length + done.length + forget.length + reload.length > 0)
      syncBackground(picks, done, failed, forget, reload);
  }, [syncKey, syncBackground]);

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
    // Background reads are not a refresh the user asked for, so they leave the refresh state alone.
    isPending:
      enabled &&
      queries.some(({ index, target }) => !target.input.background && isUnsettled(index)),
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
  mounted,
}: {
  environmentId: EnvironmentId | undefined;
  cwd: string | undefined;
  source: ReviewDiffPreviewSource | null;
  baseRef: string | null;
  ignoreWhitespace: boolean;
  previewInput: ReviewDiffPreviewInput | undefined;
  scope: string;
  mounted: ReadonlyArray<{
    file: NonNullable<ReviewDiffPreviewSource["files"]>[number];
    index: number;
    background: boolean;
  }>;
}) {
  if (!environmentId || !cwd || !source) return [];
  return mounted.map(({ file, index, background }) => {
    const target: ReviewPatchTarget = {
      environmentId,
      input: {
        cacheKey: scope,
        ...(background ? { background: true } : {}),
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
