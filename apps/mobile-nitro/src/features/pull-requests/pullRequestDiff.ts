import { useAtomValue } from "@effect/atom-react";
import {
  bumpPullRequestDiffRefresh,
  didPullRequestDiffRevisionMove,
  markPullRequestDiffContinuationRefreshed,
  needsPullRequestDiffContinuationRefresh,
  pullRequestDiffRefreshAtom,
  pullRequestDiffScopeKey,
} from "@t3tools/client-runtime/pull-request-diff-pages";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useCallback, useMemo, useState } from "react";

import { useLocale, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import {
  commandError,
  filesViewedReadsFamily,
  filesViewedReadsKey,
  formatQueryError,
  pullRequests,
} from "../../state/forge.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  getCachedPullRequestDiffPages,
  retainPullRequestDiffPage,
  withWithheldFiles,
  type PullRequestDiffPage,
} from "../review/pullRequestDiffPages.ts";
import type { ReviewParsedDiff } from "../review/reviewModel.ts";

export type PullRequestParams = DetailRoutes["PullRequest"];

export function pullRequestTarget(params: PullRequestParams) {
  return {
    environmentId: params.environmentId,
    input: {
      projectId: params.projectId,
      repository: params.repository,
      number: params.number,
      ...(params.host ? { host: params.host } : {}),
    },
  };
}

const NO_PAGES: ReadonlyArray<PullRequestDiffPage> = [];
const NO_LOADS = new Map();

/**
 * The pull request's diff, page by page as `loadMore` asks, parsed into review files. Like
 * apps/mobile's usePullRequestDiff without commit diffs or loading withheld files one by one.
 */
export function usePullRequestDiff(params: PullRequestParams, headSha?: string) {
  const m = useMessages();
  const locale = useLocale();
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const scopeKey = useMemo(
    () =>
      pullRequestDiffScopeKey({
        environmentId: target.environmentId,
        ...target.input,
      }),
    [target],
  );
  const cacheHeadSha = headSha || undefined;
  const key = JSON.stringify([scopeKey, cacheHeadSha ?? null]);
  const refreshState = useAtomValue(pullRequestDiffRefreshAtom(scopeKey));
  const pageAtom = useCallback(
    (pageCursor: string | null, nextHeadSha = cacheHeadSha) =>
      pullRequests.diff({
        ...target,
        input: {
          ...target.input,
          ...(nextHeadSha ? { cacheHeadSha: nextHeadSha } : {}),
          ...(pageCursor ? { cursor: pageCursor } : {}),
        },
      }),
    [cacheHeadSha, target],
  );
  const firstPageAtom = pageAtom(null);
  const firstPage = useAtomValue(firstPageAtom);
  const [state, setState] = useState<{
    readonly key: string;
    readonly generation: number;
    readonly cursor: string | null;
    readonly pages: ReadonlyArray<PullRequestDiffPage>;
    /** Pages past the first may be cached from an older head and must be read again. */
    readonly staleContinuations: boolean;
  }>(() => ({
    key,
    generation: refreshState.generation,
    cursor: null,
    pages: NO_PAGES,
    staleContinuations: false,
  }));
  const generationChanged = state.generation !== refreshState.generation;
  const reset = state.key !== key || generationChanged;
  const stored = reset ? NO_PAGES : state.pages;
  const cursor = reset ? null : state.cursor;
  const result = useAtomValue(pageAtom(cursor));
  // Past page one only a settled read counts; a refetch still holds the page an older head gave.
  const page =
    cursor === null
      ? AsyncResult.getOrElse(result, () => null)
      : result._tag === "Success" && !result.waiting
        ? result.value
        : null;
  const settledFirstPage =
    firstPage._tag === "Success" && !firstPage.waiting ? firstPage.value : null;
  // Pages read again (after a reconnect, say) may come from a newer head than the pages beside
  // them, so any changed page restarts from page one instead of joining the others.
  const restarted = didPullRequestDiffRevisionMove(stored, cursor, settledFirstPage, page);
  const staleContinuations =
    generationChanged || (!reset && (restarted || state.staleContinuations));
  const pages = useMemo(() => {
    if (restarted) return stored.slice(0, 1);
    return page ? retainPullRequestDiffPage(stored, cursor, page) : stored;
  }, [cursor, page, restarted, stored]);
  if (
    reset ||
    state.pages !== pages ||
    (restarted && state.cursor !== null) ||
    state.staleContinuations !== staleContinuations
  ) {
    setState({
      key,
      generation: refreshState.generation,
      cursor: restarted ? null : cursor,
      pages,
      staleContinuations,
    });
  }
  const ignoreWhitespace = useAtomValue(preferencesAtom, (p) => p.diffIgnoreWhitespace);
  const parsed = useMemo(() => {
    const diff = getCachedPullRequestDiffPages(pages, key, m, locale, ignoreWhitespace);
    return withWithheldFiles(diff, NO_LOADS, false, key, m, locale, ignoreWhitespace);
  }, [key, pages, m, locale, ignoreWhitespace]);
  const nextCursor = pages.at(-1)?.result.nextCursor ?? null;
  const pending = result.waiting || result._tag === "Initial";
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const loadMore = useCallback(() => {
    if (nextCursor === null || nextCursor === cursor || pending || error !== null) return;
    // Cursors are page numbers, so a page cached before the reload may hold an older head's lines.
    if (needsPullRequestDiffContinuationRefresh(refreshState, staleContinuations, nextCursor)) {
      appAtomRegistry.refresh(pageAtom(nextCursor));
      markPullRequestDiffContinuationRefreshed(appAtomRegistry, scopeKey, nextCursor);
    }
    setState({
      key,
      generation: refreshState.generation,
      cursor: nextCursor,
      pages,
      staleContinuations,
    });
  }, [
    cursor,
    error,
    key,
    nextCursor,
    pageAtom,
    pages,
    pending,
    refreshState,
    scopeKey,
    staleContinuations,
  ]);
  /** Resolves once the first page was read again, also when that failed. */
  const refresh = useCallback(
    async (nextHeadSha?: string) => {
      const targetHeadSha = nextHeadSha === undefined ? cacheHeadSha : nextHeadSha || undefined;
      const targetKey = JSON.stringify([scopeKey, targetHeadSha ?? null]);
      const targetFirstPageAtom = pageAtom(null, targetHeadSha);
      const nextGeneration = bumpPullRequestDiffRefresh(appAtomRegistry, scopeKey);
      setState({
        key: targetKey,
        generation: nextGeneration,
        cursor: null,
        pages: NO_PAGES,
        staleContinuations: true,
      });
      // The viewed marks shown beside these files may predate the change being reloaded.
      appAtomRegistry.refresh(pullRequests.filesViewed(target));
      await executeAtomQuery(appAtomRegistry, targetFirstPageAtom, {
        refresh: true,
        reportFailure: false,
        reportDefect: false,
      });
    },
    [cacheHeadSha, pageAtom, scopeKey, target],
  );
  return useMemo(
    () => ({
      parsed,
      /** Each loaded page's raw patch, for code excerpts. */
      pages,
      pending,
      error,
      nextCursor,
      loadMore,
      refresh,
    }),
    [error, loadMore, nextCursor, pages, parsed, pending, refresh],
  );
}

