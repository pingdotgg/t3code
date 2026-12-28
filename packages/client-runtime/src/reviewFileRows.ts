import type { ReviewDiffFileStat, ReviewDiffPreviewSource } from "@t3tools/contracts/review";
import type * as AsyncResult from "effect/reactivity/AsyncResult";

/** Why a listed file shows a notice in place of its lines. */
export type ReviewFileNotice = "loading" | "failed" | "truncated" | "unavailable";

interface ReviewFile {
  readonly id: string;
  readonly path: string;
}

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
  /** The file as far as the preview's own patch reaches, shown until its whole patch is read. */
  readonly partial?: File | undefined;
  readonly locale: string;
  readonly notice: (notice: ReviewFileNotice) => string;
}

function buildReviewFileRow<File extends ReviewFile>({
  stat,
  diffHash,
  patch,
  partial,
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
    ...(loaded ??
      partial ?? {
        changeType: stat.changeType ?? ("change" as const),
        languageHint: null,
        additionLines: [],
        deletionLines: [],
        rows: [],
        cacheKey: `${diffHash}:${stat.path}`,
      }),
    id: partial?.id ?? stat.path,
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
export function createReviewFileRows<File extends ReviewFile>() {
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
      cached.input.partial === input.partial &&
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

/**
 * What a preview lists but its own patch does not hold in full: files the patch never reaches,
 * and the last one it shows when the size limit cut it.
 */
export function reviewPatchGaps<File extends ReviewFile>(input: {
  readonly files: ReadonlyArray<ReviewDiffFileStat>;
  readonly shown: ReadonlyArray<File>;
  readonly patch: string;
  /** The changed lines the patch holds for the last shown file. */
  readonly lastFileLines: number;
}): ReadonlyArray<{ readonly stat: ReviewDiffFileStat; readonly partial?: File }> {
  const blocks = new Map<string, number>();
  for (const { path } of input.shown) blocks.set(path, (blocks.get(path) ?? 0) + 1);
  const last = input.shown.at(-1);
  return input.files.flatMap((stat) => {
    if (!blocks.has(stat.path)) return [{ stat }];
    // A type change has two blocks for one path, which one patch read would not tell apart.
    if (last?.path !== stat.path || blocks.get(stat.path) !== 1) return [];
    // Git ends a whole patch with a newline.
    const isCut =
      !input.patch.endsWith("\n") || input.lastFileLines < stat.additions + stat.deletions;
    return isCut ? [{ stat, partial: last }] : [];
  });
}

/** The files whose notice is on screen, collapsed ones left out: the reader reached their end. */
export function visibleReviewNotices(input: {
  readonly rows: ReadonlyArray<{ readonly kind: string; readonly fileId?: string }>;
  readonly firstRowIndex: number;
  readonly lastRowIndex: number;
  readonly collapsed: ReadonlySet<string>;
}): ReadonlyArray<string> {
  const fileIds: string[] = [];
  const end = Math.min(input.lastRowIndex, input.rows.length - 1);
  for (let index = input.firstRowIndex; index <= end; index += 1) {
    const row = input.rows[index];
    if (row?.kind === "notice" && row.fileId !== undefined && !input.collapsed.has(row.fileId)) {
      fileIds.push(row.fileId);
    }
  }
  return fileIds;
}
