import {
  REVIEW_FILE_GROUP_LIMIT,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

import { reviewFileGroupSize } from "./state/review.ts";

/** Why a listed file shows a notice in place of its lines. */
export type ReviewFileNotice = "loading" | "failed" | "truncated" | "unavailable";

type FilePatch<File> = AsyncResult.AsyncResult<
  {
    readonly source: ReviewDiffPreviewSource;
    readonly parsed:
      | { readonly kind: "files"; readonly files: ReadonlyArray<File> }
      | { readonly kind: "empty" | "raw" };
  },
  unknown
>;

interface ReviewFileRowInput<File> {
  readonly stat: ReviewDiffFileStat;
  readonly diffHash: string;
  /** Nothing while the file's patch is not requested. */
  readonly patch: FilePatch<File> | null | undefined;
  readonly locale: string;
  readonly notice: (notice: ReviewFileNotice) => string;
}

function buildReviewFileRow<File extends { readonly path: string }>({
  stat,
  diffHash,
  patch,
  notice,
}: ReviewFileRowInput<File>) {
  const value = patch?._tag === "Success" ? patch.value : null;
  const parsedFiles = value?.parsed.kind === "files" ? value.parsed.files : [];
  const sourceFiles = value?.source.files;
  const loaded =
    parsedFiles.find((file) => file.path === stat.path) ??
    (parsedFiles.length === 1 && sourceFiles?.length === 1 && sourceFiles[0]?.path === stat.path
      ? parsedFiles[0]
      : undefined);
  const state = value
    ? value.source.truncated
      ? "truncated"
      : loaded
        ? null
        : "unavailable"
    : patch?._tag === "Failure"
      ? "failed"
      : "loading";
  return {
    ...(loaded ?? {
      changeType: stat.changeType ?? ("change" as const),
      languageHint: null,
      additionLines: [],
      deletionLines: [],
      rows: [],
      cacheKey: `${diffHash}:${stat.path}`,
    }),
    id: stat.path,
    path: stat.path,
    previousPath: stat.previousPath,
    additions: stat.additions,
    deletions: stat.deletions,
    ...(state === null ? {} : { notice: notice(state) }),
  };
}

/**
 * Builds the row of each file a preview lists, with its lines once its own patch is read. An
 * unchanged file keeps its row object, which native diff rows are cached on.
 */
export function createReviewFileRows<File extends { readonly path: string }>() {
  interface Entry {
    readonly input: ReviewFileRowInput<File>;
    readonly row: ReturnType<typeof buildReviewFileRow<File>>;
  }
  const byPatch = new WeakMap<FilePatch<File>, Entry>();
  // A file not requested yet has no patch to key on, so its placeholder is kept by stat.
  const byStat = new WeakMap<ReviewDiffFileStat, Entry>();
  return (input: ReviewFileRowInput<File>) => {
    const { stat, diffHash, patch, locale } = input;
    const cached = patch ? byPatch.get(patch) : byStat.get(stat);
    if (
      cached?.input.stat === stat &&
      cached.input.diffHash === diffHash &&
      cached.input.locale === locale
    ) {
      return cached.row;
    }
    const entry = { input, row: buildReviewFileRow(input) };
    if (patch) byPatch.set(patch, entry);
    else byStat.set(stat, entry);
    return entry.row;
  };
}

/** Patches to load around `index` (or from the top): the next files the review will show. */
export function shownPatchIndices(
  files: ReadonlyArray<{ readonly path: string }>,
  hideTestFiles: boolean,
  index: number | null,
  count = 3,
): ReadonlyArray<number> {
  const isShown = (position: number) => {
    const file = files[position];
    return file !== undefined && !(hideTestFiles && isTestChangedFile(file.path));
  };
  if (index !== null && !isShown(index)) return [index];
  const shown: number[] = [];
  for (let position = index ?? 0; position < files.length && shown.length < count; position += 1) {
    if (isShown(position)) shown.push(position);
  }
  return shown;
}

/** What `requested` becomes when the reader reaches `index`; the same array when nothing is new. */
export function requestReviewPatches(input: {
  readonly files: ReadonlyArray<ReviewDiffFileStat>;
  readonly hideTestFiles: boolean;
  /** Files loaded without being asked for. */
  readonly seeded: ReadonlyArray<number>;
  readonly requested: ReadonlyArray<number>;
  readonly index: number;
  readonly readsGroups: boolean;
}): ReadonlyArray<number> {
  const { files, hideTestFiles, seeded, requested } = input;
  const nearby = shownPatchIndices(files, hideTestFiles, input.index);
  const missing = nearby.find((next) => !seeded.includes(next) && !requested.includes(next));
  // One read of many files takes about the time of one, so the reader does not wait at each.
  const upcoming =
    input.readsGroups && missing !== undefined
      ? shownPatchIndices(files, hideTestFiles, missing, REVIEW_FILE_GROUP_LIMIT)
      : [];
  const size = reviewFileGroupSize(upcoming.map((next) => files[next]!));
  const added = [...new Set([...nearby, ...upcoming.slice(0, size)])].filter(
    (next) => !requested.includes(next),
  );
  return added.length === 0 ? requested : [...requested, ...added];
}
