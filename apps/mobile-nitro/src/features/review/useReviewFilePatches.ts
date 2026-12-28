import { useAtomValue } from "@effect/atom-react";
import {
  createReviewFileRows,
  requestReviewPatches,
  shownPatchIndices,
} from "@t3tools/client-runtime/review-file-rows";
import { reviewFilePatchQueries } from "@t3tools/client-runtime/state/review";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ReviewDiffFileStat } from "@t3tools/contracts/review";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useMemo, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { reviewEnvironment } from "../../state/review.ts";
import { serverEnvironment } from "../../state/server.ts";
import {
  buildReviewParsedDiff,
  type ReviewParsedDiff,
  type ReviewRenderableFile,
  type ReviewSectionItem,
} from "./reviewModel.ts";

const NO_FILES: ReadonlyArray<ReviewDiffFileStat> = [];
const NO_INDICES: ReadonlyArray<number> = [];
const reviewFileRow = createReviewFileRows<ReviewRenderableFile>();

/**
 * The complete file list of a git preview whose own patch was cut short, each file with a patch
 * read by itself as the reader reaches it. `parsed` is null for any other section.
 */
export function useReviewFilePatches(input: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string | null;
  readonly source: ReviewSectionItem["source"];
}) {
  const { environmentId, cwd } = input;
  const m = useMessages();
  const locale = useLocale();
  const source = input.source?.truncated && input.source.files ? input.source : null;
  const files = source?.files ?? NO_FILES;
  const scope = JSON.stringify([environmentId, cwd, source?.kind, source?.baseRef]);
  const readsGroups = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.reviewFileGroups === true,
  );
  const seeded = useMemo(() => shownPatchIndices(files, false, null), [files]);
  const [stored, setStored] = useState({ scope, indices: NO_INDICES });
  const requested = stored.scope === scope ? stored.indices : NO_INDICES;
  const queryAt = useMemo(
    () =>
      source === null || cwd === null
        ? null
        : reviewFilePatchQueries(reviewEnvironment.diffFilePatch, {
            environmentId,
            files,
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
    [environmentId, cwd, source, files, scope],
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
    useMemo(() => {
      const indices = new Set([...seeded, ...requested]);
      return Atom.make((get) =>
        files.map((_, index) => {
          const query = indices.has(index) ? queryAt?.(index) : null;
          return query ? get(parsedQuery(query)) : null;
        }),
      );
    }, [files, seeded, requested, queryAt, parsedQuery]),
  );
  const parsed = useMemo((): ReviewParsedDiff | null => {
    if (source === null) return null;
    const rows = files.map((stat, index) =>
      reviewFileRow({
        stat,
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
    return {
      kind: "files",
      files: rows,
      fileCount: rows.length,
      additions: rows.reduce((total, file) => total + file.additions, 0),
      deletions: rows.reduce((total, file) => total + file.deletions, 0),
      notice: null,
    };
  }, [source, files, patches, m, locale]);

  /** Loads the file the reader reached and those after it; `retry` reads a failed one again. */
  const loadFile = (fileId: string | null, retry = false) => {
    const index =
      fileId === null ? (seeded[0] ?? -1) : files.findIndex((file) => file.path === fileId);
    if (index < 0) return;
    setStored((current) => {
      const previous = current.scope === scope ? current.indices : NO_INDICES;
      const indices = requestReviewPatches({
        files,
        hideTestFiles: false,
        seeded,
        requested: previous,
        index,
        readsGroups,
      });
      return indices === previous ? current : { scope, indices };
    });
    const query = retry && patches[index]?._tag === "Failure" ? queryAt?.(index) : null;
    if (query) appAtomRegistry.refresh(query);
  };

  return { parsed, loadFile };
}
