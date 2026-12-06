import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { PullRequestDetail } from "@t3tools/contracts";
import { isTestChangedFile } from "@t3tools/shared/changedFileKind";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useMemo, useState } from "react";

import type { DetailRoutes } from "../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  getCachedPullRequestDiffPages,
  reconcilePullRequestDiffState,
  withWithheldFiles,
  type PullRequestDiffPage,
  type PullRequestDiffState,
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
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const key = JSON.stringify(target);
  const [state, setState] = useState<PullRequestDiffState>({ key, cursor: null, pages: NO_PAGES });
  const firstPageAtom = pullRequests.diff(target);
  const firstPage = useAtomValue(firstPageAtom);
  const cursor = state.key === key ? state.cursor : null;
  const pageAtom = cursor
    ? pullRequests.diff({ ...target, input: { ...target.input, cursor } })
    : firstPageAtom;
  const pageResult = useAtomValue(pageAtom);
  const nextState = useMemo(
    () => reconcilePullRequestDiffState(state, key, firstPage, pageResult),
    [firstPage, key, pageResult, state],
  );
  if (nextState !== state) setState(nextState);
  const { pages } = nextState;
  const parsed = useMemo(
    () => withWithheldFiles(getCachedPullRequestDiffPages(pages, key), NO_LOADS, false, key),
    [key, pages],
  );
  const result = nextState.cursor === null ? firstPage : pageResult;
  const nextCursor = pages.at(-1)?.result.nextCursor ?? null;
  const pending = result.waiting || result._tag === "Initial";
  const error = result._tag === "Failure" ? formatQueryError(result.cause) : null;
  const loadMore = useCallback(() => {
    if (nextCursor === null || nextCursor === nextState.cursor || pending || error !== null) return;
    // Cursors are page numbers, so a cached page after reload or reconnect may hold an older head.
    if (nextState.staleContinuations)
      appAtomRegistry.refresh(
        pullRequests.diff({ ...target, input: { ...target.input, cursor: nextCursor } }),
      );
    setState({ ...nextState, cursor: nextCursor });
  }, [error, nextCursor, nextState, pending, target]);
  const refresh = useCallback(() => {
    setState({ key, cursor: null, pages: NO_PAGES, staleContinuations: true });
    appAtomRegistry.refresh(pullRequests.diff(target));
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

/** The host's viewed marks, with this screen's presses shown until the next read has them. */
export function usePullRequestFilesViewed(params: PullRequestParams, pr: PullRequestDetail | null) {
  const target = useMemo(() => pullRequestTarget(params), [params]);
  const supported = Boolean(pr?.capabilities.viewedFiles);
  const allowed = useAtomValue(pullRequests.setFilesViewed.permissionAtom(target.environmentId));
  const result = useAtomValue(pullRequests.filesViewed(target));
  const server = supported ? AsyncResult.getOrElse(result, () => null) : null;
  const [presses, setPresses] = useState<Readonly<Record<string, boolean>>>({});
  const [error, setError] = useState<string | null>(null);
  const isViewed = useCallback(
    (path: string) =>
      presses[path] ??
      server?.files.some((file) => file.path === path && file.state === "viewed") ??
      false,
    [presses, server],
  );
  const toggle = useCallback(
    async (path: string) => {
      if (!supported || !allowed || server === null) return;
      const viewed = !isViewed(path);
      setPresses((current) => ({ ...current, [path]: viewed }));
      setError(null);
      const response = await runAtomCommand(
        appAtomRegistry,
        pullRequests.setFilesViewed,
        { ...target, input: { ...target.input, files: [{ path, viewed }] } },
        { reportFailure: false },
      );
      const failure = commandError(response);
      if (failure !== null) {
        setPresses((current) => {
          const { [path]: _, ...rest } = current;
          return rest;
        });
        setError(failure);
      }
    },
    [allowed, isViewed, server, supported, target],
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
