import { orderDiffFilesForReview } from "@t3tools/client-runtime/diff-file-order";
import type { PullRequestDiffResult } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { msg } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";
import {
  buildReviewParsedDiff,
  type ReviewParsedDiff,
  type ReviewRenderableFile,
} from "./reviewModel.ts";

// Copied from apps/mobile's features/pull-requests, with the host's term fixed to "pull request".

export interface PullRequestDiffPage {
  readonly cursor: string | null;
  readonly result: PullRequestDiffResult;
}

interface CachedPullRequestDiffPages {
  readonly pages: readonly PullRequestDiffPage[];
  readonly cache: WeakMap<PullRequestDiffResult, ReviewParsedDiff>;
  readonly parsed: ReviewParsedDiff;
}

// Keep only the latest combination per scoped first page; query results own its lifetime.
const parsedSnapshots = new WeakMap<
  PullRequestDiffResult,
  Map<string, CachedPullRequestDiffPages>
>();

export function getCachedPullRequestDiffPages(
  pages: readonly PullRequestDiffPage[],
  scope: string,
  resolve: MessageResolver = m,
  locale = "",
): ReviewParsedDiff {
  const first = pages[0];
  if (!first) return { kind: "empty" };
  const key = JSON.stringify([scope, first.cursor, locale]);
  let snapshots = parsedSnapshots.get(first.result);
  if (!snapshots) {
    snapshots = new Map();
    parsedSnapshots.set(first.result, snapshots);
  }
  const previous = snapshots.get(key);
  if (
    previous?.pages.length === pages.length &&
    pages.every((page, index) => {
      const cached = previous.pages[index];
      return cached?.cursor === page.cursor && cached.result === page.result;
    })
  )
    return previous.parsed;
  const cache = previous?.cache ?? new WeakMap<PullRequestDiffResult, ReviewParsedDiff>();
  const parsed = combinePullRequestDiffPages(pages, cache, scope, resolve);
  snapshots.set(key, { pages, cache, parsed });
  return parsed;
}

/** A changed page invalidates later cursors, which belong to the previous patch. */
export function retainPullRequestDiffPage(
  pages: readonly PullRequestDiffPage[],
  cursor: string | null,
  result: PullRequestDiffResult,
): readonly PullRequestDiffPage[] {
  const index = pages.findIndex((page) => page.cursor === cursor);
  if (index === -1) return [...pages, { cursor, result }];
  const previous = pages[index]?.result;
  if (
    previous === result ||
    (previous?.patch === result.patch &&
      previous.truncated === result.truncated &&
      previous.nextCursor === result.nextCursor &&
      previous.withheldFilesReadable === result.withheldFilesReadable &&
      JSON.stringify(previous.omittedFileStats ?? []) ===
        JSON.stringify(result.omittedFileStats ?? []))
  )
    return pages;
  return [...pages.slice(0, index), { cursor, result }];
}

type DiffAsyncResult = AsyncResult.AsyncResult<PullRequestDiffResult, unknown>;
const settled = (r: DiffAsyncResult) => (r._tag === "Success" && !r.waiting ? r.value : null);

export interface PullRequestDiffState {
  readonly key: string;
  readonly cursor: string | null;
  readonly pages: ReadonlyArray<PullRequestDiffPage>;
  readonly staleContinuations?: boolean;
}

export function reconcilePullRequestDiffState(
  state: PullRequestDiffState,
  key: string,
  firstPage: DiffAsyncResult,
  result: DiffAsyncResult,
): PullRequestDiffState {
  const sameKey = state.key === key;
  const stored = sameKey ? state.pages : [];
  const cursor = sameKey ? state.cursor : null;
  // Past page one only a settled read counts; a refetch still holds an older head's page.
  const pageData = cursor === null ? AsyncResult.getOrElse(result, () => null) : settled(result);
  const pageRetained = pageData ? retainPullRequestDiffPage(stored, cursor, pageData) : stored;
  const first = stored.length > 0 ? settled(firstPage) : null;
  const firstRetained = first ? retainPullRequestDiffPage(stored, null, first) : stored;
  const firstChanged = firstRetained !== stored;
  // Changed pages (e.g. after reconnect) may come from a newer head, so restart from page one.
  const restarted =
    cursor !== null &&
    (firstChanged || (pageRetained !== stored && stored.some((page) => page.cursor === cursor)));
  const nextCursor = restarted ? null : cursor;
  const staleContinuations = sameKey && (restarted || firstChanged || !!state.staleContinuations);
  const pages = restarted ? (firstChanged ? firstRetained : stored.slice(0, 1)) : pageRetained;
  return sameKey &&
    state.cursor === nextCursor &&
    state.pages === pages &&
    !!state.staleContinuations === staleContinuations
    ? state
    : { key, cursor: nextCursor, pages, staleContinuations };
}

