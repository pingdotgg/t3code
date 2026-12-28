import { useAtomValue } from "@effect/atom-react";
import { createReviewFileRows, reviewPatchGaps } from "@t3tools/client-runtime/review-file-rows";
import { reviewFilePatchQueries } from "@t3tools/client-runtime/state/review";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { reviewEnvironment } from "../../state/review.ts";
import {
  buildReviewParsedDiff,
  type ReviewParsedDiff,
  type ReviewRenderableFile,
  type ReviewSectionItem,
} from "./reviewModel.ts";

const NO_FILES: ReadonlyArray<ReviewRenderableFile> = [];
const NO_GAPS: ReturnType<typeof reviewPatchGaps<ReviewRenderableFile>> = [];
const NO_PATHS: ReadonlySet<string> = new Set();
const reviewFileRow = createReviewFileRows<ReviewRenderableFile>();

/**
 * Completes a git preview whose own patch leaves files out. What the patch holds shows as it is;
 * each other file gets a row, and its patch is read once `loadFiles` names it. The one file cut
 * short keeps its lines and is read in full only when asked, as the rest of it would push away
 * whatever the reader has on screen below it.
 */
export function useReviewFilePatches(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly source: ReviewSectionItem["source"];
  /** The preview's own patch as parsed, and the same with the preview's counts applied. */
  readonly ownPatch: ReviewParsedDiff;
  readonly preview: ReviewParsedDiff;
}) {
  const { environmentId, cwd, ownPatch, preview } = input;
  const m = useMessages();
  const locale = useLocale();
  const source = input.source?.truncated && input.source.files ? input.source : null;
  const shown = preview.kind === "files" ? preview.files : NO_FILES;
  const gaps = useMemo(() => {
    if (!source?.files) return NO_GAPS;
    const last = ownPatch.kind === "files" ? ownPatch.files.at(-1) : undefined;
    return reviewPatchGaps({
      files: source.files,
      shown,
      patch: source.diff,
      lastFileLines: last === undefined ? 0 : last.additions + last.deletions,
    });
  }, [source, shown, ownPatch]);
  const scope = JSON.stringify([environmentId, cwd, source?.kind, source?.baseRef]);
  const [stored, setStored] = useState({ scope, paths: NO_PATHS });
  const requested = stored.scope === scope ? stored.paths : NO_PATHS;
  const queryAt = useMemo(
    () =>
      source === null || cwd === null
        ? null
        : reviewFilePatchQueries(reviewEnvironment.diffFilePatch, {
            environmentId,
            files: gaps.map((gap) => gap.stat),
            sourceKind: source.kind,
            input: {
              cacheKey: scope,
              // Newer preview revisions refresh patches read under an older one.
              preview: { cwd, sourceKind: source.kind },
              request: {
                cwd,
                ...(source.baseRef ? { baseRef: source.baseRef } : {}),
                ...(source.mergeBase ? { mergeBase: source.mergeBase } : {}),
              },
            },
          }),
    [environmentId, cwd, source, gaps, scope],
  );
  const parsedQuery = useMemo(
    () =>
      Atom.family((query: ReturnType<typeof reviewEnvironment.diffFilePatch>) =>
        Atom.map(query, (result) =>
          AsyncResult.map(result, (patch) => ({
            source: patch,
            parsed: buildReviewParsedDiff(patch.diff, patch.diffHash, m),
          })),
        ),
      ),
    [m],
  );
  const patches = useAtomValue(
    useMemo(
      () =>
        Atom.make((get) =>
          gaps.map(({ stat }, index) => {
            const query = requested.has(stat.path) ? queryAt?.(index) : null;
            return query ? get(parsedQuery(query)) : null;
          }),
        ),
      [gaps, requested, queryAt, parsedQuery],
    ),
  );
  const cut = gaps.findIndex((gap) => gap.partial !== undefined);
  const cutFile = gaps[cut]?.partial;
  const cutRow = useMemo(
    (): ReviewRenderableFile | undefined =>
      cutFile && {
        ...cutFile,
        notice: m(msg("Diff too large to display. Tap to load it.")),
        noticeTone: "warning",
        noticeActionable: true,
      },
    [cutFile, m],
  );
  const parsed = useMemo((): ReviewParsedDiff => {
    if (source?.files === undefined || gaps.length === 0) return preview;
    const rows = gaps.map(({ stat, partial }, index) =>
      reviewFileRow({
        stat,
        partial,
        diffHash: source.diffHash,
        patch: patches[index],
        locale,
        notice: (notice) => {
          switch (notice) {
            case "loading":
              return m(msg("Loading diff…"));
            case "failed":
              return m(msg("Could not load diff. Select the file to retry."));
            case "truncated":
              return m(msg("File preview exceeds the size limit. Counts include all changes."));
            case "unavailable":
              return m(msg("Could not display file preview."));
          }
        },
      }),
    );
    const shownCut = patches[cut] ? rows[cut] : cutRow;
    return {
      kind: "files",
      files: [
        ...shown.map((file) => (file === cutFile && shownCut ? shownCut : file)),
        ...rows.filter((_, index) => index !== cut),
      ],
      fileCount: source.files.length,
      additions: source.files.reduce((total, file) => total + file.additions, 0),
      deletions: source.files.reduce((total, file) => total + file.deletions, 0),
      notice: preview.kind === "empty" ? null : preview.notice,
    };
  }, [source, gaps, shown, preview, patches, cut, cutFile, cutRow, m, locale]);

  /**
   * Reads the patches of those files that need one. Selecting a file or tapping its notice also
   * reads a failed one again, and only a tap reads the file cut short.
   */
  const loadFiles = (fileIds: ReadonlyArray<string>, reason: "visible" | "selected" | "notice") => {
    if (gaps.length === 0) return;
    const added: string[] = [];
    for (const fileId of fileIds) {
      const index = gaps.findIndex(({ stat, partial }) => (partial?.id ?? stat.path) === fileId);
      const gap = gaps[index];
      if (gap === undefined) continue;
      if (!requested.has(gap.stat.path) && (gap.partial === undefined || reason === "notice")) {
        added.push(gap.stat.path);
      }
      const query =
        reason !== "visible" && patches[index]?._tag === "Failure" ? queryAt?.(index) : null;
      if (query) appAtomRegistry.refresh(query);
    }
    if (added.length === 0) return;
    setStored((current) => ({
      scope,
      paths: new Set([...(current.scope === scope ? current.paths : []), ...added]),
    }));
  };

  return { parsed, loadFiles };
}
