import { useAtomValue } from "@effect/atom-react";
import { isViewedPressAnswered } from "@t3tools/client-runtime/pull-request-files-viewed";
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
export function usePullRequestDiff(params: PullRequestParams) {
  const m = useMessages();
  const locale = useLocale();
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const key = JSON.stringify(target);
  const [state, setState] = useState<{
    readonly key: string;
    readonly cursor: string | null;
    readonly pages: ReadonlyArray<PullRequestDiffPage>;
    /** Pages past the first may be cached from an older head and must be read again. */
    readonly staleContinuations?: boolean;
  }>({ key, cursor: null, pages: NO_PAGES });
  const stored = state.key === key ? state.pages : NO_PAGES;
  const cursor = state.key === key ? state.cursor : null;
  const pageAtom = useCallback(
    (pageCursor: string | null) =>
      pullRequests.diff({
        ...target,
        input: { ...target.input, ...(pageCursor ? { cursor: pageCursor } : {}) },
      }),
    [target],
  );
  const firstPage = useAtomValue(pageAtom(null));
  const result = useAtomValue(pageAtom(cursor));
  // Past page one only a settled read counts; a refetch or a failure still holds the older page.
  const page =
    cursor === null || (result._tag === "Success" && !result.waiting)
      ? AsyncResult.getOrElse(result, () => null)
      : null;
  // Pages read again (after a reconnect, say) may come from a newer head than the pages beside
  // them, so any changed page restarts from page one instead of joining the others.
  const restarted =
    cursor !== null &&
    ((firstPage._tag === "Success" &&
      !firstPage.waiting &&
      retainPullRequestDiffPage(stored, null, firstPage.value) !== stored) ||
      (page !== null &&
        stored.some((loaded) => loaded.cursor === cursor) &&
        retainPullRequestDiffPage(stored, cursor, page) !== stored));
  // A newer page one also outdates later pages that another screen already loaded.
  const replacedFirstPage =
    cursor === null &&
    page !== null &&
    stored.length > 0 &&
    retainPullRequestDiffPage(stored, null, page) !== stored;
  const staleContinuations =
    state.key === key && (restarted || replacedFirstPage || state.staleContinuations === true);
  const pages = useMemo(() => {
    if (restarted) return stored.slice(0, 1);
    return page ? retainPullRequestDiffPage(stored, cursor, page) : stored;
  }, [cursor, page, restarted, stored]);
  if (state.key !== key || state.pages !== pages)
    setState({ key, cursor: restarted ? null : cursor, pages, staleContinuations });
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
    if (staleContinuations) appAtomRegistry.refresh(pageAtom(nextCursor));
    setState({ key, cursor: nextCursor, pages, staleContinuations });
  }, [cursor, error, key, nextCursor, pageAtom, pages, pending, staleContinuations]);
  /** Resolves once the first page was read again, also when that failed. */
  const refresh = useCallback(async () => {
    setState({ key, cursor: null, pages: NO_PAGES, staleContinuations: true });
    appAtomRegistry.refresh(pullRequests.diff(target));
    // The viewed marks shown beside these files may predate the change being reloaded.
    appAtomRegistry.refresh(pullRequests.filesViewed(target));
    await executeAtomQuery(appAtomRegistry, pullRequests.diff(target), {
      reportFailure: false,
      reportDefect: false,
    });
  }, [key, target]);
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
      if (
        press &&
        (press.readsAtWrite === undefined ||
          !isViewedPressAnswered(reads, path, press.viewed, press.readsAtWrite))
      )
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
      const readsAtWrite = appAtomRegistry.get(filesViewedReadsFamily(key)).count;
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
