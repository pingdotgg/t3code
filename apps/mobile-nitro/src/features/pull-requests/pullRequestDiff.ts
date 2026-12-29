import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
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

const diffPage = (target: ReturnType<typeof pullRequestTarget>, cursor: string | null) =>
  pullRequests.diff({
    ...target,
    input: { ...target.input, ...(cursor ? { cursor } : {}) },
  });

// The page queries are shared, so a refresh restarts every screen showing the diff and re-reads
// the later pages any of them cached; otherwise one would join pages from two revisions.
const diffReloads = Atom.family((_key: string) =>
  Atom.make({ count: 0, cursors: new Set<string>() }).pipe(Atom.setIdleTTL(5 * 60_000)),
);

/**
 * The pull request's diff, page by page as `loadMore` asks, parsed into review files. Like
 * apps/mobile's usePullRequestDiff without commit diffs or loading withheld files one by one.
 */
export function usePullRequestDiff(params: PullRequestParams) {
  const m = useMessages();
  const locale = useLocale();
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const key = JSON.stringify(target);
  const reloads = useAtomValue(diffReloads(key));
  const [state, setState] = useState<{
    readonly key: string;
    readonly reload: number;
    readonly cursor: string | null;
    readonly pages: ReadonlyArray<PullRequestDiffPage>;
  }>({ key, reload: reloads.count, cursor: null, pages: NO_PAGES });
  const isCurrent = state.key === key && state.reload === reloads.count;
  const cursor = isCurrent ? state.cursor : null;
  const result = useAtomValue(diffPage(target, cursor));
  const page = AsyncResult.getOrElse(result, () => null);
  const pages = useMemo(() => {
    const loaded = isCurrent ? state.pages : NO_PAGES;
    return page ? retainPullRequestDiffPage(loaded, cursor, page) : loaded;
  }, [cursor, isCurrent, page, state.pages]);
  if (!isCurrent || state.pages !== pages) setState({ key, reload: reloads.count, cursor, pages });
  const parsed = useMemo(() => {
    const diff = getCachedPullRequestDiffPages(pages, key, m, locale);
    return withWithheldFiles(diff, NO_LOADS, false, key, m, locale);
  }, [key, pages, m, locale]);
  const nextCursor = pages.at(-1)?.result.nextCursor ?? null;
  const pending = result.waiting || result._tag === "Initial";
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const loadMore = useCallback(() => {
    if (nextCursor === null || nextCursor === cursor || pending || error !== null) return;
    reloads.cursors.add(nextCursor);
    setState({ key, reload: reloads.count, cursor: nextCursor, pages });
  }, [cursor, error, key, nextCursor, pages, pending, reloads]);
  const refresh = useCallback(() => {
    const { count, cursors } = appAtomRegistry.get(diffReloads(key));
    appAtomRegistry.set(diffReloads(key), { count: count + 1, cursors });
    for (const pageCursor of [null, ...cursors])
      appAtomRegistry.refresh(diffPage(target, pageCursor));
    // The viewed marks shown beside these files may predate the change being reloaded.
    appAtomRegistry.refresh(pullRequests.filesViewed(target));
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
