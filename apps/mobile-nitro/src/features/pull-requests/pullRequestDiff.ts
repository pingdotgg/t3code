import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestDetail, PullRequestFilesViewedResult } from "@t3tools/contracts";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { AsyncResult, Atom } from "effect/reactivity";
import { useCallback, useMemo, useState } from "react";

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
import {
  pullRequestCommitDiffSubtitle,
  pullRequestDiffTarget,
  pullRequestTarget,
  resolveCommitDiffFileCount,
  type PullRequestDiffParams,
  type PullRequestParams,
} from "./pullRequestPresentation.ts";

export {
  pullRequestCommitDiffSubtitle,
  pullRequestDiffTarget,
  pullRequestTarget,
  resolveCommitDiffFileCount,
  type PullRequestDiffParams,
  type PullRequestParams,
};

const NO_PAGES: ReadonlyArray<PullRequestDiffPage> = [];
const NO_LOADS = new Map();
const NO_FILES_VIEWED: Atom.Atom<AsyncResult.AsyncResult<PullRequestFilesViewedResult, never>> =
  Atom.make(AsyncResult.initial<PullRequestFilesViewedResult, never>(false));

/**
 * The pull request's (or single commit's) diff, page by page as `loadMore` asks, parsed into review
 * files. Like apps/mobile's usePullRequestDiff without loading withheld files one by one.
 */
export function usePullRequestDiff(params: PullRequestDiffParams) {
  const { environmentId, projectId, repository, number, host, commit } = params;
  const trimmedCommit = commit?.trim() || undefined;
  const prTarget = useMemo(
    () =>
      pullRequestTarget({
        environmentId,
        projectId,
        repository,
        number,
        ...(host ? { host } : {}),
      }),
    [environmentId, host, number, projectId, repository],
  );
  const target = useMemo(
    () =>
      pullRequestDiffTarget({
        environmentId,
        projectId,
        repository,
        number,
        ...(host ? { host } : {}),
        ...(trimmedCommit ? { commit: trimmedCommit } : {}),
      }),
    [environmentId, host, number, projectId, repository, trimmedCommit],
  );
  const key = JSON.stringify(target);
  const [state, setState] = useState<{
    readonly key: string;
    readonly cursor: string | null;
    readonly pages: ReadonlyArray<PullRequestDiffPage>;
  }>({ key, cursor: null, pages: NO_PAGES });
  const cursor = state.key === key ? state.cursor : null;
  const pageAtom = pullRequests.diff({
    ...target,
    input: { ...target.input, ...(cursor ? { cursor } : {}) },
  });
  const result = useAtomValue(pageAtom);
  const page = AsyncResult.getOrElse(result, () => null);
  const pages = useMemo(() => {
    const loaded = state.key === key ? state.pages : NO_PAGES;
    return page ? retainPullRequestDiffPage(loaded, cursor, page) : loaded;
  }, [cursor, key, page, state.key, state.pages]);
  if (state.key !== key || state.pages !== pages) setState({ key, cursor, pages });
  const parsed = useMemo(
    () => withWithheldFiles(getCachedPullRequestDiffPages(pages, key), NO_LOADS, false, key),
    [key, pages],
  );
  const nextCursor = pages.at(-1)?.result.nextCursor ?? null;
  const pending = result.waiting || result._tag === "Initial";
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const loadMore = useCallback(() => {
    if (nextCursor === null || nextCursor === cursor || pending || error !== null) return;
    setState({ key, cursor: nextCursor, pages });
  }, [cursor, error, key, nextCursor, pages, pending]);
  const refresh = useCallback(() => {
    setState({ key, cursor: null, pages: NO_PAGES });
    appAtomRegistry.refresh(pullRequests.diff(target));
    // The viewed marks shown beside these files may predate the change being reloaded.
    if (!trimmedCommit) appAtomRegistry.refresh(pullRequests.filesViewed(prTarget));
  }, [key, prTarget, target, trimmedCommit]);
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
  const result = useAtomValue(supported ? pullRequests.filesViewed(target) : NO_FILES_VIEWED);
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
  const toggle = useCallback(
    async (path: string) => {
      if (!supported || !allowed || server === null) return;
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
    [allowed, isViewed, key, server, supported, target],
  );
  return useMemo(
    () => ({ supported: supported && allowed, isViewed, toggle, error }),
    [allowed, error, isViewed, supported, toggle],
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