export function combinePullRequestDiffPages(
  pages: readonly PullRequestDiffPage[],
  cache: WeakMap<PullRequestDiffResult, ReviewParsedDiff>,
  scope: string,
  resolve: MessageResolver = m,
): ReviewParsedDiff {
  const parsed = pages.map((page) => {
    const cached = cache.get(page.result);
    if (cached) return cached;
    let value = buildReviewParsedDiff(
      page.result.patch,
      `${scope}:${page.cursor ?? "first"}`,
      resolve,
    );
    if (value.kind === "files" && page.result.omittedFileStats?.length) {
      const omittedFileStats = new Map(
        page.result.omittedFileStats.map((stat) => [stat.path, stat]),
      );
      const files = value.files.map((file) => {
        const stat = omittedFileStats.get(file.path);
        if (!stat) return file;
        return {
          ...file,
          additions: stat.additions,
          deletions: stat.deletions,
          ...(file.rows.length === 0 ? { withheld: true } : {}),
        };
      });
      value = {
        ...value,
        files,
        additions: files.reduce((total, file) => total + file.additions, 0),
        deletions: files.reduce((total, file) => total + file.deletions, 0),
      };
    }
    cache.set(page.result, value);
    return value;
  });
  const files = orderDiffFilesForReview(
    parsed.flatMap((page) => (page.kind === "files" ? page.files : [])),
    (file) => file.path,
  );
  if (files.length === 0) return parsed[0] ?? { kind: "empty" };
  return {
    kind: "files",
    files,
    fileCount: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
    notice:
      pages.some((page) => page.result.truncated) ||
      parsed.some((page) => page.kind === "raw" || (page.kind === "files" && page.notice !== null))
        ? resolve(
            msg(
              "Some file contents are unavailable. Open the pull request on its provider to see the full changes.",
            ),
          )
        : null,
  };
}

export type WithheldFileLoad =
  | { readonly status: "loading" | "error" }
  | { readonly status: "loaded"; readonly result: PullRequestDiffResult };

const withheldFileParses = new WeakMap<
  PullRequestDiffResult,
  { readonly locale: string; readonly file: ReviewRenderableFile | null }
>();

function parseWithheldFile(
  result: PullRequestDiffResult,
  scope: string,
  resolve: MessageResolver,
  locale: string,
) {
  const cached = withheldFileParses.get(result);
  if (cached?.locale === locale) return cached.file;
  const parsed = buildReviewParsedDiff(result.patch, scope, resolve);
  const file =
    parsed.kind === "files" ? (parsed.files.find((entry) => entry.rows.length > 0) ?? null) : null;
  withheldFileParses.set(result, { locale, file });
  return file;
}

function withheldFileNotice(
  load: WithheldFileLoad | undefined,
  canLoad: boolean,
  resolve: MessageResolver,
): string {
  if (load === undefined) {
    return canLoad
      ? resolve(msg("Diff too large to display. Tap to load it."))
      : resolve(msg("Diff too large to display here."));
  }
  if (load.status === "loading") return resolve(msg("Loading diff…"));
  if (load.status === "error") return resolve(msg("Couldn't load this diff. Tap to try again."));
  return resolve(msg("No text diff for this file."));
}

/**
 * Puts each loaded withheld file in place of its empty one, under the same id so folds and
 * targets hold, and gives the rest a notice saying what a tap does.
 */
export function withWithheldFiles(
  parsed: ReviewParsedDiff,
  loads: ReadonlyMap<string, WithheldFileLoad>,
  canLoad: boolean,
  scope: string,
  resolve: MessageResolver = m,
  locale = "",
): ReviewParsedDiff {
  if (parsed.kind !== "files" || !parsed.files.some((file) => file.withheld)) return parsed;
  const files = parsed.files.map((file): ReviewRenderableFile => {
    if (!file.withheld) return file;
    const load = loads.get(file.path);
    const loaded =
      load?.status === "loaded"
        ? parseWithheldFile(load.result, `${scope}:withheld:${file.path}`, resolve, locale)
        : null;
    if (loaded !== null) return { ...loaded, id: file.id };
    return {
      ...file,
      notice: withheldFileNotice(load, canLoad, resolve),
      noticeTone: "warning",
      noticeActionable: canLoad && (load === undefined || load.status === "error"),
    };
  });
  return {
    ...parsed,
    files,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}