interface ViewedPress {
  readonly viewed: boolean;
  /** Completed reads when the write landed; unset while the write is in flight. */
  readonly readsAtWrite: number | undefined;
}

interface ViewedState {
  readonly key: string;
  readonly presses: ReadonlyMap<string, ViewedPress>;
  readonly error: string | null;
}

/** The host's viewed marks, with this screen's presses shown until the next read has them. */
export function usePullRequestFilesViewed(params: PullRequestParams, pr: PullRequestDetail | null) {
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const supported = Boolean(pr?.capabilities.viewedFiles);
  const allowed = useAtomValue(pullRequests.setFilesViewed.permissionAtom(target.environmentId));
  const result = useAtomValue(pullRequests.filesViewed(target));
  const server = supported ? AsyncResult.getOrElse(result, () => null) : null;
  const key = filesViewedReadsKey(target);
  const reads = useAtomValue(filesViewedReadsFamily(key));
  const [state, setState] = useState<ViewedState>({ key, presses: new Map(), error: null });
  const presses = state.key === key ? state.presses : null;
  const error = state.key === key ? state.error : null;
  const isViewed = useCallback(
    (path: string) => {
      const press = presses?.get(path);
      // A read completed by the time the write lands may predate it; the next one is the host's word.
      if (press && (press.readsAtWrite === undefined || press.readsAtWrite === reads))
        return press.viewed;
      return server?.files.some((file) => file.path === path && file.state === "viewed") ?? false;
    },
    [presses, reads, server],
  );
  const canToggle = supported && allowed && server !== null;
  const toggle = useCallback(
    async (path: string) => {
      if (!canToggle) return;
      const press: ViewedPress = { viewed: !isViewed(path), readsAtWrite: undefined };
      setState((current) => ({
        key,
        presses: new Map(current.key === key ? current.presses : []).set(path, press),
        error: null,
      }));
      const response = await runAtomCommand(
        appAtomRegistry,
        pullRequests.setFilesViewed,
        { ...target, input: { ...target.input, files: [{ path, viewed: press.viewed }] } },
        { reportFailure: false },
      );
      const failure = commandError(response);
      const readsAtWrite = appAtomRegistry.get(filesViewedReadsFamily(key));
      setState((current) => {
        // A newer press on this file owns its state; this reply is for an older one.
        if (current.key !== key || current.presses.get(path) !== press) return current;
        const next = new Map(current.presses);
        if (failure === null) next.set(path, { ...press, readsAtWrite });
        else next.delete(path);
        return { ...current, presses: next, error: failure ?? current.error };
      });
      appAtomRegistry.refresh(pullRequests.filesViewed(target));
    },
    [canToggle, isViewed, key, target],
  );
  return useMemo(
    () => ({ supported: supported && allowed, canToggle, isViewed, toggle, error }),
    [allowed, canToggle, error, isViewed, supported, toggle],
  );
}

export function withoutTestFiles(parsed: ReviewParsedDiff, hide: boolean): ReviewParsedDiff {
  if (!hide || parsed.kind !== "files") return parsed;
  const files = parsed.files.filter((file) => !isTestChangedFile(file.path));
  if (files.length === parsed.files.length) return parsed;
  return {
    ...parsed,
    files,
    fileCount: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0),
  };
}
